import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { events, sites as sitesTable, siteUserShares } from '../db/schema'
import { siteLabel } from '../lib/content-origin'
import { ANONYMOUS_VIEWER } from '../lib/public-sites'
import { verifyToken } from '../lib/token'
import { mintToken, setup as contentSetup } from '../test/content-fixtures'
import { listMentionableUsers } from '../db/repo'
import { makeDb, makeKv, seedFile, seedMember, seedNotification, seedSite, seedSpace, seedUser } from '../test/harness'
import { APP_URL, auth, makeRouteApp, mintUser, type RouteApp } from '../test/route-fixtures'
import type { AppEnv } from '../types'
import { auth as authRoutes } from './auth'
import { upload } from './upload'

// PUBLIC_SITES_DOMAIN turns on a `public` tier: a page anyone can open with the link, signed in
// or not. Only an account in that domain can publish one, and a signed-out visitor gets the page
// and nothing else. Every case that matters also runs WITHOUT the setting, to pin that a deploy
// which never set it answers exactly as before.

const DOMAIN = 'example.com'
// An open sign-up deploy takes content only with one content origin per site.
const OPEN = { ALLOWED_HD: '*', CONTENT_URL: 'https://*.pages.example.com' }

async function setup(vars: Record<string, unknown> = { PUBLIC_SITES_DOMAIN: DOMAIN }) {
  const ctx = makeRouteApp()
  ctx.app.route('/api/upload', upload)
  const env = { ...ctx.env, ...OPEN, ...vars } as AppEnv['Bindings']
  await mintUser(ctx.db, ctx.kv, 'ada', { email: `ada@${DOMAIN}` }) // may publish
  // Ada's credential carries the mark an open-signup sign-in leaves when the mailbox was proven.
  await ctx.kv.put('cli:tok-ada', JSON.stringify({ id: 'ada', email: `ada@${DOMAIN}`, name: null, role: 'member', mailboxProven: true }))
  await mintUser(ctx.db, ctx.kv, 'bob', { email: 'bob@gmail.com' }) // signed up from outside
  for (const id of ['ada', 'bob']) {
    await seedSpace(ctx.db, { id, slug: id, type: 'personal', createdBy: id })
    await seedMember(ctx.db, id, id)
  }
  return { ...ctx, env }
}

type Ctx = Awaited<ReturnType<typeof setup>>

const visibilityOf = async (db: RouteApp['db'], slug: string) =>
  (await db.select({ v: sitesTable.visibility }).from(sitesTable).where(eq(sitesTable.slug, slug)))[0]?.v

/** A site in `owner`'s personal space with one index.html, stored with `visibility` directly. */
async function seedPage(
  s: Ctx,
  owner: string,
  slug: string,
  visibility: 'private' | 'members' | 'team' | 'public',
  over = {},
) {
  const id = await seedSite(s.db, { spaceId: owner, ownerId: owner, slug, visibility, ...over })
  await seedFile(s.db, s.r2, id, { path: 'index.html', text: '<h1>hi</h1>' })
  return id
}

const meta = (s: Ctx, path: string, as?: string, headers: Record<string, string> = {}) =>
  s.app.request(`/api/sites/${path}`, { headers: { ...(as ? auth(as) : {}), ...headers } }, s.env)

const patch = (s: Ctx, path: string, as: string, visibility: string) =>
  s.app.request(
    `/api/sites/${path}`,
    { method: 'PATCH', headers: auth(as), body: JSON.stringify({ visibility }) },
    s.env,
  )

function uploadAs(s: Ctx, user: string, slug: string, visibility: string) {
  const fd = new FormData()
  fd.append('files', new File(['<h1>hi</h1>'], 'index.html', { type: 'text/html' }))
  fd.append('visibility', visibility)
  return s.app.request(
    `/api/upload/${user}/${slug}`,
    { method: 'POST', headers: { Authorization: `Bearer tok-${user}`, Origin: APP_URL }, body: fd },
    s.env,
  )
}

