import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { cliHandoffs, users } from '../db/schema'
import { generateApiKey, hashApiKey } from '../lib/api-key'
import { MOVED_HEADER, signHandoff, verifyHandoff } from '../lib/cli-handoff'
import { makeDb, makeKv, seedApiKey, seedUser } from '../test/harness'
import type { AppEnv, SessionUser } from '../types'
import { auth } from './auth'
import { sites } from './sites'

// Two instances in one test: SOURCE (people moved away from it) and TARGET (they moved to it).
const SHARED_SECRET = 'k'.repeat(40)
const SOURCE_URL = 'https://public.example.com'
const TARGET_URL = 'https://team.example.com'

function instance(env: Record<string, unknown>) {
  const db = makeDb()
  const kv = makeKv()
  const bindings = {
    SESSION_SECRET: 's',
    SUPERADMIN_EMAIL: 'owner@example.com',
    GLANCE_SESSIONS: kv,
    ...env,
  } as unknown as AppEnv['Bindings']
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('db', db)
    await next()
  })
  app.route('/api/auth', auth)
  app.route('/api/sites', sites)
  const req = (path: string, init: RequestInit = {}) => app.request(path, init, bindings)
  /** A `glance login` token for this user, stored the way /cli/approve stores it. */
  const cliToken = async (user: SessionUser) => {
    const token = crypto.randomUUID()
    await kv.put(`cli:${token}`, JSON.stringify(user))
    return token
  }
  return { db, kv, req, cliToken }
}

const source = (extra: Record<string, unknown> = {}) =>
  instance({
    APP_URL: SOURCE_URL,
    ALLOWED_HD: '*',
    CLI_HANDOFF_TO: TARGET_URL,
    CLI_HANDOFF_DOMAIN: 'example.com',
    CLI_HANDOFF_SECRET: SHARED_SECRET,
    ...extra,
  })
const target = (extra: Record<string, unknown> = {}) =>
  instance({ APP_URL: TARGET_URL, ALLOWED_HD: 'example.com', CLI_HANDOFF_SECRET: SHARED_SECRET, ...extra })

const bearer = (token: string) => ({ headers: { Authorization: `Bearer ${token}` } })
const post = (handoff: unknown) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ handoff }),
})

async function passFor(email: string) {
  const s = source()
  const id = await seedUser(s.db, { email })
  const token = await s.cliToken({ id, email, name: null, role: 'member', mailboxProven: true })
  const res = await s.req('/api/auth/cli/handoff', bearer(token))
  return (await res.json()) as { movedTo: string; handoff: string }
}

describe('GET /cli/handoff (source)', () => {
  test('a glance-login CLI in the moved domain gets a pass for the target', async () => {
    const s = source()
    const id = await seedUser(s.db, { email: 'ada@example.com' })
    const token = await s.cliToken({ id, email: 'ada@example.com', name: 'Ada', role: 'member', mailboxProven: true })
    const res = await s.req('/api/auth/cli/handoff', bearer(token))
    expect(res.status).toBe(200)
    expect(res.headers.get('cache-control')).toBe('no-store')
    const body = (await res.json()) as { movedTo: string; handoff: string }
    expect(body.movedTo).toBe(TARGET_URL)
    const claims = await verifyHandoff(SHARED_SECRET, body.handoff, TARGET_URL, Math.floor(Date.now() / 1000))
    expect(claims?.email).toBe('ada@example.com')
    expect(claims?.iss).toBe(SOURCE_URL)
  })

  test('an API key never gets a pass (that is how people publish here on purpose)', async () => {
    const s = source()
    const id = await seedUser(s.db, { email: 'vi@example.com' })
    const key = generateApiKey()
    await seedApiKey(s.db, { userId: id, hash: await hashApiKey(key) })
    const res = await s.req('/api/auth/cli/handoff', bearer(key))
    expect(res.status).toBe(204)
  })

  test('nothing for another domain, an unproven mailbox, or when not configured', async () => {
    const s = source()
    const other = await seedUser(s.db, { email: 'sam@other.com' })
    const t1 = await s.cliToken({ id: other, email: 'sam@other.com', name: null, role: 'member', mailboxProven: true })
    expect((await s.req('/api/auth/cli/handoff', bearer(t1))).status).toBe(204)

    const unproven = await seedUser(s.db, { email: 'bo@example.com' })
    const t2 = await s.cliToken({ id: unproven, email: 'bo@example.com', name: null, role: 'member' })
    expect((await s.req('/api/auth/cli/handoff', bearer(t2))).status).toBe(204)

    // A single-domain source sets no mailbox mark; the same unmarked account gets a pass there.
    const single = source({ ALLOWED_HD: 'example.com' })
    const sid = await seedUser(single.db, { email: 'bo@example.com' })
    const t4 = await single.cliToken({ id: sid, email: 'bo@example.com', name: null, role: 'member' })
    expect((await single.req('/api/auth/cli/handoff', bearer(t4))).status).toBe(200)

    const off = source({ CLI_HANDOFF_TO: undefined })
    const id = await seedUser(off.db, { email: 'ada@example.com' })
    const t3 = await off.cliToken({ id, email: 'ada@example.com', name: null, role: 'member', mailboxProven: true })
    expect((await off.req('/api/auth/cli/handoff', bearer(t3))).status).toBe(204)
  })

  test('needs a credential', async () => {
    expect((await source().req('/api/auth/cli/handoff')).status).toBe(401)
  })
})

