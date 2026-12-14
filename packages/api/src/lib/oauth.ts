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
  // Optional chaining: ALLOWED_HD is required config, but a deploy that never set it must read as
  // 'not open', never throw from a request path.
  return env.ALLOWED_HD?.trim() === OPEN_SIGNUP
}

/** Whether `email` (already lowercased) belongs to the domain this deploy admits. */
export function isAllowedEmailDomain(env: Pick<Bindings, 'ALLOWED_HD'>, email: string): boolean {
  if (isOpenSignup(env)) return email.includes('@')
  const domain = env.ALLOWED_HD?.trim().toLowerCase()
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
  if (!isOpenSignup(env) && claims.hd !== env.ALLOWED_HD) return null
  return email
}