describe('who can make a page public', () => {
  test('an account in the domain can, on create, upload and change', async () => {
    const s = await setup()
    const created = await s.app.request(
      '/api/sites',
      {
        method: 'POST',
        headers: auth('ada'),
        body: JSON.stringify({ spaceSlug: 'ada', siteSlug: 'made', visibility: 'public' }),
      },
      s.env,
    )
    expect(created.status).toBe(201)
    expect(await visibilityOf(s.db, 'made')).toBe('public')

    const uploaded = await uploadAs(s, 'ada', 'uploaded', 'public')
    expect(uploaded.status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('public')
    // The response says what was stored, so a client (the CLI) can report it.
    expect(((await uploaded.json()) as { visibility?: string }).visibility).toBe('public')

    await seedPage(s, 'ada', 'changed', 'private')
    expect((await patch(s, 'ada/changed', 'ada', 'public')).status).toBe(200)
    expect(await visibilityOf(s.db, 'changed')).toBe('public')
  })

  test('an outside account cannot: the page stays signed-in only', async () => {
    const s = await setup()
    const refused = await uploadAs(s, 'bob', 'uploaded', 'public')
    expect(refused.status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('members')
    expect(((await refused.json()) as { visibility?: string }).visibility).toBe('members')

    await seedPage(s, 'bob', 'changed', 'private')
    expect((await patch(s, 'bob/changed', 'bob', 'public')).status).toBe(200)
    expect(await visibilityOf(s.db, 'changed')).toBe('members')
    expect((await meta(s, 'bob/changed')).status).toBe(401)
  })

  test('with "*" every account can, and a signed-out visitor gets the page', async () => {
    const s = await setup({ PUBLIC_SITES_DOMAIN: '*' })
    expect((await uploadAs(s, 'bob', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('public')
    expect((await meta(s, 'bob/uploaded')).status).toBe(200)
  })

  test('default deploy: nobody can, the value is the legacy one', async () => {
    const s = await setup({})
    expect((await uploadAs(s, 'ada', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('members')
    const company = await setup({ ALLOWED_HD: DOMAIN })
    expect((await uploadAs(company, 'ada', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(company.db, 'uploaded')).toBe('team')
  })

  test('a copy of a public page is not public, whoever forks it', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', 'public')
    for (const who of ['ada', 'bob']) {
      const res = await s.app.request(
        '/api/sites/ada/doc/fork',
        { method: 'POST', headers: auth(who), body: '{}' },
        s.env,
      )
      expect(res.status).toBe(200)
    }
    const copies = await s.db.select({ slug: sitesTable.slug, v: sitesTable.visibility }).from(sitesTable)
    expect(copies.filter((c) => c.slug !== 'doc').map((c) => c.v)).toEqual(['private', 'private'])
  })
})

describe('a signed-out visitor', () => {
  test('gets a public page: view only, no manifest, a token bound to no account', async () => {
    const s = await setup()
    const id = await seedPage(s, 'ada', 'doc', 'public', { title: 'Hello' })
    const res = await meta(s, 'ada/doc')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      id,
      title: 'Hello',
      visibility: 'public',
      anonymous: true,
      isOwner: false,
      canReplace: false,
      starred: false,
      indexPath: 'index.html',
    })
    expect(body.files).toBeUndefined()
    expect(body.contentVersion).toBeUndefined()
    const token = String(body.contentUrl).match(/\/_t\/([^/]+)\/ada\/doc\/$/)?.[1]
    expect(await verifyToken(s.env.CONTENT_TOKEN_SECRET, `ada/doc@${siteLabel(id)}`, token)).toBe(ANONYMOUS_VIEWER)
  })

  test.each(['private', 'members', 'team'] as const)('is asked to sign in for a %s page', async (tier) => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', tier)
    expect((await meta(s, 'ada/doc')).status).toBe(401)
  })

  test('gets 410 for an archived or expired public page, 404 for a missing one', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'gone', 'public', { status: 'archived' })
    await seedPage(s, 'ada', 'late', 'public', { expiresAt: '2000-01-01T00:00:00.000Z' })
    expect((await meta(s, 'ada/gone')).status).toBe(410)
    expect((await meta(s, 'ada/late')).status).toBe(410)
    expect((await meta(s, 'ada/nope')).status).toBe(404)
  })

  test('loses the page the moment it stops being public', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', 'public')
    expect((await meta(s, 'ada/doc')).status).toBe(200)
    expect((await patch(s, 'ada/doc', 'ada', 'private')).status).toBe(200)
    expect((await meta(s, 'ada/doc')).status).toBe(401)
  })

  test('reaches nothing else on a public page', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', 'public')
    for (const path of [
      'ada/doc/comments?file=index.html',
      'ada/doc/summary',
      'ada/doc/shares',
      'ada/doc/exists',
      'mine',
    ]) {
      expect((await meta(s, path)).status).toBe(401)
    }
    const fork = await s.app.request(
      '/api/sites/ada/doc/fork',
      { method: 'POST', headers: { Origin: APP_URL }, body: '{}' },
      s.env,
    )
    expect(fork.status).toBe(401)
  })

  test('is limited per address when the deploy binds a limiter', async () => {
    const seen: string[] = []
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        seen.push(key)
        return { success: seen.length < 3 }
      },
    }
    const s = await setup({ PUBLIC_SITES_DOMAIN: DOMAIN, PUBLIC_VIEW_LIMITER: limiter })
    await seedPage(s, 'ada', 'doc', 'public')
    await seedPage(s, 'ada', 'secret', 'private')
    const ip = { 'cf-connecting-ip': '203.0.113.7' }
    expect((await meta(s, 'ada/doc', undefined, ip)).status).toBe(200)
    expect((await meta(s, 'ada/doc', undefined, ip)).status).toBe(200)
    expect((await meta(s, 'ada/doc', undefined, ip)).status).toBe(429)
    expect(seen).toEqual(['203.0.113.7', '203.0.113.7', '203.0.113.7'])
    // Neither a signed-in viewer nor a page that is not public ever touches the limiter.
    expect((await meta(s, 'ada/doc', 'bob')).status).toBe(200)
    expect((await meta(s, 'ada/secret', undefined, ip)).status).toBe(401)
    expect(seen.length).toBe(3)
  })

  test('default deploy: even a row stored as public needs a sign-in', async () => {
    const s = await setup({})
    await seedPage(s, 'ada', 'doc', 'public')
    expect((await meta(s, 'ada/doc')).status).toBe(401)
  })
})

