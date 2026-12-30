import { and, desc, eq, inArray, isNull, or, type SQL, sql } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import { type Context, Hono } from 'hono'
import { createNotifications, usersEmailsByIds } from '../db/notifications'
import {
  type ShareUser,
  foldMemberSpaceIds,
  foldSharedSiteRoles,
  isSpaceMember,
  isUniqueConstraintError,
  listSiteShares,
  memberSpaceIdsStmt,
  replaceSiteShares,
  resolveShareRole,
  sharedSiteRoleStmts,
  sharedSiteRoles,
} from '../db/repo'
import type { Visibility } from '../db/schema'
import {
  files as filesTable,
  notifications,
  siteStars,
  siteUserShares,
  sites as sitesTable,
  spaces,
  users,
} from '../db/schema'
import { anonymousAccess, canReplace, checkAccess } from '../lib/access'
import { isTheme } from '../themes/registry'
import { batchAll, chunk, D1_MAX_IN, FEED_ID_CHUNK } from '../lib/d1'
import { fireAndForget } from '../lib/events'
import { parseExpiry } from '../lib/expiry'
import { resolveIndexPath } from '../lib/extract'
import { siteFeedColumns, toFeedRow } from '../lib/site-feed'
import { computeSiteInsights } from '../lib/site-insights'
import { MOVED_HEADER, movedTargetFor } from '../lib/cli-handoff'
import { bearerToken, readCredential } from '../lib/session'
import { fetchAccessFacts, isSharedFromFacts, resolveSite, resolveSiteForAccess } from '../lib/site-access'
import { deliverSlack, type SlackRecipient, slackDepsFromEnv, slackEnabled } from '../lib/slack'
import { storageAllows } from '../lib/quota'
import { isValidSlug } from '../lib/slug'
import { copyObjects, deleteKeys, deleteSiteObjects } from '../lib/storage'
import { signToken } from '../lib/token'
import { isOpenSignup } from '../lib/oauth'
import { contentOrigin, publishingBlocked, tokenScope } from '../lib/content-origin'
import { ANONYMOUS_VIEWER, publicSitesEnabled } from '../lib/public-sites'
import { defaultVisibility, isVisibility, writableVisibility } from '../lib/visibility'
import { requireAuth, requireControlGrant } from '../middleware/auth'
import type { AppEnv, SessionUser } from '../types'

// Phase 4: site CRUD + viewer metadata. Mounted at /api/sites.

// Gated-content link lifetime. The token rides in the iframe URL path and is inherited by
// relative sub-resources, so it must outlast a real viewing session — 5min broke long views
// and lazily-loaded assets. Re-minted on every viewer load.
const CONTENT_TOKEN_TTL = 60 * 60 // 1h

/** The tier a fork inherits from its source: the source's own, put through the same narrowing as a
 *  tier a request names, so a `team` row left over from before a deploy opened sign-up is not copied. */
const inheritedVisibility = (env: AppEnv['Bindings'], source: Visibility): Visibility => {
  const vis = writableVisibility(env, source)
  return isVisibility(vis) ? vis : defaultVisibility(env)
}

/** The rows the "everyone here" surfaces (team feed, search) list by tier alone. Inside one company
 *  a `public` page is still a page every colleague can open, so it stays listed next to `team`.
 *  On an open-signup deploy it is a page for people who were given the link: never listed. */
// Without a public tier this is exactly the old `visibility = 'team'`, which the feed's
// (status, visibility, updatedAt) index returns already ordered.
// With open sign-up nothing is listed by tier alone, `team` rows from before the deploy opened
// included: they still open by link (DEPLOY.md), but no stranger is handed a list of them.
const orgWide = (env: Pick<AppEnv['Bindings'], 'ALLOWED_HD' | 'PUBLIC_SITES_DOMAIN'>): SQL => {
  if (isOpenSignup(env)) return sql`0 = 1`
  return publicSitesEnabled(env) ? inArray(sitesTable.visibility, ['team', 'public']) : eq(sitesTable.visibility, 'team')
}
const ACCESS_REQUEST_DEDUPE_MS = 24 * 60 * 60 * 1000

export const sites = new Hono<AppEnv>()

// `resolveSite` now lives in lib/site-access (shared with the comments routes); see import.

// Over-fetch a little past the result cap so the in-memory checkAccess pass can drop a few
// non-openable candidates and still fill the cap.
const SEARCH_SCAN_CAP = 200


// Escape LIKE metacharacters (`%`, `_`, and the `\` escape char itself) so a user's literal
// `%`/`_` can't act as wildcards. Pair the bound value with `ESCAPE '\'` in the query.
function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (ch) => `\\${ch}`)
}

// createdAt is ISO-8601, so a plain string compare orders chronologically. Newest first.
const byCreatedAtDesc = (a: { createdAt: string }, b: { createdAt: string }): number =>
  b.createdAt.localeCompare(a.createdAt)

export type SearchRow = {
  id: string
  spaceId: string
  spaceSlug: string
  siteSlug: string
  title: string | null
  visibility: Visibility
  status: 'active' | 'archived' | 'expired'
  ownerId: string
  createdAt: string
}

/**
 * cmdk site search. Bounded candidate queries over *active* sites the caller might open
 * (owner / member-space / team / explicitly-shared) — chunked + unioned
 * to stay under D1's bound-parameter cap — then a final in-memory checkAccess pass (the single
 * source of truth) using precomputed membership/share sets so it stays O(rows), not N+1.
 * "Openable" semantics: the result is exactly what checkAccess admits. q matches site title/slug
 * or its space slug/name (LIKE metacharacters in q are escaped).
 */
