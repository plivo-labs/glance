import { envText } from './env'

// Where a site's files are served from.
//
// By default every site shares the one content origin, CONTENT_URL. That keeps uploaded pages
// away from the app's session cookie, but not from each other: two pages on one origin can read
// each other's storage and, given a window reference, each other's DOM. Inside one company that
// is a small risk. Where strangers publish next to each other it is not.
//
// A deploy that owns a wildcard hostname can give every site its own origin by putting one `*`
// label in CONTENT_URL ("https://*.pages.example.com"). The `*` becomes a label derived from
// the site's id, the content worker (which needs the same CONTENT_URL) refuses a site asked for
// on any other host, and the browser's same-origin policy then does the separating.
//
// The base must be a name of its own. If the app's host sat under it ("*.example.com" with the app
// on glance.example.com), every site would be a sibling of the app and the CORS and CSP rules
// below would cover the app's own origin, so such a value is not read as a wildcard at all: the
// deploy then has no working content address, which is loud, instead of a quiet overlap.
type OriginEnv = { CONTENT_URL?: unknown; APP_URL?: unknown }

const WILDCARD = /^(https?:\/\/)\*\.([a-z0-9.-]+(?::\d+)?)\/?$/i

function wildcard(env: OriginEnv): { scheme: string; base: string } | null {
  const m = WILDCARD.exec(envText(env.CONTENT_URL).trim())
  if (!m) return null
  const base = m[2].toLowerCase()
  const baseHost = base.replace(/:\d+$/, '')
  let appHost = ''
  try {
    appHost = new URL(envText(env.APP_URL)).hostname.toLowerCase()
  } catch {
    // No usable APP_URL to compare with; the configured value stands.
  }
  // (localhost is every local run's app host and content base at once, on different ports.)
  if (baseHost !== 'localhost' && appHost !== '' && (appHost === baseHost || appHost.endsWith(`.${baseHost}`))) return null
  return { scheme: m[1].toLowerCase(), base }
}

/** True when the deploy serves each site from its own origin. */
export function perSiteOrigins(env: OriginEnv): boolean {
  return wildcard(env) !== null
}

// Site-less URLs (the Slack card image) live on a label no site can have: site labels are ids,
// never this word.
const SHARED_LABEL = 'static'

/** The DNS label for a site. Ids are UUIDs, which are already valid labels; anything else is
 *  hex-encoded so two different ids can never share a label. */
export function siteLabel(siteId: string): string {
  const id = siteId.toLowerCase()
  if (id !== SHARED_LABEL && /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(id) && !id.startsWith('x-')) return id
  const hex = Array.from(new TextEncoder().encode(siteId), (b) => b.toString(16).padStart(2, '0')).join('')
  return `x-${hex}`.slice(0, 63)
}

const trimmed = (env: OriginEnv) => envText(env.CONTENT_URL).trim().replace(/\/$/, '')

/** The origin one site's files are served from. */
export function contentOrigin(env: OriginEnv, siteId: string): string {
  const w = wildcard(env)
  return w ? `${w.scheme}${siteLabel(siteId)}.${w.base}` : trimmed(env)
}

/** The origin for content-worker URLs that belong to no site. */
export function sharedContentOrigin(env: OriginEnv): string {
  const w = wildcard(env)
  return w ? `${w.scheme}${SHARED_LABEL}.${w.base}` : trimmed(env)
}

/** What a content token is signed for. With per-site origins the site's host label is part of it,
 *  so the token itself says which host it is good on: the content worker checks that from the
 *  request (hostBoundScope) whether or not it was given CONTENT_URL. */
export function tokenScope(env: OriginEnv, spaceSlug: string, siteSlug: string, siteId: string): string {
  const plain = `${spaceSlug}/${siteSlug}`
  return perSiteOrigins(env) ? `${plain}@${siteLabel(siteId)}` : plain
}

/** The host-bound scope a token must have been signed for to be used on this request's host. */
export function hostBoundScope(requestUrl: string, spaceSlug: string, siteSlug: string): string {
  const label = new URL(requestUrl).hostname.toLowerCase().split('.')[0]
  return `${spaceSlug}/${siteSlug}@${label}`
}

/** Content worker: may this request's host serve this site? Always yes without per-site origins. */
export function servesSite(env: OriginEnv, requestUrl: string, siteId: string): boolean {
  if (!perSiteOrigins(env)) return true
  return new URL(requestUrl).origin.toLowerCase() === contentOrigin(env, siteId)
}

/** The value for Access-Control-Allow-Origin on routes a served page calls. One fixed origin by
 *  default; with per-site origins, the caller's own origin when it is one of ours (one label under
 *  the base, nothing deeper), and otherwise an origin no page is served from. */
export function allowedContentOrigin(env: OriginEnv, requestOrigin: string | undefined): string {
  const w = wildcard(env)
  if (!w) return envText(env.CONTENT_URL)
  const origin = (requestOrigin ?? '').toLowerCase()
  if (origin.startsWith(w.scheme) && origin.endsWith(`.${w.base}`)) {
    const label = origin.slice(w.scheme.length, -(w.base.length + 1))
    if (/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(label)) return origin
  }
  return sharedContentOrigin(env)
}

/** The CSP source that covers every content origin of this deploy (`https://*.base` is itself a
 *  valid host-source, so the configured value is used as written). */
export function contentCspSource(env: OriginEnv): string {
  return trimmed(env)
}

/** What an upload or fork is refused with on an open sign-up deploy that still has the one shared
 *  content origin. There, accounts are strangers, and a stranger's page on the shared origin could
 *  reach other authors' pages in the same browser. So that deployment mode does not take content
 *  at all until each site has its own origin: the mitigation is required, not recommended. A
 *  single-company deploy is not affected. Null when publishing may go ahead. */
export function publishingBlocked(env: OriginEnv & { ALLOWED_HD?: unknown }): string | null {
  if (envText(env.ALLOWED_HD).trim() !== '*' || perSiteOrigins(env)) return null
  return 'publishing is off on this deploy: open sign-up needs one content origin per site (CONTENT_URL="https://*.your-domain", see DEPLOY.md)'
}
