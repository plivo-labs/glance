import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { sites as sitesTable, spaces as spacesTable, users as usersTable } from '../db/schema'
import worker from '../index'
import { MOVED_SPACES_KEY } from '../lib/moved-spaces'
import { makeDb, makeKv } from '../test/harness'
import { APP_URL, auth, makeRouteApp, mintUser } from '../test/route-fixtures'
import type { AppEnv } from '../types'
import { findOrCreateUser } from './auth'

// MOVED_SPACES_ORIGIN: spaces that used to live on this address now live on another instance.
// Their old links must keep working forever, so here they (1) redirect and (2) can never be taken
// by someone else. Every case is pinned next to the default deploy, where none of this exists.

const ELSEWHERE = 'https://internal.example.com'
const MOVED = ['alice', 'platform']

async function movedKv() {
  const kv = makeKv()
  await kv.put(MOVED_SPACES_KEY, JSON.stringify(MOVED))
  return kv
}

describe('moved spaces: page requests redirect', () => {
  // The asset layer the worker hands every other page request to.
  const ASSETS = { fetch: async () => new Response('<!doctype html>spa', { headers: { 'x-served-by': 'assets' } }) }
  const page = (path: string, env: object, init?: RequestInit) =>
    worker.fetch(new Request(`${APP_URL}${path}`, { redirect: 'manual', ...init }), env as never)

  test('a moved space goes to the same path and query on the other instance', async () => {
    const env = { APP_URL, CONTENT_URL: 'https://c.example.com', MOVED_SPACES_ORIGIN: ELSEWHERE, GLANCE_SESSIONS: await movedKv(), ASSETS }
    const res = await page('/alice/report?thread=t1&review=1', env)
    expect(res.status).toBe(302)
    expect(res.headers.get('location')).toBe(`${ELSEWHERE}/alice/report?thread=t1&review=1`)
    expect(res.headers.get('cache-control')).toBe('no-store')
    expect((await page('/platform', env)).headers.get('location')).toBe(`${ELSEWHERE}/platform`)
  })

  test('every other page is served by the asset layer, untouched', async () => {
    const env = { APP_URL, CONTENT_URL: 'https://c.example.com', MOVED_SPACES_ORIGIN: ELSEWHERE, GLANCE_SESSIONS: await movedKv(), ASSETS }
    for (const path of ['/', '/login', '/dashboard', '/bob/report', '/alice-1/report']) {
      const res = await page(path, env)
      expect(res.status).toBe(200)
      expect(res.headers.get('x-served-by')).toBe('assets')
      // The SPA's headers come from its own `_headers` file; the API's CSP is not stamped on top.
      expect(res.headers.get('content-security-policy')).toBeNull()
    }
  })

  test('the API is never redirected, even under a moved space name', async () => {
    const env = { APP_URL, CONTENT_URL: 'https://c.example.com', MOVED_SPACES_ORIGIN: ELSEWHERE, GLANCE_SESSIONS: await movedKv(), ASSETS }
    const res = await page('/api/glance.js', env)
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('javascript')
  })

  test('only reads are redirected: a POST to a moved path is not turned into a GET elsewhere', async () => {
    const env = { APP_URL, CONTENT_URL: 'https://c.example.com', MOVED_SPACES_ORIGIN: ELSEWHERE, GLANCE_SESSIONS: await movedKv(), ASSETS }
    expect((await page('/alice/report', env, { method: 'POST' })).status).toBe(200)
  })

  test('a failed list read serves the page instead of an error', async () => {
    const kv = { get: () => Promise.reject(new Error('kv down')) }
    const env = { APP_URL, CONTENT_URL: 'https://c.example.com', MOVED_SPACES_ORIGIN: ELSEWHERE, GLANCE_SESSIONS: kv, ASSETS }
    const res = await page('/alice/report', env)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-served-by')).toBe('assets')
  })

  test('default deploy: nothing redirects, and the list is not even read', async () => {
    const kv = await movedKv()
    let reads = 0
    const counted = {
      ...kv,
      get: (key: string) => {
        reads++
        return kv.get(key)
      },
    }
    const env = { APP_URL, CONTENT_URL: 'https://c.example.com', GLANCE_SESSIONS: counted, ASSETS }
    const res = await page('/alice/report', env)
    expect(res.status).toBe(200)
    expect(res.headers.get('x-served-by')).toBe('assets')
    expect(reads).toBe(0)
  })
})