export async function searchSites(
  db: AppEnv['Variables']['db'],
  user: SessionUser,
  q: string,
  limit = 20,
  // Decides whether `public` pages are found by tier (see `orgWide`); a caller that passes none
  // gets the behaviour of a deploy without that tier.
  env: Pick<AppEnv['Bindings'], 'ALLOWED_HD' | 'PUBLIC_SITES_DOMAIN'> = { ALLOWED_HD: '' },
): Promise<SearchRow[]> {
  const term = `%${escapeLike(q.trim().toLowerCase())}%`
  const qMatch = sql`(lower(${sitesTable.title}) like ${term} escape '\\' or lower(${sitesTable.slug}) like ${term} escape '\\' or lower(${spaces.slug}) like ${term} escape '\\' or lower(${spaces.name}) like ${term} escape '\\')`

  // Per-keystroke endpoint: both reach-set reads ride ONE db.batch (comment-feed.ts fuses the
  // same statements the same way).
  const [memberRows, direct, viaGroup] = await batchAll(db, [
    memberSpaceIdsStmt(db, user.id),
    ...sharedSiteRoleStmts(db, user.id),
  ])
  const memberSpaces = foldMemberSpaceIds(memberRows)
  const shared = new Set(foldSharedSiteRoles(direct, viaGroup).keys())

  // Candidate reach as a set of bounded WHERE clauses, unioned in memory: `X AND (A OR B OR C)`
  // ≡ union of `X AND A`, `X AND B`, `X AND C`. Member-space / shared id lists are chunked under
  // D1's bind cap (see lib/d1.ts). A superadmin searches as a plain member — the all-sites view is
  // the admin panel (metadata only), never this openable-sites search.
  const active = eq(sitesTable.status, 'active')
  const reaches = [
    or(eq(sitesTable.ownerId, user.id), orgWide(env)),
    ...chunk([...memberSpaces], D1_MAX_IN).map((ids) => inArray(sitesTable.spaceId, ids)),
    ...chunk([...shared], D1_MAX_IN).map((ids) => inArray(sitesTable.id, ids)),
  ]

  const cols = {
    id: sitesTable.id,
    spaceId: sitesTable.spaceId,
    // Aliased: inside db.batch real D1 maps rows by column NAME, and spaces.slug would collide
    // with sites.slug (both emit "slug").
    spaceSlug: sql<string>`${spaces.slug}`.as('spaceSlug'),
    siteSlug: sitesTable.slug,
    title: sitesTable.title,
    visibility: sitesTable.visibility,
    status: sitesTable.status,
    ownerId: sitesTable.ownerId,
    createdAt: sitesTable.createdAt,
  }
  const batches = await batchAll(
    db,
    reaches.map((reach) =>
      db
        .select(cols)
        .from(sitesTable)
        .innerJoin(spaces, eq(sitesTable.spaceId, spaces.id))
        .where(and(active, qMatch, reach))
        .orderBy(desc(sitesTable.createdAt))
        .limit(SEARCH_SCAN_CAP),
    ),
  )

  // Union the batches (dedupe by id — a row can satisfy more than one reach), newest first, then
  // the checkAccess pass (the single source of truth) over precomputed membership/share sets.
  const byId = new Map<string, SearchRow>()
  for (const rows of batches) for (const r of rows) byId.set(r.id, r)
  return [...byId.values()]
    .sort(byCreatedAtDesc)
    .filter((r) => checkAccess(r, user, memberSpaces.has(r.spaceId), shared.has(r.id)).ok)
    .slice(0, limit)
}

// POST /api/sites — create an empty site in a space the caller belongs to.
sites.post('/', requireAuth, requireControlGrant, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const body = await c.req.json().catch(() => null)
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid body' }, 400)

  const { spaceSlug, siteSlug, title, visibility } = body as {
    spaceSlug?: unknown
    siteSlug?: unknown
    title?: unknown
    visibility?: unknown
  }
  if (typeof spaceSlug !== 'string' || typeof siteSlug !== 'string') {
    return c.json({ error: 'spaceSlug and siteSlug are required' }, 400)
  }
  if (!isValidSlug(siteSlug)) return c.json({ error: 'invalid siteSlug' }, 400)
  const vis = writableVisibility(c.env, visibility, user)
  if (visibility !== undefined && !isVisibility(vis)) {
    return c.json({ error: 'invalid visibility' }, 400)
  }
  if (title !== undefined && title !== null && typeof title !== 'string') {
    return c.json({ error: 'invalid title' }, 400)
  }

  const space = (
    await db.select({ id: spaces.id }).from(spaces).where(eq(spaces.slug, spaceSlug)).limit(1)
  )[0]
  if (!space) return c.json({ error: 'space not found' }, 404)
  if (!(await isSpaceMember(db, space.id, user.id))) return c.json({ error: 'forbidden' }, 403)

  const existing = (
    await db
      .select({ id: sitesTable.id })
      .from(sitesTable)
      .where(and(eq(sitesTable.spaceId, space.id), eq(sitesTable.slug, siteSlug)))
      .limit(1)
  )[0]
  if (existing) return c.json({ error: 'site already exists', conflict: true }, 409)

  const id = crypto.randomUUID()
  try {
    await db.insert(sitesTable).values({
      id,
      spaceId: space.id,
      slug: siteSlug,
      title: typeof title === 'string' ? title : null,
      visibility: isVisibility(vis) ? vis : defaultVisibility(c.env),
      ownerId: user.id,
    })
  } catch (err) {
    // Lost the check-then-insert race on unique(spaceId, slug) to a concurrent create — return the
    // same 409 the pre-check would, not a 500.
    if (isUniqueConstraintError(err)) return c.json({ error: 'site already exists', conflict: true }, 409)
    throw err
  }

  return c.json({ id, spaceSlug, siteSlug, url: `${c.env.APP_URL}/${spaceSlug}/${siteSlug}` }, 201)
})

// GET /api/sites/mine — sites owned by the caller, newest first. The pure-audio badge rides the
// site select as a correlated scalar (pureAudioSql), so the whole feed is ONE D1 request.
sites.get('/mine', requireAuth, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const rows = await db
    .select(siteFeedColumns(user.id))
    .from(sitesTable)
    .innerJoin(spaces, eq(sitesTable.spaceId, spaces.id))
    .where(eq(sitesTable.ownerId, user.id))
    .orderBy(desc(sitesTable.createdAt))

  return c.json(
    rows.map((r) => toFeedRow(r, c.env.APP_URL)),
  )
})

