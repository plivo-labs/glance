import { envText } from './env'
import type { Bindings } from '../types'

// Spaces that used to live on this address and now live on another instance.
//
// A deploy that hands its address to a new instance (say, the company instance moves to a new
// domain and this one opens to the public) still has links to the old spaces out in the world.
// Setting MOVED_SPACES_ORIGIN and listing those space slugs in KV does two things for them:
//   - a page request for `/<moved-space>/…` is redirected to the same path on that origin, and
//   - nobody here can take one of those slugs, so an old link can never land on someone else's page.
//
// The list is a JSON array of slugs under one KV key, so it has no size worth worrying about and
// can be replaced without a deploy:
//   wrangler kv key put --binding GLANCE_SESSIONS moved_spaces '["alice","platform"]'
//
// Unset (the default) the whole feature is inert: no KV read, no redirect, nothing reserved.

type MovedEnv = Pick<Bindings, 'MOVED_SPACES_ORIGIN' | 'APP_URL' | 'GLANCE_SESSIONS'>

export const MOVED_SPACES_KEY = 'moved_spaces'

const NONE: ReadonlySet<string> = new Set()
// The list changes about once in a deploy's life, so an isolate rereads it at most this often.
const MEMO_MS = 60_000
const memo = new WeakMap<KVNamespace, { at: number; slugs: ReadonlySet<string> }>()

/** The origin moved spaces redirect to, or null when the feature is off. A value that is not an
 *  http(s) URL, or that points back at this deploy (a redirect loop), also reads as off. */
export function movedSpacesOrigin(env: Pick<Bindings, 'MOVED_SPACES_ORIGIN' | 'APP_URL'>): string | null {
  const raw = envText(env.MOVED_SPACES_ORIGIN)
  if (!raw) return null
  let origin: string
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null
    origin = url.origin
  } catch {
    return null
  }
  try {
    if (new URL(env.APP_URL).origin === origin) return null
  } catch {
    // An unparseable APP_URL cannot be compared; the configured origin stands.
  }
  return origin
}

/** The moved space slugs. Empty when the feature is off or the list was never written. */
export async function movedSpaces(env: MovedEnv): Promise<ReadonlySet<string>> {
  if (!movedSpacesOrigin(env)) return NONE
  const kv = env.GLANCE_SESSIONS
  const cached = memo.get(kv)
  if (cached && Date.now() - cached.at < MEMO_MS) return cached.slugs
  const slugs = parseSlugs(await kv.get(MOVED_SPACES_KEY))
  memo.set(kv, { at: Date.now(), slugs })
  return slugs
}

/** The stored list as a set. A missing or malformed value reads as empty rather than failing a
 *  sign-in or a page load over an operator's typo. */
function parseSlugs(raw: string | null): ReadonlySet<string> {
  if (!raw) return NONE
  try {
    const stored: unknown = JSON.parse(raw)
    if (!Array.isArray(stored)) return NONE
    return new Set(stored.filter((s): s is string => typeof s === 'string' && s !== ''))
  } catch {
    return NONE
  }
}

/** Where a request for `url` should go when its first path segment is a moved space: the same
 *  path and query on `origin`. Null for every other path. */
export function movedSpaceTarget(origin: string, slugs: ReadonlySet<string>, url: URL): string | null {
  const space = url.pathname.split('/')[1]
  return space && slugs.has(space) ? `${origin}${url.pathname}${url.search}` : null
}
