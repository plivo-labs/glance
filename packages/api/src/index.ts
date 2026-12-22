import { contentCspSource } from './lib/content-origin'
import { Hono } from 'hono'
import { secureHeaders } from 'hono/secure-headers'
import { onError, sessionDb, withDb } from './db/client'
import { superadminExists } from './db/repo'
import { expireDueSites } from './lib/expiry'
import { purgeRetention } from './lib/retention'
import { cachedStats } from './lib/stats'
import { GLANCE_DB_JS } from './glancedb/bundle'
import { buildPublicConfig } from './lib/bootstrap'
import { INSTALL_PS1, INSTALL_SH } from './install-script'
import { movedSpaces, movedSpacesOrigin, movedSpaceTarget } from './lib/moved-spaces'
import { isGoogleEnabled, isOpenSignup } from './lib/oauth'
import { isOidcEnabled, oidcProviderName } from './lib/oidc'
import { trackCliUsage } from './middleware/analytics'
import { requireSameOrigin } from './middleware/auth'
import { admin } from './routes/admin'
import { apiKeys } from './routes/api-keys'
import { ask } from './routes/ask'
import { auth } from './routes/auth'
import { avatars } from './routes/avatars'
import { commentFeed } from './routes/comment-feed'
import { comments } from './routes/comments'
import { summary } from './routes/summary'
import { dataApi, dataToken } from './routes/data'
import { notifications } from './routes/notifications'
import { whatsNew } from './routes/whats-new'
import { sitePdf } from './routes/site-pdf'
import { sites } from './routes/sites'
import { slackEvents } from './routes/slack-events'
import { themes } from './routes/themes'
import { spaces } from './routes/spaces'
import { stars } from './routes/stars'
import { upload } from './routes/upload'
import { users } from './routes/users'
import type { AppEnv, Bindings } from './types'

// Main worker: /api/* (Hono) + the React SPA (static assets, configured in wrangler.jsonc).
// `run_worker_first: ["/api/*"]` routes API calls here; everything else falls through to
// the asset layer, which serves index.html for unknown paths (SPA client routing).
const app = new Hono<AppEnv>()
app.onError(onError)

// Page requests. By default the asset layer answers these and the worker never sees them
// (`run_worker_first` is `/api/*` only), so this is a pass-through. A deploy that redirects moved
// spaces (lib/moved-spaces.ts) widens `run_worker_first` so they arrive here: a request for
// `/<moved-space>/…` is sent to the same path on the other instance, and everything else is
// handed to the asset layer exactly as it would have been served. Registered first, so neither
// answer picks up the API's headers below (the SPA's own come from its `_headers` file).
app.use('*', async (c, next) => {
  const { pathname } = new URL(c.req.url)
  if (pathname === '/api' || pathname.startsWith('/api/') || !c.env.ASSETS) return next()
  const origin = movedSpacesOrigin(c.env)
  if (origin && (c.req.method === 'GET' || c.req.method === 'HEAD')) {
    // A failed list read must not take the whole site down with it: serve the page instead.
    const slugs = await movedSpaces(c.env).catch(() => null)
    const target = slugs && movedSpaceTarget(origin, slugs, new URL(c.req.url))
    if (target) {
      c.header('cache-control', 'no-store')
      return c.redirect(target, 302)
    }
  }
  return c.env.ASSETS.fetch(c.req.raw)
})