// GET /api/sites/shared — sites shared with the caller (directly or via a group), newest first.
// Two D1 requests total: the roles layer, then the site rows (audio folded in) in one batch.
sites.get('/shared', requireAuth, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  // Layer 1 (one request): every reachable site id WITH its effective role — a direct row's role
  // overrides a group-derived viewer, so the dashboard can badge "You can edit" from this alone.
  const roles = await sharedSiteRoles(db, user.id)
  const ids = [...roles.keys()]
  if (ids.length === 0) return c.json([])
  // Layer 2 (one request): site rows with the pure-audio badge folded in as a correlated scalar
  // (pureAudioSql, as /mine and /team do), chunked under D1's 100-param cap (90 ids + 8 audio-
  // extension binds = 98) and travelling in a single db.batch — kept a batch even for one chunk
  // so the request count stays 2 regardless of fan-out. Ids are unique across chunks, so no
  // dedupe is needed; re-sort newest-first in memory (per-chunk order is lost on flatten).
  // spaceSlug carries an explicit SQL alias: spaces.slug and sites.slug both emit a result
  // column named `slug`, and real D1 `.batch()` maps rows BY NAME, collapsing duplicates —
  // which shifted every later field and emptied this feed in production.
  const rowStmts = chunk(ids, FEED_ID_CHUNK).map((batch) =>
    db
      .select({
        ...siteFeedColumns(user.id),
        ownerId: sitesTable.ownerId,
      })
      .from(sitesTable)
      .innerJoin(spaces, eq(sitesTable.spaceId, spaces.id))
      .where(inArray(sitesTable.id, batch)),
  )
  const rowChunks = await batchAll(db, rowStmts)
  const rows = rowChunks.flat().sort(byCreatedAtDesc)
  const visible = rows.filter((r) => r.status === 'active' && r.ownerId !== user.id)
  return c.json(
    visible.map((r) => ({
      ...toFeedRow(r, c.env.APP_URL),
      role: roles.get(r.id) ?? 'viewer',
    })),
  )
})

// GET /api/sites/team — team-wide upload feed: every team site across all spaces, ordered by last
// content activity (updatedAt = create or most-recent replace) so a re-deployed site resurfaces and
// the feed stays live. Visible to any signed-in member (the team tier is already visible team-wide).
// Capped — this is an at-a-glance activity feed, not a full log.
sites.get('/team', requireAuth, async (c) => {
  // No company-wide tier on an open-signup deploy, so there is no team feed to show.
  if (isOpenSignup(c.env)) return c.json([])
  const user = c.get('user')
  const db = c.get('db')
  const rows = await db
    .select({
      ...siteFeedColumns(user.id),
      uploaderId: users.id,
      uploaderName: users.name,
      uploaderEmail: users.email,
    })
    .from(sitesTable)
    .innerJoin(spaces, eq(sitesTable.spaceId, spaces.id))
    .innerJoin(users, eq(sitesTable.ownerId, users.id))
    .where(and(eq(sitesTable.status, 'active'), orgWide(c.env)))
    .orderBy(desc(sitesTable.updatedAt))
    .limit(50)
  return c.json(
    rows.map((r) => ({
      ...toFeedRow(r, c.env.APP_URL),
      uploaderId: r.uploaderId, // avatar key for the "Shipped by" column
      uploaderName: r.uploaderName,
      uploaderEmail: r.uploaderEmail,
    })),
  )
})

// GET /api/sites/search?q= — cmdk search across every site the caller can open (all tiers,
// not just the 6 most-recent owned). Empty q → []. 1-segment path, no catch-all collision.
sites.get('/search', requireAuth, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const q = (c.req.query('q') ?? '').trim()
  if (!q) return c.json([])
  const rows = await searchSites(db, user, q, undefined, c.env)
  return c.json(
    rows.map((r) => ({
      id: r.id,
      spaceSlug: r.spaceSlug,
      siteSlug: r.siteSlug,
      title: r.title,
      visibility: r.visibility,
      status: r.status,
      isOwner: r.ownerId === user.id,
      url: `${c.env.APP_URL}/${r.spaceSlug}/${r.siteSlug}`,
      createdAt: r.createdAt,
    })),
  )
})

// GET /api/sites/:spaceSlug/:siteSlug/exists — slug-conflict probe for the upload UI.
sites.get('/:spaceSlug/:siteSlug/exists', requireAuth, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()
  const site = await resolveSite(db, spaceSlug, siteSlug)
  if (!site) return c.json({ exists: false })
  // Existence is disclosed only to someone who could legitimately act on it — the site's space
  // members (slug availability is per-space), its owner, OR a direct editor grantee (typically NOT
  // a space member — without this a non-member editor gets exists:false, the CLI then tries CREATE
  // and 403s). Anyone else — a superadmin included — gets the same not-found shape so an
  // unauthorized caller can't probe cross-space for a site's existence.
  const isOwner = site.ownerId === user.id
  const role = isOwner ? null : await resolveShareRole(db, site.id, user.id)
  const replaceable = canReplace(user, site, role)
  const authorized = replaceable || (await isSpaceMember(db, site.spaceId, user.id))
  if (!authorized) return c.json({ exists: false })
  return c.json({ exists: true, owned: isOwner, canReplace: replaceable, contentVersion: site.contentVersion })
})

