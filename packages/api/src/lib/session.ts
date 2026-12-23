import { envText } from './env'
import type { Context } from 'hono'
import { deleteCookie, getSignedCookie, setSignedCookie } from 'hono/cookie'
import { eq } from 'drizzle-orm'
import { getUserById } from '../db/repo'
import { users } from '../db/schema'
import type { AppEnv, Credential, SessionUser } from '../types'
import { API_KEY_PREFIX, apiKeyDb, resolveApiKey, touchApiKeyLastUsed } from './api-key'
import { fireAndForget } from './events'
import { oidcGroups, oidcSubjectKey } from './oidc'
import { syncOidcAccess } from './oidc-access'
import { isClassicCliOpen, isOidcBearerEnabled, looksLikeJwt, verifyOidcBearer } from './oidc-bearer'

const SESSION_COOKIE = '__Host-glance_session'
const SESSION_TTL = 60 * 60 * 24 // 24h
export const CLI_TTL = 60 * 60 * 24 * 30 // 30d

// `__Host-` prefix: the browser refuses the cookie unless it is Secure, Path=/, and carries NO
// Domain — which also blocks a sibling subdomain (the content worker, same registrable domain as
// the app) from planting a same-named cookie, i.e. session fixation via cookie tossing. `secure`
// is therefore unconditional; localhost counts as a secure context so http://localhost dev still
// accepts it. SameSite=Lax (not Strict): the post-OAuth redirect and shared inbound links are
// top-level GET navigations; Strict would drop the cookie and force a re-login.
function cookieOpts() {
  return { httpOnly: true, secure: true, sameSite: 'Lax' as const, path: '/' }
}

export async function createSession(c: Context<AppEnv>, user: SessionUser): Promise<void> {
  const token = crypto.randomUUID()
  await c.env.GLANCE_SESSIONS.put(`session:${token}`, JSON.stringify(user), { expirationTtl: SESSION_TTL })
  await setSignedCookie(c, SESSION_COOKIE, token, c.env.SESSION_SECRET, { ...cookieOpts(), maxAge: SESSION_TTL })
}

export async function readSession(c: Context<AppEnv>): Promise<SessionUser | null> {
  const token = await getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE)
  if (typeof token !== 'string') return null // false = tampered, undefined = missing
  const raw = await c.env.GLANCE_SESSIONS.get(`session:${token}`)
  if (!raw) return null
  try {
    return JSON.parse(raw) as SessionUser
  } catch {
    return null
  }
}

export async function destroySession(c: Context<AppEnv>): Promise<void> {
  const token = await getSignedCookie(c, c.env.SESSION_SECRET, SESSION_COOKIE)
  if (typeof token === 'string') await c.env.GLANCE_SESSIONS.delete(`session:${token}`)
  deleteCookie(c, SESSION_COOKIE, { path: '/', secure: true })
}

// --- CLI tokens (opaque, long-lived, stored in KV; sent as Bearer by the CLI) ---

export async function createCliToken(c: Context<AppEnv>, user: SessionUser, ttl = CLI_TTL): Promise<string> {
  const token = crypto.randomUUID()
  await c.env.GLANCE_SESSIONS.put(`cli:${token}`, JSON.stringify(user), { expirationTtl: ttl })
  // Per-user index entry (same TTL) so every token a user holds is enumerable — the revocation
  // surface `revokeUserCliTokens` lists this prefix. Keyed by token so it can be deleted directly.
  await c.env.GLANCE_SESSIONS.put(`cli_index:${user.id}:${token}`, '', { expirationTtl: ttl })
  return token
}

/** When a KV CLI token expires (unix seconds), or undefined when KV does not say. KV reports a
 *  key's expiry only when listing, so this is one list call for the exact key. */
export async function cliTokenExpiry(c: Context<AppEnv>, token: string): Promise<number | undefined> {
  const name = `cli:${token}`
  const { keys } = await c.env.GLANCE_SESSIONS.list({ prefix: name, limit: 1 })
  const key = keys.find((k) => k.name === name)
  return typeof key?.expiration === 'number' ? key.expiration : undefined
}

/** Delete a single CLI token and its per-user index entry. `glance logout` sends a Bearer
 *  token and no cookie, so the logout handler calls this to actually revoke the credential
 *  server-side (otherwise it stayed valid for its full 30-day TTL). */
export async function destroyCliToken(c: Context<AppEnv>, token: string): Promise<void> {
  const raw = await c.env.GLANCE_SESSIONS.get(`cli:${token}`)
  await c.env.GLANCE_SESSIONS.delete(`cli:${token}`)
  if (!raw) return
  try {
    const { id } = JSON.parse(raw) as SessionUser
    await c.env.GLANCE_SESSIONS.delete(`cli_index:${id}:${token}`)
  } catch {
    // Unparseable record: the token itself is gone; the orphaned index entry ages out on its TTL.
  }
}

/** Revoke EVERY CLI token a user holds — the offboarding kill-switch. Enumerates the per-user
 *  index (`cli_index:<userId>:*`) and deletes each `cli:<token>` plus its index entry. Provider-
 *  issued tokens cannot be deleted, so the moment is stamped and readCredential refuses older ones. */