// CSP is built per-request so frame-src can reference the content origin (env-specific).
// 'unsafe-inline' is needed only for React inline style attributes; scripts stay 'self'.
app.use('*', (c, next) =>
  secureHeaders({
    strictTransportSecurity: 'max-age=31536000; includeSubDomains',
    xFrameOptions: 'DENY',
    xContentTypeOptions: 'nosniff',
    referrerPolicy: 'strict-origin-when-cross-origin',
    contentSecurityPolicy: {
      defaultSrc: ["'self'"],
      scriptSrc: ["'self'"],
      styleSrc: ["'self'", "'unsafe-inline'"],
      imgSrc: ["'self'", 'data:'],
      fontSrc: ["'self'"],
      connectSrc: ["'self'"],
      frameSrc: ["'self'", contentCspSource(c.env)],
      objectSrc: ["'none'"],
      baseUri: ["'self'"],
      formAction: ["'self'"],
    },
  })(c, next),
)
// Public installer: serves the repo-root install.sh (single source via build:install) with
// GLANCE_API_URL defaulted to this instance's APP_URL, so `curl -fsSL <origin>/api/install | sh`
// lands a CLI already pointed here — no env to set. APP_URL, not the request URL: behind a proxy
// (e.g. CloudFront in front of *.workers.dev) the worker sees the origin host, not the public one. Registered BEFORE the /api/* guards: it needs no DB and
// must accept plain curl (no Origin / no cookie). Lives under /api/* so run_worker_first reaches
// the worker instead of the SPA asset fallback.
app.get('/api/install', (c) => {
  const origin = new URL(c.env.APP_URL).origin
  const script = INSTALL_SH.replace(
    '#!/bin/sh\nset -eu\n',
    `#!/bin/sh\nset -eu\n\n# Defaulted by ${origin}/api/install — export GLANCE_API_URL before piping to override.\nGLANCE_API_URL="\${GLANCE_API_URL:-${origin}}"\n`,
  )
  return c.text(script, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
})

// Windows twin of /api/install: `irm <origin>/api/install.ps1 | iex`, same APP_URL defaulting.
app.get('/api/install.ps1', (c) => {
  const origin = new URL(c.env.APP_URL).origin
  const script = INSTALL_PS1.replace(
    '$apiUrl = $env:GLANCE_API_URL\n',
    `$apiUrl = if ($env:GLANCE_API_URL) { $env:GLANCE_API_URL } else { '${origin}' }\n`,
  )
  return c.text(script, 200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' })
})

// Shared-backend browser SDK (built from src/glancedb/client.ts — bun run build:db). Public GET
// (no auth/db) registered before the guards; no-store so SDK updates land immediately while the
// surface is young. Hosted pages get the same client injected by the content worker instead.
app.get('/api/glance.js', (c) =>
  c.body(GLANCE_DB_JS, 200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-store' }),
)

// Design-theme catalog + agent briefs. Public GETs, no DB — registered before the guards
// (the /api/install idiom) so agents can fetch a brief with plain curl before generating.
app.route('/api/themes', themes)

// Maintenance write freeze (e.g. during a database migration). WRITE_FREEZE=1 answers every
// unsafe /api/* request with 503 + Retry-After, plus the two sign-in callbacks (each writes the
// users row). Registered BEFORE /api/_data and the guards so the data plane freezes too; reads and
// preflights pass untouched, as does the data-token mint (a POST that writes nothing, needed for
// glance.db reads). Unset or 0 → no-op.
const WRITE_FREEZE_WRITING_GETS = new Set(['/api/auth/callback', '/api/auth/oidc/callback'])
app.use('/api/*', async (c, next) => {
  if (c.env.WRITE_FREEZE !== '1') return next()
  const read = ['GET', 'HEAD', 'OPTIONS'].includes(c.req.method) && !WRITE_FREEZE_WRITING_GETS.has(c.req.path)
  if (read || c.req.path.startsWith('/api/data-token/')) return next()
  return c.json({ error: 'maintenance' }, 503, { 'Retry-After': '300' })
})

// Shared-backend data plane. Registered BEFORE the /api/* guards (like /api/install): it is
// bearer-token authenticated and cross-origin from the content origin, so it must NOT inherit
// the cookie-based same-origin CSRF guard, and it manages its own DB + CORS. See routes/data.ts.
app.route('/api/_data', dataApi)

app.use('/api/*', requireSameOrigin)
app.use('/api/*', withDb)
app.use('/api/*', trackCliUsage)

app.get('/api/health', (c) => c.json({ status: 'ok' }))

// Public first-run config: what login options the SPA should offer. Behind requireSameOrigin
// + withDb (GET same-origin is fine); exposes only booleans, no secrets.
app.get('/api/config', async (c) =>
  c.json(
    buildPublicConfig({
      googleEnabled: isGoogleEnabled(c.env),
      oidcName: isOidcEnabled(c.env) ? oidcProviderName(c.env) : null,
      hasSuperadmin: await superadminExists(c.get('db')),
      bootstrapTokenSet: Boolean(c.env.BOOTSTRAP_TOKEN),
      openSignup: isOpenSignup(c.env),
      privacyUrl: c.env.PRIVACY_URL,
      termsUrl: c.env.TERMS_URL,
      acceptableUseUrl: c.env.ACCEPTABLE_USE_URL,
    }),
  ),
)
app.route('/api/auth', auth)
app.route('/api/spaces', spaces)
app.route('/api/sites', sites)
// Stars (GET /starred, POST|DELETE /:space/:site/star) mount BEFORE comments/summary: those two
// groups each register `use('*', requireAuth)` across /api/sites/*, and Hono runs middleware in
// registration order — anything mounted after them pays their auth reads on top of its own. The
// zero-star spec in sites-starred.test.ts pins /starred at ONE post-auth D1 request, but it runs
// against test/route-fixtures.ts, which MIRRORS this order rather than importing it — so a reorder
// here must be made there too, or the spec keeps passing while production regresses.
app.route('/api/sites', stars)
// Comments live under /api/sites/:space/:site/comments — three segments, so no collision with
// the two-segment site routes above. Mounted separately to keep the comments surface isolated.
app.route('/api/sites', comments)
// Summaries share the same three-segment isolation as comments and cannot shadow site routes.
app.route('/api/sites', summary)
app.route('/api/sites', sitePdf)
// Ask shares the same three-segment isolation as comments/summary and cannot shadow site routes.
app.route('/api/sites', ask)
app.route('/api/comments', commentFeed)
app.route('/api/upload', upload)
// Session-authenticated mint for shared-backend data tokens (owner → read+write, viewer → read).
app.route('/api/data-token', dataToken)
app.route('/api/users', users)
// Same-origin proxy for Google profile photos — keeps googleusercontent URLs (and viewer IPs)
// off the browser, so the CSP above stays `img-src 'self'`.
app.route('/api/avatars', avatars)
app.route('/api/notifications', notifications)
// Self-service control-plane API keys (mint/list/revoke), scoped to the caller's own keys.
app.route('/api/api-keys', apiKeys)
app.route('/api/whats-new', whatsNew)
app.route('/api/admin', admin)
// Slack Events API (link_shared → chat.unfurl). Authenticated by Slack's HMAC signature, not a
// session: requireSameOrigin above only guards COOKIE-authed unsafe methods, so this cookieless
// POST passes through it untouched and the signature check inside the route is the real gate.
app.route('/api/slack', slackEvents)

// The Durable Object class must be a NAMED export of the module wrangler.jsonc points `main` at,
// or the SITE_ROOM binding (class_name: "SiteRoom") fails to resolve at deploy time.
export { SiteRoom } from './realtime/site-room'

// Two cron ticks land on the same handler (wrangler.jsonc `triggers.crons`); branch on the cron
// expression rather than running both jobs on every tick.
const DAILY_PURGE_CRON = '0 3 * * *'

// Hourly: first expireDueSites (lib/expiry.ts) flips every site past its expiresAt to 'expired';
// then the synthetic stats visitor (issue #102, Option A). cachedStats already models
// refresh-only-when-stale, so a cron tick is just a caller on a fixed clock: each run recomputes
// only the halves past their soft TTL (window hourly, totals daily) and rewrites their KV
// entries, keeping GET /api/admin/stats on fresh KV with zero inline D1 compute. The defer is an
// inline await — there is no visitor waiting on this response, so nothing needs to run behind it.
//
// Daily retention purge (issue #82): trims `events` (90d) and read `notifications` (30d) — see
// lib/retention.ts for the delete shapes and how it preserves stats.ts's all-time totals.
export default {
  fetch: app.fetch,
  async scheduled(event, env, _ctx) {
    const db = sessionDb(env.GLANCE_DB, 'first-unconstrained')
    if (event.cron === DAILY_PURGE_CRON) {
      await purgeRetention(db)
      return
    }
    // Expiry first: it is the cheap, user-visible job, so a stats failure below can't skip it.
    await expireDueSites(db)
    await cachedStats(env.GLANCE_SESSIONS, db, (p) => p.then(() => {}))
  },
} satisfies ExportedHandler<Bindings>