// GET /api/sites/:spaceSlug/:siteSlug — viewer metadata + a token-gated content URL.
// Reads the session directly (not requireAuth) so the not-found / forbidden shapes are returned
// as JSON the viewer can act on rather than a redirect.
sites.get('/:spaceSlug/:siteSlug', async (c) => {
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()

  // FCP hotpath: KV session first (cheap, and the facts batch is keyed on the user id), then
  // EVERYTHING D1 — site row, membership, share reach (S7: direct role + group reach; `role`/
  // canReplace stay bound to the DIRECT role only), and the file manifest — in ONE slug-keyed
  // db.batch. Cookie (browser viewer) OR CLI Bearer token (`glance read`) — both mint the same
  // gated URL.
  const credential = await readCredential(c)
  const user = credential?.user ?? null
  // CLI handoff (lib/cli-handoff.ts): this is the only call `glance read` makes and it skips
  // requireAuth, so the "your account moved" header is set here too. An env read, no I/O.
  const moved = credential && movedTargetFor(c.env, credential.kind, credential.user, bearerToken(c))
  if (moved) c.header(MOVED_HEADER, moved.to)
  const filesStmt = db
    .select({ path: filesTable.path })
    .from(filesTable)
    .innerJoin(sitesTable, eq(filesTable.siteId, sitesTable.id))
    .innerJoin(spaces, eq(sitesTable.spaceId, spaces.id))
    .where(and(eq(spaces.slug, spaceSlug), eq(sitesTable.slug, siteSlug)))
  // The viewer's own star, slug-keyed like every other facts statement (no site id exists before
  // the batch runs) and non-failing — an absent star is an empty result, never a throw, so it
  // cannot disturb the 404/403/410 precedence decided below.
  const starStmt = (userId: string) =>
    db
      .select({ siteId: siteStars.siteId })
      .from(siteStars)
      .innerJoin(sitesTable, eq(siteStars.siteId, sitesTable.id))
      .innerJoin(spaces, eq(sitesTable.spaceId, spaces.id))
      .where(and(eq(spaces.slug, spaceSlug), eq(sitesTable.slug, siteSlug), eq(siteStars.userId, userId)))
      .limit(1)
  // The manifest and the star ride the batch only for an AUTHED caller — an anonymous probe 401s
  // below and must not burn up-to-200 manifest row reads per request on this cookie-less endpoint.
  const { facts, extras } = await (user
    ? fetchAccessFacts(db, spaceSlug, siteSlug, user.id, filesStmt, starStmt(user.id))
    : fetchAccessFacts(db, spaceSlug, siteSlug, null))
  const site = facts.site
  // Existence (404) is still decided before any auth-dependent branch, so a missing site never
  // leaks — the site row rides the same batch.
  if (!site) return c.json({ error: 'not found' }, 404)

  // Signed-out visitor on a deploy with a public tier: a `public` site answers with the page and
  // nothing else. Anything this branch does not return falls through to the signed-in rules
  // below, which 401 a null user exactly as before.
  if (!user && publicSitesEnabled(c.env) && anonymousAccess(site).ok) {
    if (c.env.PUBLIC_VIEW_LIMITER) {
      const key = c.req.header('cf-connecting-ip') ?? 'unknown'
      const { success } = await c.env.PUBLIC_VIEW_LIMITER.limit({ key })
      if (!success) return c.json({ error: 'rate limited' }, 429)
    }
    // The manifest was left out of the batch above (a signed-out probe must stay one cheap
    // read); only a site that turned out to be public pays for it, to resolve its entry file.
    const paths = await filesStmt
    return c.json({
      id: site.id,
      spaceSlug,
      siteSlug,
      title: site.title,
      visibility: site.visibility,
      status: site.status,
      theme: site.theme,
      isOwner: false,
      canReplace: false,
      starred: false,
      anonymous: true,
      // Bound to no account: the content worker serves it only while the site is still public.
      contentUrl: `${contentOrigin(c.env, site.id)}/_t/${await signToken(
        c.env.CONTENT_TOKEN_SECRET,
        ANONYMOUS_VIEWER,
        tokenScope(c.env, spaceSlug, siteSlug, site.id),
        CONTENT_TOKEN_TTL,
      )}/${spaceSlug}/${siteSlug}/`,
      indexPath: resolveIndexPath(paths.map((f) => f.path)),
    })
  }

  const [siteFiles = [], starRows = []] = extras
  const role = facts.directRole
  const access = checkAccess(site, user, facts.isMember, isSharedFromFacts(facts))
  if (!access.ok) return c.json({ error: 'forbidden' }, access.status)

  // Every tier requires an authenticated viewer here (checkAccess 401s otherwise), so `user` is
  // non-null. The token is bound to `user.id` + scope; the content worker re-runs
  // checkAccess at serve time so a revoked share / tightened tier stops serving immediately.
  if (!user) return c.json({ error: 'forbidden' }, 401)
  const contentUrl = `${contentOrigin(c.env, site.id)}/_t/${await signToken(
    c.env.CONTENT_TOKEN_SECRET,
    user.id,
    tokenScope(c.env, spaceSlug, siteSlug, site.id),
    CONTENT_TOKEN_TTL,
  )}/${spaceSlug}/${siteSlug}/`

  // Manifest gate: only someone who can REPLACE the content (owner / editor) gets the
  // file list + contentVersion — the pull-and-redeploy payload. A plain viewer sees their canReplace:
  // false and no manifest, so they can't enumerate the site's files.
  const replaceable = canReplace(user, site, role)
  return c.json({
    id: site.id,
    spaceSlug,
    siteSlug,
    title: site.title,
    visibility: site.visibility,
    status: site.status,
    theme: site.theme,
    isOwner: user.id === site.ownerId,
    canReplace: replaceable,
    starred: starRows.length > 0,
    ...(role ? { role } : {}),
    contentUrl,
    indexPath: resolveIndexPath(siteFiles.map((f) => f.path)),
    ...(replaceable ? { files: siteFiles.map((f) => f.path), contentVersion: site.contentVersion } : {}),
  })
})

