import type { Visibility } from '../db/schema'
import type { Bindings } from '../types'
import { isOpenSignup } from './oauth'
import { canPublishPublicly } from './public-sites'

// Single source of truth for the visibility tiers accepted on the wire. Shared by the create,
// upload, update, and admin-filter paths so the accepted set never drifts between them.
export const VISIBILITIES: readonly Visibility[] = ['private', 'members', 'team', 'public']

const SET: ReadonlySet<string> = new Set(VISIBILITIES)

// Legacy tiers are mapped onto their replacements before validating — never reject a legacy value,
// just normalize it. `group` → `members` (renamed; the word collided with space *type* and the
// share-modal's group picker). `public` → `team`: the public tier was removed (no anonymous access),
// so old CLI builds / saved scripts that still send `public` fall back to the broadest live tier.
// A deploy that sets PUBLIC_SITES_DOMAIN has a real `public` tier again; the two helpers below
// (`writableVisibility`, `filterVisibility`) are where it is let through, never here.
export function normalizeVisibility(v: unknown): unknown {
  if (v === 'group') return 'members'
  if (v === 'public') return 'team'
  return v
}

export function isVisibility(v: unknown): v is Visibility {
  return typeof v === 'string' && SET.has(v)
}

type SignupEnv = Pick<Bindings, 'ALLOWED_HD'>
type WriteEnv = SignupEnv & Pick<Bindings, 'PUBLIC_SITES_DOMAIN'>

// An open-signup deploy has no company: `team` ("everyone signed in") would mean every stranger
// with an account, so it is never STORED there. The read paths (checkAccess, search, feeds,
// mentions) stay tier-driven and simply never meet a `team` row on such a deploy.

/** `normalizeVisibility` for a value about to be written by `writer`. `public` is stored only for
 *  an account the deploy lets publish publicly (lib/public-sites.ts); for anyone else, and on a
 *  deploy without the tier, it is the legacy value and maps to `team`. On an open-signup deploy
 *  the broadest signed-in tier is the site's own space, so `team` narrows to `members`. */
export function writableVisibility(
  env: WriteEnv,
  v: unknown,
  writer?: { email: string; mailboxProven?: true } | null,
): unknown {
  if (v === 'public' && canPublishPublicly(env, writer)) return 'public'
  const vis = normalizeVisibility(v)
  return vis === 'team' && isOpenSignup(env) ? 'members' : vis
}

/** `normalizeVisibility` for a value used to FILTER a listing. `public` selects rows stored as
 *  public, on any deploy: an operator who turned the tier off must still be able to find the pages
 *  published while it was on. */
export function filterVisibility(v: unknown): unknown {
  return v === 'public' ? 'public' : normalizeVisibility(v)
}

/** The tier a new site gets when the caller names none: `team` inside one company, `private`
 *  when anyone can sign up. */
export function defaultVisibility(env: SignupEnv): Visibility {
  return isOpenSignup(env) ? 'private' : 'team'
}
