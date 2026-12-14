import { envText } from './env'
import type { Bindings } from '../types'

// Public sites: pages anyone can open with the link, without signing in.
//
// Off by default. A deploy turns the tier on by saying whose accounts may publish this way:
//   PUBLIC_SITES_DOMAIN = "example.com"   accounts in that email domain
//   PUBLIC_SITES_DOMAIN = "*"             every account
// Only those accounts can store `public` on a site; anyone else's request for it is narrowed
// like the legacy value it used to be (see lib/visibility.ts). A signed-out visitor gets the page
// and nothing else: no comments, no data plane, no file manifest.
//
// Unset, nothing changes: `public` is never stored, and no request is answered without a sign-in.

type PublicEnv = Pick<Bindings, 'PUBLIC_SITES_DOMAIN'>
type PublishEnv = PublicEnv & Partial<Pick<Bindings, 'ALLOWED_HD'>>

/** The id a content token is bound to when it was minted for a signed-out visitor. Not a user id
 *  (those are UUIDs), so it can never resolve to an account anywhere a token's holder is looked up. */
export const ANONYMOUS_VIEWER = 'anonymous:public'

const DOMAIN = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/

/** PUBLIC_SITES_DOMAIN value that lets every account publish, like ALLOWED_HD's "*". */
export const ANY_ACCOUNT = '*'

/** The domain whose accounts may publish public sites, `*` for every account, or null when the
 *  tier is off. Any other value that is not a plain domain name reads as off rather than as a
 *  pattern that might match too much. */
export function publicSitesDomain(env: PublicEnv): string | null {
  const raw = envText(env.PUBLIC_SITES_DOMAIN).toLowerCase().replace(/^@/, '')
  return raw && (raw === ANY_ACCOUNT || DOMAIN.test(raw)) ? raw : null
}

export function publicSitesEnabled(env: PublicEnv): boolean {
  return publicSitesDomain(env) !== null
}

/** Whether this account may make a site public. Where one domain is named the address's domain is
 *  the test. On a single-domain deploy sign-in already required the Workspace `hd`, so the address
 *  is enough. On an open-signup deploy it is not: a verified address there can be a consumer
 *  account that once verified a company mailbox, so the session must also carry the mark that
 *  sign-in proved the mailbox (`SessionUser.mailboxProven`). A credential without it (an API key,
 *  an older session) cannot publish to a named domain there until the next sign-in. */
export function canPublishPublicly(
  env: PublishEnv,
  user: { email: string; mailboxProven?: true } | null | undefined,
): boolean {
  const domain = publicSitesDomain(env)
  if (domain === null || !user) return false
  if (domain === ANY_ACCOUNT) return true
  if (!user.email.toLowerCase().endsWith(`@${domain}`)) return false
  return envText(env.ALLOWED_HD) !== '*' || user.mailboxProven === true
}