// Normalize a PUT /shares body into role-aware user grants + view-only group ids. Pure (no DB), so
// it's unit-testable and keeps every cast out of the request path. Accepts the new `users:[{id,role}]`
// shape and the legacy `userIds:[id]` list (defaulted to viewer; `users` wins on a collision). Groups
// arrive as `groupIds:[id]` or `groups:[{id}]` and are ALWAYS view-only — an editor role on a group is
// a client error (there is no role column on site_group_shares), surfaced as `{ error }`.
export function parseShareGrants(body: unknown): { users: ShareUser[]; groupIds: string[] } | { error: string } {
  const b = (body ?? {}) as Record<string, unknown>
  const asIds = (v: unknown) =>
    Array.isArray(v) ? [...new Set(v.filter((x): x is string => typeof x === 'string'))] : []
  const groupObjs = Array.isArray(b.groups) ? (b.groups as { id?: unknown; role?: unknown }[]) : []
  if (groupObjs.some((g) => g?.role === 'editor')) return { error: 'groups cannot be granted editor' }

  const roles = new Map<string, 'viewer' | 'editor'>()
  if (Array.isArray(b.users)) {
    for (const u of b.users as { id?: unknown; role?: unknown }[]) {
      if (typeof u?.id === 'string') roles.set(u.id, u.role === 'editor' ? 'editor' : 'viewer')
    }
  }
  for (const id of asIds(b.userIds)) if (!roles.has(id)) roles.set(id, 'viewer')

  const groupIds = [...new Set([...asIds(b.groupIds), ...asIds(groupObjs.map((g) => g?.id))])]
  return { users: [...roles].map(([userId, role]) => ({ userId, role })), groupIds }
}

/** Raise `type='share'` notifications (+ the Slack DM mirror) for users NEWLY granted a direct
 *  share — never group grants, never re-grants, never the actor. Mirrors notifyForComment: the
 *  whole body rides fireAndForget with a catch-all, so a notification fault never blocks or fails
 *  the share that already committed. */
async function notifyForShare(
  c: Context<AppEnv>,
  siteId: string,
  siteLabel: string,
  recipientIds: string[],
): Promise<void> {
  if (recipientIds.length === 0) return
  const actor = c.get('user')
  const db = c.get('db')
  await fireAndForget(
    c,
    (async () => {
      try {
        await createNotifications(
          db,
          recipientIds.map((recipientId) => ({
            recipientId,
            type: 'share' as const,
            actorId: actor.id,
            siteId,
            siteLabel,
          })),
        )
        if (!slackEnabled(c.env.SLACK_BOT_TOKEN)) return
        const emails = await usersEmailsByIds(db, recipientIds)
        const recipients: SlackRecipient[] = recipientIds.map((id) => ({
          id,
          email: emails.get(id) ?? null,
          reason: 'shared' as const,
        }))
        await deliverSlack(
          slackDepsFromEnv(c.env),
          { actorName: actor.name, actorEmail: actor.email, siteLabel, filePath: null, threadId: null, snippet: null },
          recipients,
        )
      } catch {
        // Notifications are best-effort — never surface to the caller (mirrors notifyForComment).
      }
    })(),
  )
}

// POST /api/sites/:spaceSlug/:siteSlug/access-request — a signed-in viewer the site 403s asks its
// owner for access: an in-app `access_request` notification + a Slack DM to the owner. Only a 403
// is requestable (owner / already-reaches → 409; expired/archived keep their 410). One request per
// actor+site per 24h, read or unread, so the button can't spam the owner.
sites.post('/:spaceSlug/:siteSlug/access-request', requireAuth, requireControlGrant, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()
  const { facts } = await fetchAccessFacts(db, spaceSlug, siteSlug, user.id)
  const site = facts.site
  if (!site) return c.json({ error: 'not found' }, 404)
  const access = checkAccess(site, user, facts.isMember, isSharedFromFacts(facts))
  if (access.ok) return c.json({ error: 'already has access' }, 409)
  if (access.status !== 403) return c.json({ error: 'forbidden' }, access.status)

  // The request IS the notification row, written before replying (never a false "Request sent"); only
  // the DM is best-effort. Dedupe check + insert are ONE statement so racing requests can't both land.
  const siteLabel = `${spaceSlug}/${siteSlug}`
  const now = new Date()
  const since = new Date(now.getTime() - ACCESS_REQUEST_DEDUPE_MS).toISOString()
  const inserted = await db.all<{ id: string }>(sql`
    insert into notifications (id, recipientId, type, actorId, siteId, siteLabel, createdAt)
    select ${crypto.randomUUID()}, ${site.ownerId}, 'access_request', ${user.id}, ${site.id}, ${siteLabel}, ${now.toISOString()}
    where not exists (
      select 1 from notifications where recipientId = ${site.ownerId} and actorId = ${user.id}
        and siteId = ${site.id} and type = 'access_request' and createdAt > ${since}
    )
    returning id`)
  if (inserted.length > 0 && slackEnabled(c.env.SLACK_BOT_TOKEN)) {
    await fireAndForget(
      c,
      (async () => {
        try {
          const emails = await usersEmailsByIds(db, [site.ownerId])
          await deliverSlack(
            slackDepsFromEnv(c.env),
            { actorName: user.name, actorEmail: user.email, siteLabel, filePath: null, threadId: null, snippet: null },
            [{ id: site.ownerId, email: emails.get(site.ownerId) ?? null, reason: 'access_request' }],
          )
        } catch {
          // Best-effort, like notifyForShare: a Slack fault never fails the stored request.
        }
      })(),
    )
  }
  return c.json({ ok: true })
})