describe('moved spaces: the names stay taken', () => {
  const createSpace = (app: ReturnType<typeof makeRouteApp>['app'], env: AppEnv['Bindings'], slug: string) =>
    app.request('/api/spaces', { method: 'POST', headers: auth('ada'), body: JSON.stringify({ slug, name: slug }) }, env)

  test('creating a group space under a moved name is refused as taken', async () => {
    const ctx = makeRouteApp()
    await mintUser(ctx.db, ctx.kv, 'ada')
    await ctx.kv.put(MOVED_SPACES_KEY, JSON.stringify(MOVED))
    const env = { ...ctx.env, MOVED_SPACES_ORIGIN: ELSEWHERE } as AppEnv['Bindings']

    const taken = await createSpace(ctx.app, env, 'platform')
    expect(taken.status).toBe(409)
    expect(await taken.json()).toEqual({ error: 'slug already taken' })
    expect(await ctx.db.select().from(spacesTable).where(eq(spacesTable.slug, 'platform'))).toHaveLength(0)
    // A name that did not move is still free.
    expect((await createSpace(ctx.app, env, 'design')).status).toBe(201)
  })

  test('default deploy: the same name is free', async () => {
    const ctx = makeRouteApp()
    await mintUser(ctx.db, ctx.kv, 'ada')
    await ctx.kv.put(MOVED_SPACES_KEY, JSON.stringify(MOVED))
    expect((await createSpace(ctx.app, ctx.env, 'platform')).status).toBe(201)
  })

  const signUp = (db: ReturnType<typeof makeDb>, env: AppEnv['Bindings'], email: string) =>
    findOrCreateUser(db, env, { sub: `g-${email}`, email, email_verified: true, name: 'A' } as never, email)
  const personalSlug = async (db: ReturnType<typeof makeDb>, userId: string) =>
    (await db.select({ slug: spacesTable.slug }).from(spacesTable).where(eq(spacesTable.createdBy, userId)))[0]?.slug

  test('a new account whose handle matches a moved name gets the next free one', async () => {
    const db = makeDb()
    const env = {
      APP_URL,
      SUPERADMIN_EMAIL: 'boss@example.com',
      ALLOWED_HD: '*',
      MOVED_SPACES_ORIGIN: ELSEWHERE,
      GLANCE_SESSIONS: await movedKv(),
    } as unknown as AppEnv['Bindings']
    const user = await signUp(db, env, 'alice@gmail.com')
    expect(await personalSlug(db, user.id)).toBe('alice-1')
    // Unrelated handles are untouched.
    const other = await signUp(db, env, 'bob@gmail.com')
    expect(await personalSlug(db, other.id)).toBe('bob')
  })

  test('open sign-up: the superadmin address is not handed to a Google account that does not prove the mailbox', async () => {
    const env = { APP_URL, SUPERADMIN_EMAIL: 'boss@example.com', ALLOWED_HD: '*', GLANCE_SESSIONS: makeKv() } as unknown as AppEnv['Bindings']
    const signIn = (db: ReturnType<typeof makeDb>, sub: string, hd?: string) =>
      findOrCreateUser(db, env, { sub, email: 'boss@example.com', email_verified: true, name: 'B', hd } as never, 'boss@example.com')
    // A consumer Google account registered on the company address: refused, nothing created.
    const db = makeDb()
    await expect(signIn(db, 'consumer')).rejects.toThrow('sign-in refused')
    expect(await db.select().from(usersTable)).toHaveLength(0)
    // The Workspace account of that domain is the superadmin, and stays so on later sign-ins.
    expect((await signIn(db, 'workspace', 'example.com')).role).toBe('superadmin')
    expect((await signIn(db, 'workspace', 'example.com')).role).toBe('superadmin')
    // An existing superadmin row with no Google identity yet (made by bootstrap) is adopted only the same way.
    const fresh = makeDb()
    await fresh.insert(usersTable).values({ id: 'root', email: 'boss@example.com', role: 'superadmin' })
    await expect(signIn(fresh, 'consumer')).rejects.toThrow('sign-in refused')
    expect((await signIn(fresh, 'workspace', 'example.com')).id).toBe('root')
    // Everyone else signs up as before, hd or not.
    const member = await findOrCreateUser(fresh, env, { sub: 'm', email: 'someone@corp.io', email_verified: true } as never, 'someone@corp.io')
    expect(member.role).toBe('member')
  })

  test('open sign-up: no new account while team pages from the company era remain', async () => {
    const db = makeDb()
    const env = { APP_URL, SUPERADMIN_EMAIL: 'boss@example.com', ALLOWED_HD: '*', GLANCE_SESSIONS: makeKv() } as unknown as AppEnv['Bindings']
    // An account from before the switch, with a team page.
    await db.insert(usersTable).values({ id: 'old', email: 'old@corp.io', googleId: 'g-old@corp.io', role: 'member' })
    await db.insert(spacesTable).values({ id: 'sp', slug: 'old', name: 'old', type: 'personal', createdBy: 'old' })
    await db.insert(sitesTable).values({ id: 's', spaceId: 'sp', ownerId: 'old', slug: 'doc', visibility: 'team' })
    await expect(signUp(db, env, 'stranger@gmail.com')).rejects.toThrow('sign-in refused: closed')
    expect(await db.select().from(usersTable)).toHaveLength(1)
    // The people already here still sign in.
    expect((await signUp(db, env, 'old@corp.io')).id).toBe('old')
    // Once the operator has moved the page off `team`, sign-up opens.
    await db.update(sitesTable).set({ visibility: 'members' }).where(eq(sitesTable.id, 's'))
    expect((await signUp(db, env, 'stranger@gmail.com')).role).toBe('member')
    // A single-domain deploy keeps its team pages and its sign-ups.
    const company = makeDb()
    await company.insert(usersTable).values({ id: 'old', email: 'old@corp.io', googleId: 'x', role: 'member' })
    await company.insert(spacesTable).values({ id: 'sp', slug: 'old', name: 'old', type: 'personal', createdBy: 'old' })
    await company.insert(sitesTable).values({ id: 's', spaceId: 'sp', ownerId: 'old', slug: 'doc', visibility: 'team' })
    expect((await signUp(company, { ...env, ALLOWED_HD: 'corp.io' }, 'new@corp.io')).role).toBe('member')
  })

  test('open sign-up: the session is marked when the mailbox was proven, and only then', async () => {
    const db = makeDb()
    const env = { APP_URL, SUPERADMIN_EMAIL: 'boss@example.com', ALLOWED_HD: '*', GLANCE_SESSIONS: makeKv() } as unknown as AppEnv['Bindings']
    const signIn = (email: string, hd?: string) =>
      findOrCreateUser(db, env, { sub: `g-${email}-${hd ?? 'none'}`, email, email_verified: true, hd } as never, email)
    expect((await signIn('ada@corp.io', 'corp.io')).mailboxProven).toBe(true)
    expect((await signIn('eve@gmail.com')).mailboxProven).toBe(true)
    expect('mailboxProven' in (await signIn('mallory@other.io'))).toBe(false)
    // The same Google identity comes back under a gmail.com address. The account keeps the address
    // it was created with, and gmail.com proves nothing about that one.
    await findOrCreateUser(db, env, { sub: 'g-moved', email: 'x@corp.io', email_verified: true } as never, 'x@corp.io')
    const back = await findOrCreateUser(db, env, { sub: 'g-moved', email: 'x@gmail.com', email_verified: true } as never, 'x@gmail.com')
    expect(back.email).toBe('x@corp.io')
    expect('mailboxProven' in back).toBe(false)
    // A single-domain deploy never sets it: nothing there reads it.
    const company = await findOrCreateUser(makeDb(), { ...env, ALLOWED_HD: 'corp.io' }, { sub: 'c', email: 'c@corp.io', email_verified: true, hd: 'corp.io' } as never, 'c@corp.io')
    expect('mailboxProven' in company).toBe(false)
  })

  test('with the list unreadable, nobody gets a space: sign-up is refused and so is creating one', async () => {
    const db = makeDb()
    const env = {
      APP_URL,
      SUPERADMIN_EMAIL: 'boss@example.com',
      ALLOWED_HD: '*',
      MOVED_SPACES_ORIGIN: ELSEWHERE,
      GLANCE_SESSIONS: makeKv(), // the origin is set but the list was never written
    } as unknown as AppEnv['Bindings']
    await expect(signUp(db, env, 'alice@gmail.com')).rejects.toThrow('moved spaces list unavailable')
    expect(await db.select().from(usersTable)).toHaveLength(0)

    const ctx = makeRouteApp()
    await mintUser(ctx.db, ctx.kv, 'ada')
    const res = await createSpace(ctx.app, { ...ctx.env, MOVED_SPACES_ORIGIN: ELSEWHERE } as AppEnv['Bindings'], 'alice')
    expect(res.status).toBe(503)
    expect(await ctx.db.select().from(spacesTable).where(eq(spacesTable.slug, 'alice'))).toHaveLength(0)
  })

  test('a handle with every numbered name taken still gets a personal space', async () => {
    const db = makeDb()
    const env = { APP_URL, SUPERADMIN_EMAIL: 'boss@example.com', ALLOWED_HD: '*', GLANCE_SESSIONS: makeKv() } as unknown as AppEnv['Bindings']
    // john, john-1 … john-25: one more than the readable candidates.
    for (let i = 0; i < 26; i++) await signUp(db, env, `john@d${i}.example.com`)
    const late = await signUp(db, env, 'john@late.example.com')
    const slug = await personalSlug(db, late.id)
    expect(slug).toMatch(/^john-[a-z0-9]{6}$/)
    // A second latecomer gets a different one.
    const later = await signUp(db, env, 'john@later.example.com')
    expect(await personalSlug(db, later.id)).not.toBe(slug)
  })

  test('a failed read of the list leaves no half-made account: the retry signs up whole', async () => {
    const db = makeDb()
    const inner = await movedKv()
    let failures = 1
    const kv = { ...inner, get: (key: string) => (failures-- > 0 ? Promise.reject(new Error('kv down')) : inner.get(key)) }
    const env = {
      APP_URL,
      SUPERADMIN_EMAIL: 'boss@example.com',
      ALLOWED_HD: '*',
      MOVED_SPACES_ORIGIN: ELSEWHERE,
      GLANCE_SESSIONS: kv,
    } as unknown as AppEnv['Bindings']
    await expect(signUp(db, env, 'carol@gmail.com')).rejects.toThrow('kv down')
    expect(await db.select().from(usersTable)).toHaveLength(0)
    const user = await signUp(db, env, 'carol@gmail.com')
    expect(await personalSlug(db, user.id)).toBe('carol')
  })

  test('default deploy: the handle is used as is', async () => {
    const db = makeDb()
    const env = { APP_URL, SUPERADMIN_EMAIL: 'boss@example.com', ALLOWED_HD: '*', GLANCE_SESSIONS: await movedKv() } as unknown as AppEnv['Bindings']
    const user = await signUp(db, env, 'alice@gmail.com')
    expect(await personalSlug(db, user.id)).toBe('alice')
  })
})
