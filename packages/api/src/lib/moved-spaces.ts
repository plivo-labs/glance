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
//
// With the origin SET, the list is required: a missing or malformed value is an error, not an empty
// list. An empty list would mean "every name is free", and the one moment the list matters most (an
// address just handed over, old links still out there) is exactly when it might not be written yet.
// So a deploy writes the key before it sets the origin (`[]` if nothing moved), and until it reads
// cleanly no space can be created: `movedSpaces` throws, and the callers that allocate a slug refuse.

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

/** Thrown when the origin is set but the list cannot be trusted: absent, or not a JSON array. */
export class MovedSpacesUnavailable extends Error {
  constructor(why: string) {
    super(`moved spaces list unavailable: ${why}`)
  }
}

/** The moved space slugs. Empty when the feature is off. Throws (a KV failure, or
 *  MovedSpacesUnavailable) when it is on and the list cannot be read: callers that hand out a slug
 *  must refuse rather than treat that as "nothing is reserved". Only a good read is remembered.
 *
 *  `fresh` skips this isolate's copy. The redirect path runs on every page request and may use a
 *  list a minute old; handing out a slug is rare and must not, so those callers ask KV each time. */
export async function movedSpaces(env: MovedEnv, { fresh = false } = {}): Promise<ReadonlySet<string>> {
  if (!movedSpacesOrigin(env)) return NONE
  const kv = env.GLANCE_SESSIONS
  const cached = memo.get(kv)
  if (!fresh && cached && Date.now() - cached.at < MEMO_MS) return cached.slugs
  const slugs = parseSlugs(await kv.get(MOVED_SPACES_KEY))
  memo.set(kv, { at: Date.now(), slugs })
  return slugs
}

/** The stored list as a set. Anything but a JSON array is refused (see the note at the top). */
function parseSlugs(raw: string | null): ReadonlySet<string> {
  if (raw === null) throw new MovedSpacesUnavailable('the list was never written')
  let stored: unknown
  try {
    stored = JSON.parse(raw)
  } catch {
    throw new MovedSpacesUnavailable('the list is not valid JSON')
  }
  if (!Array.isArray(stored)) throw new MovedSpacesUnavailable('the list is not a JSON array')
  // Slugs are lowercase everywhere else, so an entry typed with a capital still reserves its name.
  return new Set(stored.filter((s): s is string => typeof s === 'string').map((s) => s.trim().toLowerCase()).filter((s) => s !== ''))
}

/** Where a request for `url` should go when its first path segment is a moved space: the same
 *  path and query on `origin`. Null for every other path. */
export function movedSpaceTarget(origin: string, slugs: ReadonlySet<string>, url: URL): string | null {
  const space = url.pathname.split('/')[1]
  return space && slugs.has(space) ? `${origin}${url.pathname}${url.search}` : null
}