// POST /api/sites/access-requests/:id/approve {mode:'user'|'team'} — the owner answers a request from
// the bell. Bound to the notification's siteId (never its stale label), and additive (an existing
// role is kept; no whole-set replace to race). The resolution is stored in the row's snippet.
sites.post('/access-requests/:id/approve', requireAuth, requireControlGrant, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const body = (await c.req.json().catch(() => null)) as { mode?: unknown } | null
  const mode = body?.mode
  if (mode !== 'user' && mode !== 'team') return c.json({ error: 'invalid mode' }, 400)
  // 'team' would open the site to every account on an open-signup deploy; only a per-user grant exists there.
  if (mode === 'team' && isOpenSignup(c.env)) return c.json({ error: 'invalid mode' }, 400)
  const [row] = await db
    .select({ actorId: notifications.actorId, siteId: sitesTable.id, siteSlug: sitesTable.slug, spaceSlug: spaces.slug })
    .from(notifications)
    .innerJoin(sitesTable, eq(sitesTable.id, notifications.siteId))
    .innerJoin(spaces, eq(spaces.id, sitesTable.spaceId))
    .where(
      and(
        eq(notifications.id, c.req.param('id')),
        eq(notifications.recipientId, user.id),
        eq(notifications.type, 'access_request'),
        eq(sitesTable.ownerId, user.id),
      ),
    )
    .limit(1)
  if (!row?.actorId) return c.json({ error: 'not found' }, 404)
  const id = c.req.param('id')
  // Grant and claim in ONE batch (D1 runs it as a transaction), both gated on the request still
  // pending: a replay is a 409 that grants nothing, and a failure leaves neither half applied.
  const pending = sql`exists (select 1 from notifications where id = ${id} and snippet is null)`
  const grant =
    mode === 'team'
      ? // Only ever widens: a page that has since been made `public` is already open to the requester,
        // and setting `team` on it would take it away from its signed-out readers.
        db
          .update(sitesTable)
          .set({ visibility: 'team' })
          .where(and(eq(sitesTable.id, row.siteId), inArray(sitesTable.visibility, ['private', 'members']), pending))
      : db
          .insert(siteUserShares)
          .select(sql`select ${row.siteId}, ${row.actorId}, 'viewer' where ${pending}`)
          .onConflictDoNothing()
          .returning({ userId: siteUserShares.userId })
  const claim = db
    .update(notifications)
    .set({ snippet: mode === 'team' ? 'team' : 'shared' })
    .where(and(eq(notifications.id, id), isNull(notifications.snippet)))
    .returning({ id: notifications.id })
  const [granted, claimed] = await db.batch([grant, claim])
  if (claimed.length === 0) return c.json({ error: 'already resolved' }, 409)
  if (mode === 'user') {
    const added = (granted as { userId: string }[]).map((r) => r.userId)
    await notifyForShare(c, row.siteId, `${row.spaceSlug}/${row.siteSlug}`, added)
  }
  return c.json({ ok: true })
})

// GET /api/sites/:spaceSlug/:siteSlug/shares — owner-only: current explicit share lists.
sites.get('/:spaceSlug/:siteSlug/shares', requireAuth, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()
  const site = await resolveSite(db, spaceSlug, siteSlug)
  if (!site) return c.json({ error: 'not found' }, 404)
  if (site.ownerId !== user.id) return c.json({ error: 'forbidden' }, 403)
  const shares = await listSiteShares(db, site.id)
  // Boundary shape: expose users as {id, role} (mirrors the PUT input); keep flat userIds/groupIds
  // for the legacy web dialog.
  return c.json({
    userIds: shares.userIds,
    groupIds: shares.groupIds,
    users: shares.users.map((u) => ({ id: u.userId, role: u.role })),
  })
})

// GET /api/sites/:spaceSlug/:siteSlug/stats — owner-only view counts for the last 30 days. Counts
// only, never viewer identities. Strictly the owner, no role bypass (see lib/access.ts), the same
// rule as /shares below. Admins get site-wide totals from the admin routes instead.
sites.get('/:spaceSlug/:siteSlug/stats', requireAuth, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()
  const site = await resolveSite(db, spaceSlug, siteSlug)
  if (!site) return c.json({ error: 'not found' }, 404)
  if (site.ownerId !== user.id) return c.json({ error: 'forbidden' }, 403)
  return c.json(await computeSiteInsights(db, site.id))
})

// PUT /api/sites/:spaceSlug/:siteSlug/shares — owner-only: replace the whole share set. Strictly
// the owner: a superadmin here could grant ITSELF a share and read a site checkAccess denies it.
sites.put('/:spaceSlug/:siteSlug/shares', requireAuth, requireControlGrant, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()
  const site = await resolveSite(db, spaceSlug, siteSlug)
  if (!site) return c.json({ error: 'not found' }, 404)
  if (site.ownerId !== user.id) return c.json({ error: 'forbidden' }, 403)

  const grants = parseShareGrants(await c.req.json().catch(() => null))
  if ('error' in grants) return c.json({ error: grants.error }, 400)

  // Keep only ids that exist (real users; group-type spaces) so a stale id can't fail the batch
  // insert on an FK violation.
  const wantUsers = grants.users.map((u) => u.userId)
  const present = wantUsers.length
    ? new Set((await db.select({ id: users.id }).from(users).where(inArray(users.id, wantUsers))).map((r) => r.id))
    : new Set<string>()
  const validUsers = grants.users.filter((u) => present.has(u.userId))
  const validGroups = grants.groupIds.length
    ? (
        await db
          .select({ id: spaces.id })
          .from(spaces)
          .where(and(inArray(spaces.id, grants.groupIds), eq(spaces.type, 'group')))
      ).map((r) => r.id)
    : []

  // Diff BEFORE the replace so only newly granted users are notified (a re-PUT of the same set,
  // a role change, or a group grant raises nothing).
  const prior = new Set((await listSiteShares(db, site.id)).userIds)
  await replaceSiteShares(db, site.id, validUsers, validGroups)
  await notifyForShare(
    c,
    site.id,
    `${spaceSlug}/${siteSlug}`,
    validUsers.map((u) => u.userId).filter((id) => !prior.has(id) && id !== user.id),
  )
  return c.json({
    ok: true,
    userIds: validUsers.map((u) => u.userId),
    groupIds: validGroups,
    users: validUsers.map((u) => ({ id: u.userId, role: u.role })),
  })
})