describe('a signed-in viewer of a public page', () => {
  test('opens it like any page they can reach, with their own token', async () => {
    const s = await setup()
    const docId = await seedPage(s, 'ada', 'doc', 'public')
    const res = await meta(s, 'ada/doc', 'bob')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.anonymous).toBeUndefined()
    const token = String(body.contentUrl).match(/\/_t\/([^/]+)\//)?.[1]
    expect(await verifyToken(s.env.CONTENT_TOKEN_SECRET, `ada/doc@${siteLabel(docId)}`, token)).toBe('bob')
  })
})

// Where a public page shows up for signed-in accounts. Inside one company it is still a page every
// colleague can open, so it keeps its place next to `team`. On a deploy anyone can sign up to it
// is a page for people who were given the link: it opens, but it is not listed to strangers.
describe('listing public pages to signed-in accounts', () => {
  const COMPANY = { ALLOWED_HD: DOMAIN, PUBLIC_SITES_DOMAIN: DOMAIN }
  const slugs = async (res: Response) => ((await res.json()) as { siteSlug?: string; slug?: string }[]).map((r) => r.siteSlug ?? r.slug)

  test('company deploy: a public page stays in the team feed and in search', async () => {
    const s = await setup(COMPANY)
    await seedPage(s, 'ada', 'handbook', 'public', { title: 'Handbook' })
    expect(await slugs(await meta(s, 'team', 'bob'))).toEqual(['handbook'])
    expect(await slugs(await meta(s, 'search?q=handbook', 'bob'))).toEqual(['handbook'])
  })

  test('open sign-up: a stranger finds it in neither, nor on the owner\'s space page', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'handbook', 'public', { title: 'Handbook' })
    expect(await slugs(await meta(s, 'team', 'bob'))).toEqual([])
    expect(await slugs(await meta(s, 'search?q=handbook', 'bob'))).toEqual([])
    const space = await s.app.request('/api/spaces/ada/sites', { headers: auth('bob') }, s.env)
    expect(await slugs(space)).toEqual([])
    // It still opens with the link, and its owner still sees it listed.
    expect((await meta(s, 'ada/handbook', 'bob')).status).toBe(200)
    const own = await s.app.request('/api/spaces/ada/sites', { headers: auth('ada') }, s.env)
    expect(await slugs(own)).toEqual(['handbook'])
  })

  test('company deploy: the space page lists it to a colleague, like a team page', async () => {
    const s = await setup(COMPANY)
    await seedPage(s, 'ada', 'handbook', 'public')
    const space = await s.app.request('/api/spaces/ada/sites', { headers: auth('bob') }, s.env)
    expect(await slugs(space)).toEqual(['handbook'])
  })

  test('the people of a public page\'s space can still be mentioned on it', async () => {
    const s = await setup()
    await seedSpace(s.db, { id: 'grp', slug: 'grp', type: 'group', createdBy: 'ada' })
    await seedMember(s.db, 'grp', 'ada')
    await seedMember(s.db, 'grp', 'bob')
    const id = await seedSite(s.db, { spaceId: 'grp', ownerId: 'ada', slug: 'doc', visibility: 'public' })
    const site = { id, spaceId: 'grp', visibility: 'public' as const, ownerId: 'ada', status: 'active' as const }
    expect((await listMentionableUsers(s.db, site, 'ada', true)).map((u) => u.id)).toEqual(['bob'])
    // And nobody else: with open sign-up a public page is not a directory of every account.
    await mintUser(s.db, s.kv, 'cy', { email: 'cy@yahoo.com' })
    expect((await listMentionableUsers(s.db, site, 'ada', true)).map((u) => u.id)).toEqual(['bob'])
    // Nor is a `team` page left over from before the deploy opened sign-up.
    expect((await listMentionableUsers(s.db, { ...site, visibility: 'team' }, 'ada', true)).map((u) => u.id)).toEqual(['bob'])
    // Inside one company both tiers reach every colleague, as `team` always did.
    for (const visibility of ['team', 'public'] as const) {
      const all = await listMentionableUsers(s.db, { ...site, visibility }, 'ada')
      expect(all.map((u) => u.id).sort()).toEqual(['bob', 'cy'])
    }
  })

  test('the mention list a route returns follows the deploy mode', async () => {
    const open = await setup()
    await seedPage(open, 'ada', 'doc', 'public')
    // A stranger who was handed the link is told about nobody attached to the page.
    const strangers = await meta(open, 'ada/doc/mentionable', 'bob')
    expect(await strangers.json()).toEqual([])
    // Someone the page is shared with still sees its people.
    const pageId = (await open.db.select().from(sitesTable).where(eq(sitesTable.slug, 'doc')))[0]?.id as string
    await open.db.insert(siteUserShares).values({ siteId: pageId, userId: 'bob', role: 'viewer' })
    const sharee = await meta(open, 'ada/doc/mentionable', 'bob')
    expect(((await sharee.json()) as { id: string }[]).map((u) => u.id)).toEqual(['ada'])
    const company = await setup(COMPANY)
    await seedPage(company, 'ada', 'doc', 'public')
    await mintUser(company.db, company.kv, 'cy', { email: `cy@${DOMAIN}` })
    const colleagues = await meta(company, 'ada/doc/mentionable', 'bob')
    expect(((await colleagues.json()) as { id: string }[]).map((u) => u.id).sort()).toEqual(['ada', 'cy'])
  })

  test('open sign-up: a team page left over from before is not found by search either', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'legacy', 'team', { title: 'Legacy' })
    expect(await slugs(await meta(s, 'search?q=legacy', 'bob'))).toEqual([])
    expect(await slugs(await meta(s, 'search?q=legacy', 'ada'))).toEqual(['legacy'])
  })

  test('re-sending the tier a page is already on never moves it', async () => {
    // Bob's page went public while everyone could publish; the rule was then narrowed to one domain.
    const s = await setup()
    await seedPage(s, 'bob', 'mine', 'public')
    expect((await patch(s, 'bob/mine', 'bob', 'public')).status).toBe(200)
    expect(await visibilityOf(s.db, 'mine')).toBe('public')
    // Same for a team page on a deploy that has since opened sign-up.
    await seedPage(s, 'bob', 'old', 'team')
    expect((await patch(s, 'bob/old', 'bob', 'team')).status).toBe(200)
    expect(await visibilityOf(s.db, 'old')).toBe('team')
    // Actually asking for a different tier still goes through the rules.
    expect((await patch(s, 'bob/old', 'bob', 'public')).status).toBe(200)
    expect(await visibilityOf(s.db, 'old')).toBe('members')
  })

  test('an editor\'s redeploy is told the tier the page is really on', async () => {
    const s = await setup()
    const id = await seedPage(s, 'bob', 'theirs', 'private')
    await s.db.insert(siteUserShares).values({ siteId: id, userId: 'ada', role: 'editor' })
    const fd = new FormData()
    fd.append('files', new File(['<h1>v2</h1>'], 'index.html', { type: 'text/html' }))
    fd.append('visibility', 'public')
    fd.append('expectedVersion', '0')
    const res = await s.app.request(
      '/api/upload/bob/theirs?replace=true',
      { method: 'POST', headers: { Authorization: 'Bearer tok-ada', Origin: APP_URL }, body: fd },
      s.env,
    )
    expect(res.status).toBe(200)
    expect(((await res.json()) as { visibility?: string }).visibility).toBe('private')
    expect(await visibilityOf(s.db, 'theirs')).toBe('private')
  })

  test('default deploy: the team feed query is the plain team filter', async () => {
    const s = await setup({ ALLOWED_HD: DOMAIN })
    await seedPage(s, 'ada', 'stray', 'public') // a row the default deploy can never store
    await seedPage(s, 'ada', 'shared', 'team')
    expect(await slugs(await meta(s, 'team', 'bob'))).toEqual(['shared'])
  })

  test('answering an old access request with "team" never narrows a page that is now public', async () => {
    const s = await setup(COMPANY)
    const id = await seedPage(s, 'ada', 'doc', 'public')
    const request = await seedNotification(s.db, { recipientId: 'ada', actorId: 'bob', siteId: id, type: 'access_request' })
    const res = await s.app.request(
      `/api/sites/access-requests/${request}/approve`,
      { method: 'POST', headers: auth('ada'), body: JSON.stringify({ mode: 'team' }) },
      s.env,
    )
    expect(res.status).toBeLessThan(500)
    expect(await visibilityOf(s.db, 'doc')).toBe('public')
    expect((await meta(s, 'ada/doc')).status).toBe(200)
  })
})

