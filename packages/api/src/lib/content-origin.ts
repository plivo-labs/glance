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
type OriginEnv = { CONTENT_URL?: unknown }

const WILDCARD = /^(https?:\/\/)\*\.([a-z0-9.-]+(?::\d+)?)\/?$/i

function wildcard(env: OriginEnv): { scheme: string; base: string } | null {
  const m = WILDCARD.exec(envText(env.CONTENT_URL).trim())
  return m ? { scheme: m[1].toLowerCase(), base: m[2].toLowerCase() } : null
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
