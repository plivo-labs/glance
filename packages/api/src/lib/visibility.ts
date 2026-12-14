import type { Visibility } from '../db/schema'
import type { Bindings } from '../types'
import { isOpenSignup } from './oauth'

// Single source of truth for the visibility tiers accepted on the wire. Shared by the create,
// upload, update, and admin-filter paths so the accepted set never drifts between them.
export const VISIBILITIES: readonly Visibility[] = ['private', 'members', 'team']

const SET: ReadonlySet<string> = new Set(VISIBILITIES)

// Legacy tiers are mapped onto their replacements before validating — never reject a legacy value,
// just normalize it. `group` → `members` (renamed; the word collided with space *type* and the
// share-modal's group picker). `public` → `team`: the public tier was removed (no anonymous access),
// so old CLI builds / saved scripts that still send `public` fall back to the broadest live tier.
export function normalizeVisibility(v: unknown): unknown {
  if (v === 'group') return 'members'
  if (v === 'public') return 'team'
  return v
}

export function isVisibility(v: unknown): v is Visibility {
  return typeof v === 'string' && SET.has(v)
}

type SignupEnv = Pick<Bindings, 'ALLOWED_HD'>

// An open-signup deploy has no company: `team` ("everyone signed in") would mean every stranger
// with an account, so it is never STORED there. The read paths (checkAccess, search, feeds,
// mentions) stay tier-driven and simply never meet a `team` row on such a deploy.

/** `normalizeVisibility` for a value about to be written: on an open-signup deploy the broadest
 *  tier is the site's own space, so `team` (and legacy `public`) narrow to `members`. */
export function writableVisibility(env: SignupEnv, v: unknown): unknown {
  const vis = normalizeVisibility(v)
  return vis === 'team' && isOpenSignup(env) ? 'members' : vis
}

/** The tier a new site gets when the caller names none: `team` inside one company, `private`
 *  when anyone can sign up. */
export function defaultVisibility(env: SignupEnv): Visibility {
  return isOpenSignup(env) ? 'private' : 'team'
}