describe('admin site list', () => {
  test('can be filtered to rows stored as public, even after the tier is turned off', async () => {
    for (const vars of [{ PUBLIC_SITES_DOMAIN: DOMAIN }, {}]) {
      const s = await setup(vars)
      await mintUser(s.db, s.kv, 'root', { role: 'superadmin' })
      await seedPage(s, 'ada', 'open', 'public')
      await seedPage(s, 'ada', 'closed', 'private')
      const res = await s.app.request('/api/admin/sites?visibility=public', { headers: auth('root') }, s.env)
      const body = (await res.json()) as { sites?: { siteSlug: string }[] } | { siteSlug: string }[]
      const rows = Array.isArray(body) ? body : (body.sites ?? [])
      expect(rows.map((r) => r.siteSlug)).toEqual(['open'])
    }
  })
})

describe('GET /api/auth/me', () => {
  async function me(vars: Record<string, unknown>, email: string, proven = true) {
    const db = makeDb()
    const kv = makeKv()
    const env = { APP_URL, SESSION_SECRET: 's', GLANCE_SESSIONS: kv, ...OPEN, ...vars } as unknown as AppEnv['Bindings']
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
      c.set('db', db)
      await next()
    })
    app.route('/api/auth', authRoutes)
    await seedUser(db, { id: 'u', email })
    const mark = proven ? { mailboxProven: true } : {}
    await kv.put('cli:tok-u', JSON.stringify({ id: 'u', email, name: null, role: 'member', ...mark }))
    const res = await app.request('/api/auth/me', { headers: { Authorization: 'Bearer tok-u' } }, env)
    return (await res.json()) as Record<string, unknown>
  }

  test('says whether the deploy has the tier at all, apart from who may publish', async () => {
    expect((await me({ PUBLIC_SITES_DOMAIN: DOMAIN }, 'bob@gmail.com')).publicSites).toBe(true)
    expect('publicSites' in (await me({}, `ada@${DOMAIN}`))).toBe(false)
  })

  test('says who may publish publicly, and says nothing on a default deploy', async () => {
    expect((await me({ PUBLIC_SITES_DOMAIN: DOMAIN }, `ada@${DOMAIN}`)).canPublishPublic).toBe(true)
    expect('canPublishPublic' in (await me({ PUBLIC_SITES_DOMAIN: DOMAIN }, 'bob@gmail.com'))).toBe(false)
    expect('canPublishPublic' in (await me({}, `ada@${DOMAIN}`))).toBe(false)
    // Open sign-up with a named domain: the right address without the sign-in proof is not enough.
    expect('canPublishPublic' in (await me({ PUBLIC_SITES_DOMAIN: DOMAIN }, `ada@${DOMAIN}`, false))).toBe(false)
  })

  test('the proof holds only for the address it was given for', async () => {
    const s = await setup()
    const make = (siteSlug: string) =>
      s.app.request('/api/sites', { method: 'POST', headers: auth('ada'), body: JSON.stringify({ spaceSlug: 'ada', siteSlug, visibility: 'public' }) }, s.env)
    await make('before')
    // The session was marked for another address than the account has now.
    await s.kv.put('cli:tok-ada', JSON.stringify({ id: 'ada', email: `someone-else@${DOMAIN}`, name: null, role: 'member', mailboxProven: true }))
    await make('after')
    expect([await visibilityOf(s.db, 'before'), await visibilityOf(s.db, 'after')]).toEqual(['public', 'members'])
  })
})