// PATCH /api/sites/:spaceSlug/:siteSlug — owner-only update of visibility/title/theme/expiry. Strictly the
// owner: a superadmin here could downgrade `private` → `team` and then read the site legitimately.
sites.patch('/:spaceSlug/:siteSlug', requireAuth, requireControlGrant, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()
  const site = await resolveSite(db, spaceSlug, siteSlug)
  if (!site) return c.json({ error: 'not found' }, 404)
  if (site.ownerId !== user.id) return c.json({ error: 'forbidden' }, 403)

  const body = await c.req.json().catch(() => null)
  if (!body || typeof body !== 'object') return c.json({ error: 'invalid body' }, 400)
  const { visibility, title, theme, expires } = body as {
    visibility?: unknown
    title?: unknown
    theme?: unknown
    expires?: unknown
  }

  const patch: {
    visibility?: Visibility
    title?: string | null
    theme?: string | null
    expiresAt?: string | null
    status?: SQL
  } = {}
  // Naming the tier the site is already on changes nothing. Without this, re-sending a stored tier
  // the caller could no longer SET (`public` after the publishing rule was narrowed, `team` after a
  // deploy opened sign-up) would quietly move the site to a narrower one.
  if (visibility !== undefined && visibility !== site.visibility) {
    const vis = writableVisibility(c.env, visibility, user)
    if (!isVisibility(vis)) return c.json({ error: 'invalid visibility' }, 400)
    patch.visibility = vis
  }
  if (title !== undefined) {
    if (title !== null && typeof title !== 'string') return c.json({ error: 'invalid title' }, 400)
    patch.title = title
  }
  // Theme switch: presentation-only, so it deliberately does NOT bump contentVersion/updatedAt —
  // the bytes are unchanged and the feed must not resurface a re-skinned site. Applied at serve
  // time on the next load (the content worker folds the theme into the HTML etag, so a browser
  // can't 304 into the old skin). null clears back to unthemed.
  if (theme !== undefined) {
    if (theme !== null && !isTheme(theme)) return c.json({ error: 'invalid theme' }, 400)
    patch.theme = theme
  }
  // Expiry (`7d`, `2026-12-31`, `none`; null clears): presentation-neutral like theme, so no
  // contentVersion/updatedAt bump. Setting or clearing it is also how an owner revives an EXPIRED
  // site; an admin-'archived' one stays archived (that is the admin's call, not the owner's). The
  // status is decided IN the UPDATE, from the row's own value: deciding it from the `site` read above
  // would let the hourly sweep (or an admin archive) land in between and be overwritten.
  if (expires !== undefined) {
    const expiry = parseExpiry(expires)
    if (expiry.kind === 'invalid') return c.json({ error: expiry.reason }, 400)
    patch.expiresAt = expiry.kind === 'set' ? expiry.at : null
    patch.status = sql`case when ${sitesTable.status} = 'archived' then 'archived' else 'active' end`
  }
  if (Object.keys(patch).length > 0) {
    await db.update(sitesTable).set(patch).where(eq(sitesTable.id, site.id))
  }

  return c.json({ ok: true })
})

// POST /api/sites/:spaceSlug/:siteSlug/move — the owner moves a site to another space they belong
// to. Storage keys are space-agnostic (uuid-prefixed), so only `spaceId` changes; shares/comments
// key off `siteId` and survive. The site's URL becomes /<dest>/<slug>. Owner-only: a superadmin
// here could move a `members` site into a space it belongs to and read it as a member.
sites.post('/:spaceSlug/:siteSlug/move', requireAuth, requireControlGrant, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()
  const site = await resolveSite(db, spaceSlug, siteSlug)
  if (!site) return c.json({ error: 'not found' }, 404)
  if (site.ownerId !== user.id) {
    return c.json({ error: 'forbidden' }, 403)
  }

  const body = await c.req.json().catch(() => null)
  const target = (body as { space?: unknown } | null)?.space
  if (typeof target !== 'string' || !target) return c.json({ error: 'space is required' }, 400)

  const dest = (
    await db.select({ id: spaces.id, slug: spaces.slug }).from(spaces).where(eq(spaces.slug, target)).limit(1)
  )[0]
  if (!dest) return c.json({ error: 'space not found' }, 404)
  if (dest.id === site.spaceId) return c.json({ error: 'site is already in that space' }, 400)
  // Can't dump a site into a space you're not in.
  if (!(await isSpaceMember(db, dest.id, user.id))) {
    return c.json({ error: 'forbidden' }, 403)
  }
  // The (spaceId, slug) unique index would otherwise throw — check first for a clean 409.
  const clash = (
    await db
      .select({ id: sitesTable.id })
      .from(sitesTable)
      .where(and(eq(sitesTable.spaceId, dest.id), eq(sitesTable.slug, site.slug)))
      .limit(1)
  )[0]
  if (clash) return c.json({ error: 'a site with this slug already exists in that space', conflict: true }, 409)

  await db.update(sitesTable).set({ spaceId: dest.id }).where(eq(sitesTable.id, site.id))
  return c.json({ ok: true, spaceSlug: dest.slug, siteSlug: site.slug, url: `${c.env.APP_URL}/${dest.slug}/${site.slug}` })
})

// A forked slug: `doc` → `doc-copy`, then `doc-copy-2`, `-3`… on collision. Bounded so a pathological
// space can't spin here; past the cap the caller must name the fork explicitly.
const FORK_SLUG_TRIES = 50

async function freeForkSlug(db: DrizzleD1Database, spaceId: string, base: string): Promise<string | null> {
  const taken = new Set(
    (await db.select({ slug: sitesTable.slug }).from(sitesTable).where(eq(sitesTable.spaceId, spaceId))).map(
      (r) => r.slug,
    ),
  )
  for (let n = 1; n <= FORK_SLUG_TRIES; n++) {
    const slug = n === 1 ? `${base}-copy` : `${base}-copy-${n}`
    if (!taken.has(slug) && isValidSlug(slug)) return slug
  }
  return null
}