export async function revokeUserCliTokens(c: Context<AppEnv>, userId: string): Promise<void> {
  await c
    .get('db')
    .update(users)
    .set({ cliRevokedAt: Math.floor(Date.now() / 1000) })
    .where(eq(users.id, userId))
  const prefix = `cli_index:${userId}:`
  let cursor: string | undefined
  do {
    const page = await c.env.GLANCE_SESSIONS.list({ prefix, cursor })
    for (const { name } of page.keys) {
      const token = name.slice(prefix.length)
      await c.env.GLANCE_SESSIONS.delete(`cli:${token}`)
      await c.env.GLANCE_SESSIONS.delete(name)
    }
    cursor = page.list_complete ? undefined : page.cursor
  } while (cursor)
}

export async function readCliToken(c: Context<AppEnv>, token: string): Promise<SessionUser | null> {
  const raw = await c.env.GLANCE_SESSIONS.get(`cli:${token}`)
  if (!raw) return null
  try {
    return JSON.parse(raw) as SessionUser
  } catch {
    return null
  }
}

/** The `Authorization: Bearer <token>` value, or null when the header is absent or carries
 *  another scheme. THE single place that header is parsed — the analytics middleware derives its
 *  CLI/key tagging from this too, rather than re-slicing the header itself. */
export function bearerToken(c: Context<AppEnv>): string | null {
  const header = c.req.header('Authorization')
  return header?.startsWith('Bearer ') ? header.slice(7) : null
}

// Resolve the request's credential — session cookie, then Authorization: Bearer, dispatched by
// prefix: a `glk_`-prefixed token is a D1 control-plane API key and is resolved ONLY against D1;
// anything else is a KV CLI token. On a failed `glk_` resolve this returns null immediately and
// must NOT fall through to the KV CLI lookup — an attacker presenting a bad API key must not get
// a second shot at the CLI token store (or vice versa).
export async function readCredential(c: Context<AppEnv>): Promise<Credential | null> {
  const sessionUser = await readSession(c)
  if (sessionUser) return { kind: 'session', user: sessionUser }

  const token = bearerToken(c)
  if (token === null) return null

  if (token.startsWith(API_KEY_PREFIX)) {
    const db = apiKeyDb(c)
    const resolved = await resolveApiKey(db, token)
    if (!resolved) return null
    const keyUser = await getUserById(db, resolved.userId)
    if (!keyUser) return null
    // Best-effort, throttled usage touch — off the response's critical path (fireAndForget) and
    // never allowed to fail the request (touchApiKeyLastUsed swallows its own errors).
    await fireAndForget(c, touchApiKeyLastUsed(db, resolved.id, resolved.lastUsedAt))
    return { kind: 'key', user: keyUser, keyId: resolved.id, grants: resolved.grants }
  }

  // A provider-issued JWT is verified against the provider's keys and never falls through to the
  // KV token store, for the same reason as a bad API key above. The user must already exist: a
  // first sign-in happens in the browser, the CLI only reuses that account. The token's groups get
  // the same sync as a browser sign-in, so a refreshed token cannot keep a role or space the
  // provider took away.
  if (isOidcBearerEnabled(c.env) && looksLikeJwt(token)) {
    const claims = await verifyOidcBearer(c.env, token)
    if (!claims) return null
    const db = c.get('db')
    const [row] = await db
      .select({ id: users.id, email: users.email, name: users.name, role: users.role, cliRevokedAt: users.cliRevokedAt })
      .from(users)
      .where(eq(users.oidcSub, oidcSubjectKey(c.env.OIDC_ISSUER as string, claims.sub)))
      .limit(1)
    if (!row) return null
    const { cliRevokedAt, ...user } = row
    if (cliRevokedAt !== null && claims.auth_time <= cliRevokedAt) return null
    // The provider vouched for this token just now, which is the proof mailboxMark asks for.
    const synced = await syncOidcAccess(db, c.env, user, oidcGroups(claims, c.env))
    return { kind: 'cli', user: envText(c.env.ALLOWED_HD) === '*' ? { ...synced, mailboxProven: true } : synced }
  }

  // With the provider's flow on, the CLI tokens Glance minted before skip the provider, so they
  // stop counting (unless OIDC_CLI_LEGACY keeps them for a switch-over).
  if (!isClassicCliOpen(c.env)) return null
  const cliUser = await readCliToken(c, token)
  return cliUser ? { kind: 'cli', user: cliUser } : null
}

// Resolve the request's user from the session cookie, falling back to a CLI/API-key Bearer
// token. Used by `requireAuth` and by route handlers that read the user inline (rather than via
// the middleware) so they can shape their own not-found / forbidden JSON — e.g. the viewer
// endpoint. A thin projection of `readCredential` — ONE resolution path, not two that can drift.
export async function readSessionOrBearer(c: Context<AppEnv>): Promise<SessionUser | null> {
  const cred = await readCredential(c)
  return cred?.user ?? null
}