// The CLI never asks on its own: requireAuth tells it, on a response it already gets.
describe('the moved header (source)', () => {
  const me = '/api/auth/me'

  test('set for a glance-login CLI in the moved domain, on any authed response', async () => {
    const s = source()
    const id = await seedUser(s.db, { email: 'ada@example.com' })
    const token = await s.cliToken({ id, email: 'ada@example.com', name: 'Ada', role: 'member', mailboxProven: true })
    const res = await s.req(me, bearer(token))
    expect(res.status).toBe(200)
    expect(res.headers.get(MOVED_HEADER)).toBe(TARGET_URL)
  })

  test('never for an API key, another domain, an unproven mailbox, or no credential', async () => {
    const s = source()
    const id = await seedUser(s.db, { email: 'vi@example.com' })
    const key = generateApiKey()
    await seedApiKey(s.db, { userId: id, hash: await hashApiKey(key) })
    expect((await s.req(me, bearer(key))).headers.get(MOVED_HEADER)).toBeNull()

    const other = await seedUser(s.db, { email: 'sam@other.com' })
    const t1 = await s.cliToken({ id: other, email: 'sam@other.com', name: null, role: 'member', mailboxProven: true })
    expect((await s.req(me, bearer(t1))).headers.get(MOVED_HEADER)).toBeNull()

    const unproven = await seedUser(s.db, { email: 'bo@example.com' })
    const t2 = await s.cliToken({ id: unproven, email: 'bo@example.com', name: null, role: 'member' })
    expect((await s.req(me, bearer(t2))).headers.get(MOVED_HEADER)).toBeNull()

    expect((await s.req(me)).headers.get(MOVED_HEADER)).toBeNull()
  })

  test('also on the viewer route, the only call `glance read` makes (it skips requireAuth)', async () => {
    const s = source()
    const id = await seedUser(s.db, { email: 'ada@example.com' })
    const token = await s.cliToken({ id, email: 'ada@example.com', name: null, role: 'member', mailboxProven: true })
    const res = await s.req('/api/sites/nobody/nothing', bearer(token))
    expect(res.headers.get(MOVED_HEADER)).toBe(TARGET_URL)
    // Signed out, or with an API key: nothing.
    expect((await s.req('/api/sites/nobody/nothing')).headers.get(MOVED_HEADER)).toBeNull()
    const key = generateApiKey()
    await seedApiKey(s.db, { userId: id, hash: await hashApiKey(key) })
    expect((await s.req('/api/sites/nobody/nothing', bearer(key))).headers.get(MOVED_HEADER)).toBeNull()
  })

  test('never on an instance that does not hand off (the target, or nothing set)', async () => {
    for (const inst of [target(), source({ CLI_HANDOFF_TO: undefined }), source({ CLI_HANDOFF_SECRET: undefined })]) {
      const id = await seedUser(inst.db, { email: 'ada@example.com' })
      const token = await inst.cliToken({
        id,
        email: 'ada@example.com',
        name: null,
        role: 'member',
        mailboxProven: true,
      })
      const res = await inst.req(me, bearer(token))
      expect(res.status).toBe(200)
      expect(res.headers.get(MOVED_HEADER)).toBeNull()
    }
  })
})