describe('content worker', () => {
  async function page(visibility: 'private' | 'team' | 'public', over = {}) {
    const base = contentSetup()
    const s = { ...base, env: { ...(base.env as object), PUBLIC_SITES_DOMAIN: DOMAIN } as typeof base.env }
    const owner = await seedUser(s.db)
    const sp = await seedSpace(s.db, { createdBy: owner, slug: 'sp' })
    const siteId = await seedSite(s.db, { spaceId: sp, ownerId: owner, slug: 'site', visibility, ...over })
    await seedFile(s.db, s.r2, siteId, { path: 'index.html', text: '<html><body><h1>hi</h1></body></html>' })
    await seedFile(s.db, s.r2, siteId, { path: 'notes.md', text: '# notes', mimeType: 'text/markdown' })
    const get = async (path: string, token = mintToken(ANONYMOUS_VIEWER, 'sp/site')) =>
      s.app.request(`/_t/${await token}/sp/site/${path}`, {}, s.env)
    // The same request against a content worker whose deploy has no public tier (any more).
    const getWithTierOff = async (path: string) =>
      s.app.request(`/_t/${await mintToken(ANONYMOUS_VIEWER, 'sp/site')}/sp/site/${path}`, {}, base.env)
    return { ...s, siteId, owner, get, getWithTierOff, envWithTierOff: base.env }
  }

  test('per-site origins: a page is served on its own host and exists on no other', async () => {
    const s = await page('public')
    const other = await seedSite(s.db, { spaceId: (await seedSpace(s.db, { createdBy: s.owner, slug: 'sp2' })), ownerId: s.owner, slug: 'other', visibility: 'public' })
    const env = { ...(s.env as object), CONTENT_URL: 'https://*.pages.example.com' } as typeof s.env
    const at = async (host: string, userId: string = ANONYMOUS_VIEWER) =>
      s.app.request(`https://${host}/_t/${await mintToken(userId, 'sp/site')}/sp/site/index.html`, {}, env)
    expect((await at(`${siteLabel(s.siteId)}.pages.example.com`)).status).toBe(200)
    // Another site's host, the shared host, and a made-up one: the page is not there, for a
    // visitor's token and for a signed-in viewer's alike.
    for (const host of [`${siteLabel(other)}.pages.example.com`, 'static.pages.example.com', 'nope.pages.example.com']) {
      expect((await at(host)).status).toBe(404)
      expect((await at(host, s.owner)).status).toBe(404)
    }
    // A content worker that was never given CONTENT_URL still holds the line, because the API
    // signs the token for the site's own host: on any other host the token does not verify.
    const bound = async (host: string) =>
      s.app.request(`https://${host}/_t/${await mintToken(ANONYMOUS_VIEWER, `sp/site@${siteLabel(s.siteId)}`)}/sp/site/index.html`, {}, s.env)
    expect((await bound(`${siteLabel(s.siteId)}.pages.example.com`)).status).toBe(200)
    expect((await bound(`${siteLabel(other)}.pages.example.com`)).status).toBe(403)
    expect((await bound('static.pages.example.com')).status).toBe(403)
    // Without the setting the host is not looked at.
    expect((await s.app.request(`https://whatever.example.net/_t/${await mintToken(ANONYMOUS_VIEWER, 'sp/site')}/sp/site/index.html`, {}, s.env)).status).toBe(200)
  })

  test('open sign-up on the shared content origin takes no content: upload and fork are refused', async () => {
    const s = await setup()
    const sharedOrigin = { ...s.env, CONTENT_URL: 'https://content.example.com' } as AppEnv['Bindings']
    await seedPage(s, 'ada', 'src', 'public')
    const fd = () => {
      const f = new FormData()
      f.append('files', new File(['<h1>hi</h1>'], 'index.html', { type: 'text/html' }))
      return f
    }
    const up = (env: AppEnv['Bindings']) =>
      s.app.request('/api/upload/bob/fresh-page', { method: 'POST', headers: { Authorization: 'Bearer tok-bob', Origin: APP_URL }, body: fd() }, env)
    const fork = (env: AppEnv['Bindings']) =>
      s.app.request('/api/sites/ada/src/fork', { method: 'POST', headers: auth('bob'), body: '{}' }, env)
    const refusedUpload = await up(sharedOrigin)
    expect(refusedUpload.status).toBe(503)
    expect(((await refusedUpload.json()) as { error: string }).error).toContain('one content origin per site')
    expect((await fork(sharedOrigin)).status).toBe(503)
    expect(await visibilityOf(s.db, 'fresh-page')).toBeUndefined()
    // The same deploy with per-site origins takes both.
    expect((await up(s.env)).status).toBe(200)
    expect((await fork(s.env)).status).toBe(200)
    // A single-company deploy keeps publishing on the shared origin, as it always has.
    const company = { ...sharedOrigin, ALLOWED_HD: DOMAIN } as AppEnv['Bindings']
    expect((await s.app.request('/api/upload/ada/co-page', { method: 'POST', headers: { Authorization: 'Bearer tok-ada', Origin: APP_URL }, body: fd() }, company)).status).toBe(200)
  })

  test('per-site origins: the API hands each site an address on its own host', async () => {
    const s = await setup()
    const env = { ...s.env, CONTENT_URL: 'https://*.pages.example.com' } as AppEnv['Bindings']
    const one = await seedPage(s, 'ada', 'one', 'public')
    const two = await seedPage(s, 'ada', 'two', 'public')
    const urlOf = async (slug: string, as?: string) =>
      new URL(((await (await s.app.request(`/api/sites/ada/${slug}`, { headers: as ? auth(as) : {} }, env)).json()) as { contentUrl: string }).contentUrl)
    expect((await urlOf('one')).origin).toBe(`https://${siteLabel(one)}.pages.example.com`)
    expect((await urlOf('two')).origin).toBe(`https://${siteLabel(two)}.pages.example.com`)
    expect((await urlOf('one', 'ada')).origin).toBe(`https://${siteLabel(one)}.pages.example.com`)
    // The token in that address is signed for the host too, not for the site alone.
    const token = (await urlOf('one')).pathname.split('/')[2]
    expect(await verifyToken(s.env.CONTENT_TOKEN_SECRET, 'ada/one', token)).toBeNull()
    expect(await verifyToken(s.env.CONTENT_TOKEN_SECRET, `ada/one@${siteLabel(one)}`, token)).toBe(ANONYMOUS_VIEWER)
    // A single-company deploy without the setting: the one shared origin, as before.
    const company = { ...s.env, ALLOWED_HD: DOMAIN, CONTENT_URL: 'https://content.example.com' } as AppEnv['Bindings']
    const shared = (await (await s.app.request('/api/sites/ada/one', {}, company)).json()) as { contentUrl: string }
    expect(shared.contentUrl.startsWith('https://content.example.com/_t/')).toBe(true)
  })

  test('turning the tier off stops a visitor link that was already handed out', async () => {
    const s = await page('public')
    expect((await s.get('index.html')).status).toBe(200)
    expect((await s.getWithTierOff('index.html')).status).toBe(403)
    // A signed-in viewer's token is not affected by the setting.
    const viewer = await seedUser(s.db)
    const signedIn = await s.app.request(`/_t/${await mintToken(viewer, 'sp/site')}/sp/site/index.html`, {}, s.envWithTierOff)
    expect(signedIn.status).toBe(200)
  })

  test('a visitor copy of a rendered markdown page is not left in caches', async () => {
    const s = await page('public')
    expect((await s.get('notes.md')).headers.get('cache-control')).toBe('private, no-cache')
  })

  test('a visitor gets no folder listing, only files asked for by name', async () => {
    const s = await page('public')
    await seedFile(s.db, s.r2, s.siteId, { path: 'attachments/budget.csv', text: 'a,b', mimeType: 'text/csv' })
    await seedFile(s.db, s.r2, s.siteId, { path: 'attachments/draft.md', text: '# draft', mimeType: 'text/markdown' })
    const listing = await s.get('attachments/')
    expect(listing.status).toBe(404)
    expect(await listing.text()).not.toContain('budget.csv')
    expect((await s.get('attachments/budget.csv')).status).toBe(200)
    // Control: a signed-in viewer still gets the listing.
    const signedIn = await s.get('attachments/', mintToken(s.owner, 'sp/site'))
    expect(signedIn.status).toBe(200)
    expect(await signedIn.text()).toContain('budget.csv')
  })

  test('serves a public page to a visitor token, out of search indexes', async () => {
    const s = await page('public')
    const res = await s.get('index.html')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<h1>hi</h1>')
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect((await s.get('notes.md')).status).toBe(200)
  })

  test('a visitor never gets the annotate client, glance.db or the raw source', async () => {
    const s = await page('public')
    const html = await (await s.get('index.html?glance_annotate=1')).text()
    expect(html).not.toContain('__GLANCE')
    expect(html).not.toContain('_glance/')
    // Control: the same request with an account behind it does get both.
    const signedIn = await (await s.get('index.html?glance_annotate=1', mintToken(s.owner, 'sp/site'))).text()
    expect(signedIn).toContain('__GLANCE_DB__')
    expect(signedIn).toContain('_glance/annotate.js')
    const md = await s.get('notes.md?glance_annotate=1&raw=1')
    expect(md.headers.get('content-type')).toContain('text/html')
    expect(await md.text()).not.toContain('# notes')
  })

  test('a visitor view is not counted; a signed-in one still is', async () => {
    const s = await page('public')
    await s.get('index.html')
    expect(await s.db.select().from(events)).toEqual([])
    const viewer = await seedUser(s.db)
    await s.get('index.html', mintToken(viewer, 'sp/site'))
    expect((await s.db.select().from(events)).map((e) => e.userId)).toEqual([viewer])
  })

  test.each(['private', 'team'] as const)('refuses a visitor token on a %s page', async (tier) => {
    const s = await page(tier)
    expect((await s.get('index.html')).status).toBe(401)
  })

  test('refuses a visitor token on an archived or expired public page', async () => {
    expect((await (await page('public', { status: 'archived' })).get('index.html')).status).toBe(410)
    expect((await (await page('public', { expiresAt: '2000-01-01T00:00:00.000Z' })).get('index.html')).status).toBe(410)
  })

  test('an address with no token is still refused, public or not', async () => {
    const s = await page('public')
    expect((await s.app.request('/sp/site/index.html', {}, s.env)).status).toBe(403)
  })
})