// POST /api/sites/:spaceSlug/:siteSlug/fork — copy a site you can READ into a space you belong to
// (default: your personal space). The fork is INDEPENDENT: new id, new owner, its own R2 objects,
// no shares, no comments, version 0. Read access is the whole gate — if you can open it, you can
// fork it (you could already download the bytes and redeploy them by hand).
sites.post('/:spaceSlug/:siteSlug/fork', requireAuth, requireControlGrant, async (c) => {
  // A fork puts content under the caller's name, so it is publishing like an upload is.
  const blocked = publishingBlocked(c.env)
  if (blocked) return c.json({ error: blocked }, 503)
  const user = c.get('user')
  const db = c.get('db')
  const { spaceSlug, siteSlug } = c.req.param()

  const { site, access } = await resolveSiteForAccess(db, spaceSlug, siteSlug, user)
  if (!site) return c.json({ error: 'not found' }, 404)
  if (!access.ok) return c.json({ error: 'forbidden' }, access.status)

  const body = (await c.req.json().catch(() => null)) as {
    space?: unknown
    slug?: unknown
    title?: unknown
    visibility?: unknown
  } | null
  const wantSpace = body?.space
  const wantSlug = body?.slug
  if (wantSpace !== undefined && typeof wantSpace !== 'string') return c.json({ error: 'invalid space' }, 400)
  if (wantSlug !== undefined && typeof wantSlug !== 'string') return c.json({ error: 'invalid slug' }, 400)
  if (typeof wantSlug === 'string' && !isValidSlug(wantSlug)) return c.json({ error: 'invalid slug' }, 400)

  // Same normalize-then-validate as PATCH, so legacy wire tiers are mapped rather than rejected.
  let wantVisibility: Visibility | undefined
  if (body?.visibility !== undefined) {
    const vis = writableVisibility(c.env, body.visibility, user)
    if (!isVisibility(vis)) return c.json({ error: 'invalid visibility' }, 400)
    wantVisibility = vis
  }

  // Destination: an explicitly named space, else the caller's personal space. A user with neither
  // gets a 400 — never a silent fork into somewhere they didn't ask for.
  const dest = (
    await db
      .select({ id: spaces.id, slug: spaces.slug })
      .from(spaces)
      .where(
        typeof wantSpace === 'string'
          ? eq(spaces.slug, wantSpace)
          : and(eq(spaces.type, 'personal'), eq(spaces.createdBy, user.id)),
      )
      .limit(1)
  )[0]
  if (!dest) {
    return typeof wantSpace === 'string'
      ? c.json({ error: 'space not found' }, 404)
      : c.json({ error: 'no personal space — name a destination space' }, 400)
  }
  // Same rule as `move`: you can't drop a site into a space you're not in.
  if (!(await isSpaceMember(db, dest.id, user.id))) {
    return c.json({ error: 'forbidden' }, 403)
  }

  const slug = typeof wantSlug === 'string' ? wantSlug : await freeForkSlug(db, dest.id, site.slug)
  if (!slug) return c.json({ error: 'could not derive a free slug — name the fork explicitly' }, 409)

  const sourceFiles = await db
    .select({
      path: filesTable.path,
      storageKey: filesTable.storageKey,
      mimeType: filesTable.mimeType,
      size: filesTable.size,
    })
    .from(filesTable)
    .where(eq(filesTable.siteId, site.id))

  // A fork is a full copy, so it spends the forker's storage allowance (lib/quota.ts).
  const quota = await storageAllows(
    c.env,
    db,
    user.id,
    sourceFiles.reduce((sum, f) => sum + (f.size ?? 0), 0),
  )
  if (!quota.ok) return c.json(quota.body, 413)

  // Copy the bytes BEFORE any D1 write: a failed/missing object aborts with nothing committed and
  // every copied key reclaimed, so a fork can never exist pointing at absent bytes.
  const copied = await copyObjects(c.env.GLANCE_FILES, sourceFiles, crypto.randomUUID())
  const newKeys = copied.map((f) => f.storageKey)

  const id = crypto.randomUUID()
  const title = typeof body?.title === 'string' && body.title.trim() ? body.title.trim().slice(0, 200) : site.title
  try {
    await db.batch([
      db.insert(sitesTable).values({
        id,
        spaceId: dest.id,
        slug,
        title,
        // A fork COPIES the bytes, so it inherits the blurb derived from them; the next replace
        // re-derives it from whatever the fork's own content becomes.
        description: site.description,
        // The forker picks the tier (the fork dialog defaults its picker to the source's). Omit it
        // and the source's tier is inherited: a fork of a private site is never silently widened.
        // A copy of a public page is not itself published: the forker makes that call for their own copy.
        visibility:
          wantVisibility ??
          (site.visibility === 'public' ? defaultVisibility(c.env) : inheritedVisibility(c.env, site.visibility)),
        ownerId: user.id,
        forkedFrom: site.id,
      }),
      ...copied.map((f) => db.insert(filesTable).values({ id: crypto.randomUUID(), siteId: id, ...f })),
    ])
  } catch (err) {
    // Don't orphan the objects we just wrote (e.g. a concurrent fork won the (spaceId, slug) unique).
    await deleteKeys(c.env.GLANCE_FILES, newKeys)
    if (isUniqueConstraintError(err)) {
      return c.json({ error: 'a site with this slug already exists in that space', conflict: true }, 409)
    }
    throw err
  }

  return c.json({
    id,
    spaceSlug: dest.slug,
    siteSlug: slug,
    fileCount: copied.length,
    forkedFrom: `${spaceSlug}/${siteSlug}`,
    url: `${c.env.APP_URL}/${dest.slug}/${slug}`,
  })
})

// DELETE /api/sites/:spaceSlug/:siteSlug — hard delete (owner or superadmin). Purges R2 first.
// The superadmin arm is the ONE power an admin holds over a site it cannot read: it may remove
// someone else's page (and archive/restore it via the admin panel) but never open, replace, retier,
// share, move, or moderate it. Every one of those is owner-only — see lib/access.ts.
sites.delete('/:spaceSlug/:siteSlug', requireAuth, requireControlGrant, async (c) => {
  const user = c.get('user')
  const db = c.get('db')
  // An API key may create sites (deploy is the headline use case) but may not delete them. Checked
  // BEFORE the ownership lookup so a key learns nothing about the site's existence or owner.
  if (c.get('credential').kind === 'key') return c.json({ error: 'forbidden' }, 403)
  const { spaceSlug, siteSlug } = c.req.param()
  const site = await resolveSite(db, spaceSlug, siteSlug)
  if (!site) return c.json({ error: 'not found' }, 404)
  if (site.ownerId !== user.id && user.role !== 'superadmin') {
    return c.json({ error: 'forbidden' }, 403)
  }

  await deleteSiteObjects(db, c.env.GLANCE_FILES, site.id)
  await db.delete(sitesTable).where(eq(sitesTable.id, site.id)) // FK cascade removes files rows

  return c.json({ ok: true })
})