describe('POST /cli/handoff (target)', () => {
  test('a pass from the source becomes a working CLI token for the same account', async () => {
    const t = target()
    await seedUser(t.db, { id: 'team-ada', email: 'ada@example.com', name: 'Ada' })
    const { handoff } = await passFor('ada@example.com')
    const res = await t.req('/api/auth/cli/handoff', post(handoff))
    expect(res.status).toBe(200)
    const body = (await res.json()) as { accessToken: string; apiUrl: string }
    expect(body.apiUrl).toBe(TARGET_URL)
    const me = await t.req('/api/auth/me', bearer(body.accessToken))
    expect(me.status).toBe(200)
    expect(await me.json()).toMatchObject({ id: 'team-ada', email: 'ada@example.com' })
  })

  test('the new token lives no longer than the one it replaces', async () => {
    // Source: the CLI token has 3 days left (KV reports a key's expiry when listing).
    const s = source()
    const id = await seedUser(s.db, { email: 'ada@example.com' })
    const token = await s.cliToken({ id, email: 'ada@example.com', name: null, role: 'member', mailboxProven: true })
    const now = Math.floor(Date.now() / 1000)
    const list = s.kv.list
    s.kv.list = ((o?: { prefix?: string }) =>
      o?.prefix === `cli:${token}`
        ? Promise.resolve({ keys: [{ name: `cli:${token}`, expiration: now + 3 * 86_400 }], list_complete: true })
        : list(o)) as typeof s.kv.list
    const { handoff } = (await (await s.req('/api/auth/cli/handoff', bearer(token))).json()) as { handoff: string }

    const t = target()
    await seedUser(t.db, { email: 'ada@example.com' })
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(200)
    const [key] = [...t.kv.store.keys()].filter((k) => k.startsWith('cli:'))
    const ttl = t.kv.ttls.get(key) ?? 0
    expect(ttl).toBeGreaterThan(3 * 86_400 - 120)
    expect(ttl).toBeLessThanOrEqual(3 * 86_400)

    // When the source cannot say, the usual 30 days.
    const { handoff: plain } = await passFor('bea@example.com')
    await seedUser(t.db, { email: 'bea@example.com' })
    expect((await t.req('/api/auth/cli/handoff', post(plain))).status).toBe(200)
    const other = [...t.kv.store.keys()].filter((k) => k.startsWith('cli:') && k !== key)[0]
    expect(t.kv.ttls.get(other)).toBe(30 * 86_400)
  })

  test('a pass works once', async () => {
    const t = target()
    await seedUser(t.db, { email: 'ada@example.com' })
    const { handoff } = await passFor('ada@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(200)
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(401)
  })

  test('refuses a pass signed with another secret or meant for another instance', async () => {
    const t = target()
    await seedUser(t.db, { email: 'ada@example.com' })
    const now = Math.floor(Date.now() / 1000)
    const claims = {
      v: 1 as const,
      email: 'ada@example.com',
      iss: SOURCE_URL,
      aud: TARGET_URL,
      exp: now + 60,
      jti: crypto.randomUUID(),
    }
    const wrongSecret = await signHandoff('z'.repeat(40), claims)
    expect((await t.req('/api/auth/cli/handoff', post(wrongSecret))).status).toBe(401)
    const elsewhere = await signHandoff(SHARED_SECRET, { ...claims, aud: 'https://elsewhere.example.com' })
    expect((await t.req('/api/auth/cli/handoff', post(elsewhere))).status).toBe(401)
    expect((await t.req('/api/auth/cli/handoff', post(42))).status).toBe(401)
    expect((await t.req('/api/auth/cli/handoff', post(undefined))).status).toBe(401)
  })

  test('never creates an account, and refuses one whose CLI access was revoked', async () => {
    const t = target()
    const { handoff: nobody } = await passFor('new@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(nobody))).status).toBe(403)
    expect(await t.db.select().from(users).where(eq(users.email, 'new@example.com'))).toEqual([])

    const id = await seedUser(t.db, { email: 'left@example.com' })
    await t.db.update(users).set({ cliRevokedAt: 1 }).where(eq(users.id, id))
    const { handoff } = await passFor('left@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(403)
  })

  test('never an admin account: by role, or by SUPERADMIN_EMAIL', async () => {
    const t = target()
    await seedUser(t.db, { email: 'root@example.com', role: 'superadmin' })
    const { handoff: byRole } = await passFor('root@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(byRole))).status).toBe(403)

    // The configured superadmin address, even while its row still says member.
    await seedUser(t.db, { email: 'owner@example.com' })
    const { handoff: byEmail } = await passFor('owner@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(byEmail))).status).toBe(403)
    expect([...t.kv.store.keys()].filter((k) => k.startsWith('cli:'))).toEqual([])
  })

  test('SSO-only rule: with provider group sync on, a provider-owned account is refused', async () => {
    for (const sync of [{ OIDC_ADMIN_GROUP: 'glance-admins' }, { OIDC_GROUP_PREFIX: 'glance-' }]) {
      const t = target(sync)
      const id = await seedUser(t.db, { email: 'ada@example.com' })
      await t.db.update(users).set({ oidcSub: 'https://idp.example.com sub-1' }).where(eq(users.id, id))
      const { handoff } = await passFor('ada@example.com')
      expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(403)
      expect([...t.kv.store.keys()].filter((k) => k.startsWith('cli:'))).toEqual([])
      // An account the provider does not own still moves on the same instance.
      await seedUser(t.db, { email: 'bea@example.com' })
      const { handoff: plain } = await passFor('bea@example.com')
      expect((await t.req('/api/auth/cli/handoff', post(plain))).status).toBe(200)
    }
    // Without the sync, a provider-linked account is like any other.
    const t = target()
    const id = await seedUser(t.db, { email: 'ada@example.com' })
    await t.db.update(users).set({ oidcSub: 'https://idp.example.com sub-1' }).where(eq(users.id, id))
    const { handoff } = await passFor('ada@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(200)
  })

  test('a request without a genuine pass writes nothing', async () => {
    const t = target()
    await seedUser(t.db, { email: 'ada@example.com' })
    const now = Math.floor(Date.now() / 1000)
    const claims = {
      v: 1 as const,
      email: 'ada@example.com',
      iss: SOURCE_URL,
      aud: TARGET_URL,
      exp: now + 30,
      jti: crypto.randomUUID(),
    }
    const forged = await signHandoff('z'.repeat(40), claims)
    for (const body of [forged, 'garbage', '', 42, undefined]) {
      expect((await t.req('/api/auth/cli/handoff', post(body))).status).toBe(401)
    }
    expect(t.kv.store.size).toBe(0)
    expect(await t.db.select().from(cliHandoffs)).toEqual([])
    // A genuine one leaves exactly one used-pass row and the new token.
    const { handoff } = await passFor('ada@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(200)
    expect((await t.db.select().from(cliHandoffs)).length).toBe(1)
    const keys = [...t.kv.store.keys()]
    expect(keys.filter((k) => k.startsWith('cli:')).length).toBe(1)
    expect(keys.some((k) => k.startsWith('cli_start_rl:') || k.startsWith('cli_handoff:'))).toBe(false)
  })

  test('the same pass sent twice at the same instant: exactly one wins', async () => {
    const t = target()
    await seedUser(t.db, { email: 'ada@example.com' })
    const { handoff } = await passFor('ada@example.com')
    const results = await Promise.all(
      Array.from({ length: 8 }, () => t.req('/api/auth/cli/handoff', post(handoff)).then((r) => r.status)),
    )
    expect(results.filter((s) => s === 200).length).toBe(1)
    expect(results.filter((s) => s === 401).length).toBe(7)
    expect([...t.kv.store.keys()].filter((k) => k.startsWith('cli:')).length).toBe(1)
  })

  test('used-pass rows older than a day are cleared', async () => {
    const t = target()
    await seedUser(t.db, { email: 'ada@example.com' })
    const now = Math.floor(Date.now() / 1000)
    await t.db.insert(cliHandoffs).values([
      { jti: 'old-pass-0000000000', usedAt: now - 90_000 },
      { jti: 'recent-pass-0000000', usedAt: now - 60 },
    ])
    const { handoff } = await passFor('ada@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(200)
    const left = (await t.db.select().from(cliHandoffs)).map((r) => r.jti)
    expect(left).not.toContain('old-pass-0000000000')
    expect(left).toContain('recent-pass-0000000')
    expect(left.length).toBe(2)
  })

  test("refuses an email outside the target's own sign-in domain", async () => {
    const t = target({ ALLOWED_HD: 'other.com' })
    await seedUser(t.db, { email: 'ada@example.com' })
    const { handoff } = await passFor('ada@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(403)
  })

  test('404 when the instance accepts no passes', async () => {
    const t = target({ CLI_HANDOFF_SECRET: undefined })
    const { handoff } = await passFor('ada@example.com')
    expect((await t.req('/api/auth/cli/handoff', post(handoff))).status).toBe(404)
  })
})
