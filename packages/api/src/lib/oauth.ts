import type { Bindings } from '../types'
import { envText } from './env'
import { b64urlDecode, b64urlEncode } from './hmac'

export const OAUTH_SCOPES = ['openid', 'profile', 'email']

const GOOGLE_ENDPOINTS: OAuthEndpoints = {
  authorization_endpoint: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_endpoint: 'https://oauth2.googleapis.com/token',
}

/** Google OAuth is usable only when both credentials are configured. When false the
 *  deploy runs bootstrap-only and the Google routes are inert. */
export function isGoogleEnabled(env: Bindings): boolean {
  return Boolean(env.GOOGLE_CLIENT_ID && env.GOOGLE_CLIENT_SECRET)
}

/** Single source of truth for the Google client. redirectURI must exactly match an
 *  Authorized redirect URI in the Google Cloud console. Call only when
 *  `isGoogleEnabled` — guards above must keep undefined creds from reaching the client. */
export function createGoogle(env: Bindings): OAuth2Client {
  if (!isGoogleEnabled(env)) throw new Error('Google OAuth is not configured')
  return new OAuth2Client(
    env.GOOGLE_CLIENT_ID as string,
    env.GOOGLE_CLIENT_SECRET as string,
    `${env.APP_URL}/api/auth/callback`,
    GOOGLE_ENDPOINTS,
  )
}

export interface OAuthEndpoints {
  authorization_endpoint: string
  token_endpoint: string
}

export class OAuth2Client {
  constructor(
    private readonly clientId: string,
    private readonly clientSecret: string,
    private readonly redirectURI: string,
    private readonly endpoints: OAuthEndpoints,
  ) {}

  async createAuthorizationURL(state: string, codeVerifier: string, scopes: string[]): Promise<URL> {
    const challenge = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(codeVerifier))
    const url = new URL(this.endpoints.authorization_endpoint)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('client_id', this.clientId)
    url.searchParams.set('redirect_uri', this.redirectURI)
    url.searchParams.set('state', state)
    url.searchParams.set('code_challenge_method', 'S256')
    url.searchParams.set('code_challenge', b64urlEncode(challenge))
    if (scopes.length > 0) url.searchParams.set('scope', scopes.join(' '))
    return url
  }

  async validateAuthorizationCode(
    code: string,
    codeVerifier: string,
  ): Promise<{ accessToken: string; idToken: string }> {
    const credentials = String.fromCharCode(...new TextEncoder().encode(`${this.clientId}:${this.clientSecret}`))
    const res = await fetch(this.endpoints.token_endpoint, {
      method: 'POST',
      headers: { Accept: 'application/json', Authorization: `Basic ${btoa(credentials)}` },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code,
        redirect_uri: this.redirectURI,
        code_verifier: codeVerifier,
      }),
    })
    const data = (await res.json().catch(() => null)) as Record<string, unknown> | null
    if (!res.ok) throw new Error(`token request refused: ${res.status} ${data?.error ?? ''}`.trim())
    if (typeof data?.access_token !== 'string' || typeof data.id_token !== 'string') {
      throw new Error('token response has no access_token or id_token')
    }
    return { accessToken: data.access_token, idToken: data.id_token }
  }
}

export function randomToken(): string {
  return b64urlEncode(crypto.getRandomValues(new Uint8Array(32)).buffer as ArrayBuffer)
}

/** The payload of an id_token, without a signature check: callers only decode a token that came
 *  straight from the token endpoint over TLS. */
export function decodeIdToken(idToken: string): Record<string, unknown> {
  const parts = idToken.split('.')
  if (parts.length !== 3) throw new Error('id_token is not a JWT')
  const claims: unknown = JSON.parse(new TextDecoder().decode(b64urlDecode(parts[1])))
  if (typeof claims !== 'object' || claims === null) throw new Error('id_token payload is not an object')
  return claims as Record<string, unknown>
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
