import { envText } from './env'
import { Google } from 'arctic'
import type { Bindings } from '../types'

export const OAUTH_SCOPES = ['openid', 'profile', 'email']

/** Google OAuth is usable only when both credentials are configured. When false the
 *  deploy runs bootstrap-only and the Google routes are inert. */
export function isGoogleEnabled(env: Bindings): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
}

/** Single source of truth for the Google client. redirectURI must exactly match an
 *  Authorized redirect URI in the Google Cloud console. Call only when
 *  `isGoogleEnabled` — guards above must keep undefined creds from reaching `new Google`. */
export function createGoogle(env: Bindings): Google {
  if (!isGoogleEnabled(env)) throw new Error('Google OAuth is not configured')
  return new Google(env.GOOGLE_CLIENT_ID as string, env.GOOGLE_CLIENT_SECRET as string, `${env.APP_URL}/api/auth/callback`)
}

/** ALLOWED_HD value that opens sign-in to any account with a verified email, instead of one domain. */
export const OPEN_SIGNUP = '*'

/** True when this deploy accepts sign-ins from any email domain (ALLOWED_HD is "*"). */
export function isOpenSignup(env: Pick<Bindings, 'ALLOWED_HD'>): boolean {
  // ALLOWED_HD is required config, but a deploy that never set it (or set it to a non-string) must
  // read as 'not open', never throw from a request path.
  return envText(env.ALLOWED_HD) === OPEN_SIGNUP
}

/** Whether `email` (already lowercased) belongs to the domain this deploy admits. */
export function isAllowedEmailDomain(env: Pick<Bindings, 'ALLOWED_HD'>, email: string): boolean {
  if (isOpenSignup(env)) return email.includes('@')
  const domain = envText(env.ALLOWED_HD).toLowerCase()
  return Boolean(domain) && email.endsWith(`@${domain}`)
}

/** The lowercased email a Google id_token may sign in with, or null when it is refused. Trusts
 *  only SIGNED claims. A single-domain deploy requires the Workspace `hd` claim to match as well
 *  as the address; an open-signup deploy takes any verified email (consumer accounts carry no
 *  `hd`, so it cannot be required there). */
export function acceptedGoogleEmail(
  env: Pick<Bindings, 'ALLOWED_HD'>,
  claims: { email?: string; email_verified?: boolean; hd?: string },
): string | null {
  const email = claims.email?.toLowerCase() ?? ''
  if (!claims.email_verified || !isAllowedEmailDomain(env, email)) return null
  // Compared the way the address is (trimmed, case-insensitive), so a stray space or capital in the
  // setting cannot pass the email check and then refuse every sign-in here.
  if (!isOpenSignup(env) && claims.hd?.toLowerCase() !== envText(env.ALLOWED_HD).toLowerCase()) return null
  return email
}

/** Whether a Google sign-in shows that whoever holds the account controls the mailbox TODAY, which
 *  is what the privileged matches by email (the superadmin address, adopting an existing account)
 *  rely on. A single-domain deploy has already required the Workspace `hd`. With open sign-up it is
 *  not required to sign in, so those matches ask for it here: a Workspace account of the address's
 *  own domain, or a gmail.com address (Google is the mailbox). A consumer account that merely
 *  verified someone's company address once does not qualify. */
export function googleProvesMailbox(
  env: Pick<Bindings, 'ALLOWED_HD'>,
  claims: { hd?: string },
  email: string,
): boolean {
  if (!isOpenSignup(env)) return true
  const domain = email.slice(email.lastIndexOf('@') + 1)
  return domain === 'gmail.com' || domain === 'googlemail.com' || claims.hd?.toLowerCase() === domain
}
