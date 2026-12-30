// CLI handoff between two Glance instances that trust each other.
//
// When a company moves its people from one instance (the "source") to another (the "target"), a
// CLI that still points at the source should follow on its own, without its user signing in again.
// The source hands such a CLI a short-lived pass that names the account; the target checks the pass
// and mints its own CLI token for the same account. Both instances share CLI_HANDOFF_SECRET.
//
// Who gets a pass (source side, all must hold):
// - CLI_HANDOFF_TO, CLI_HANDOFF_DOMAIN and CLI_HANDOFF_SECRET are set;
// - the caller signed in with `glance login` (a CLI token). An API key never gets one: using a key
//   on the source is how someone publishes there on purpose;
// - the account's email is in CLI_HANDOFF_DOMAIN, and on an open-signup source the sign-in proved
//   the mailbox (a single-domain source already required the domain to get in).
//
// What the target accepts: a pass signed with the shared secret, addressed to its own APP_URL,
// unexpired and not used before (a row in cli_handoffs), for a non-admin account that already
// exists there and whose CLI access was never revoked. A pass never creates an account, and the
// token it buys lives no longer than the one it replaces.

import { envText } from './env'
import { b64urlDecode, b64urlEncode, hmacSign, hmacVerify } from './hmac'

/** The CLI trades a pass within a second or two of getting it, so a minute is plenty. */
export const HANDOFF_TTL_SECONDS = 60

export type HandoffClaims = {
  v: 1
  /** Account email, lowercase. */
  email: string
  /** Origin of the instance that issued the pass. */
  iss: string
  /** Origin of the instance the pass is for. */
  aud: string
  /** Expiry, unix seconds. */
  exp: number
  /** Single-use id. */
  jti: string
  /** When the CLI token that asked for the pass expires (unix seconds), if the source knows. The
   *  target gives its token no longer than that, so a move never extends a login. */
  tokenExp?: number
}

type HandoffEnv = {
  APP_URL: string
  ALLOWED_HD?: string
  CLI_HANDOFF_TO?: string
  CLI_HANDOFF_DOMAIN?: string
  CLI_HANDOFF_SECRET?: string
}

/** Minimum secret length, so a placeholder like "x" can't switch the feature on. */
const MIN_SECRET = 32

function readSecret(env: HandoffEnv): string | null {
  const s = envText(env.CLI_HANDOFF_SECRET)
  return s.length >= MIN_SECRET ? s : null
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url)
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && isLocalHost(u.hostname))) return null
    return u.origin
  } catch {
    return null
  }
}

const isLocalHost = (h: string) => h === 'localhost' || h === '127.0.0.1'

/** Source side: where to send CLIs, or null when this instance hands nothing off. */
export function handoffTarget(env: HandoffEnv): { to: string; domain: string; secret: string } | null {
  const secret = readSecret(env)
  const to = originOf(envText(env.CLI_HANDOFF_TO))
  const domain = envText(env.CLI_HANDOFF_DOMAIN).toLowerCase()
  if (!secret || !to || !domain || domain === '*') return null
  const self = originOf(env.APP_URL)
  if (to === self) return null // never hand off to ourselves
  return { to, domain, secret }
}

/** Target side: the shared secret, or null when this instance accepts no passes. */
export function handoffSecret(env: HandoffEnv): string | null {
  return readSecret(env)
}

/** Source side: does this caller get a pass? On an open-signup source the account must carry the
 *  mailbox proof; a single-domain source sets no such mark, because its sign-in already required
 *  the domain (the same rule as canPublishPublicly in lib/public-sites.ts). */
export function handoffEligible(
  credentialKind: 'session' | 'cli' | 'key',
  user: { email: string; mailboxProven?: true },
  domain: string,
  openSignup: boolean,
): boolean {
  if (credentialKind !== 'cli') return false
  if (openSignup && user.mailboxProven !== true) return false
  const email = user.email.toLowerCase()
  return email.slice(email.lastIndexOf('@') + 1) === domain
}

const enc = new TextEncoder()

/** `<payload>.<signature>`, both base64url (lib/hmac.ts, the one copy of this crypto). */
export async function signHandoff(secret: string, claims: HandoffClaims): Promise<string> {
  const payload = b64urlEncode(enc.encode(JSON.stringify(claims)).buffer as ArrayBuffer)
  return `${payload}.${await hmacSign(secret, payload)}`
}

/** The claims of a genuine, unexpired pass addressed to `audience`, or null. Does not check reuse. */
export async function verifyHandoff(
  secret: string,
  token: string,
  audience: string,
  nowSeconds: number,
): Promise<HandoffClaims | null> {
  if (typeof token !== 'string' || token.length > 4096) return null
  const parts = token.split('.')
  if (parts.length !== 2) return null
  const [payload, sigText] = parts
  if (!payload || !sigText || !(await hmacVerify(secret, payload, sigText))) return null
  let claims: HandoffClaims
  try {
    claims = JSON.parse(new TextDecoder().decode(b64urlDecode(payload))) as HandoffClaims
  } catch {
    return null
  }
  if (claims?.v !== 1) return null
  if (typeof claims.email !== 'string' || !claims.email.includes('@')) return null
  if (typeof claims.jti !== 'string' || claims.jti.length < 16) return null
  if (typeof claims.exp !== 'number' || claims.exp <= nowSeconds) return null
  if (claims.exp > nowSeconds + HANDOFF_TTL_SECONDS + 60) return null // no long-lived passes
  if (originOf(audience) === null || claims.aud !== originOf(audience)) return null
  if (claims.tokenExp !== undefined && (typeof claims.tokenExp !== 'number' || !Number.isFinite(claims.tokenExp))) {
    return null
  }
  return claims
}

/** Source side: a fresh pass for `email`. */
export function handoffClaims(
  env: HandoffEnv,
  to: string,
  email: string,
  nowSeconds: number,
  tokenExp?: number,
): HandoffClaims {
  return {
    v: 1,
    email: email.toLowerCase(),
    iss: originOf(env.APP_URL) ?? env.APP_URL,
    aud: to,
    exp: nowSeconds + HANDOFF_TTL_SECONDS,
    jti: crypto.randomUUID(),
    ...(tokenExp !== undefined ? { tokenExp } : {}),
  }
}

/** Target side: how long the new token may live, in seconds. No longer than the token it replaces
 *  (never under a minute, KV's floor), and the usual life when the source could not say. */
export function handoffTokenTtl(claims: HandoffClaims, nowSeconds: number, usualTtl: number): number {
  if (claims.tokenExp === undefined) return usualTtl
  return Math.max(60, Math.min(usualTtl, Math.floor(claims.tokenExp - nowSeconds)))
}

/** Response header that tells a CLI its account moved (set by requireAuth, read by the CLI). */
export const MOVED_HEADER = 'X-Glance-Moved-To'

/** Source side: the target for this caller, or null. One rule for the header and for the pass.
 *  A provider (OIDC) token also reads as 'cli' and is a compact JWS (three parts); only a token
 *  `glance login` minted here counts. */
export function movedTargetFor(
  env: HandoffEnv,
  credentialKind: 'session' | 'cli' | 'key',
  user: { email: string; mailboxProven?: true },
  bearer: string | null,
): { to: string; domain: string; secret: string } | null {
  const target = handoffTarget(env)
  const openSignup = envText(env.ALLOWED_HD) === '*'
  if (!target || !handoffEligible(credentialKind, user, target.domain, openSignup)) return null
  if (bearer === null || bearer.split('.').length === 3) return null
  return target
}
