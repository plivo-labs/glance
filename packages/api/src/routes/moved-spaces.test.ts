import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { spaces as spacesTable } from '../db/schema'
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

  test('default deploy: the handle is used as is', async () => {
    const db = makeDb()
    const env = { APP_URL, SUPERADMIN_EMAIL: 'boss@example.com', ALLOWED_HD: '*', GLANCE_SESSIONS: await movedKv() } as unknown as AppEnv['Bindings']
    const user = await signUp(db, env, 'alice@gmail.com')
    expect(await personalSlug(db, user.id)).toBe('alice')
  })
})
