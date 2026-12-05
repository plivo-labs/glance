import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { users } from '../db/schema'
import { seedFile, seedMember, seedSite, seedSpace } from '../test/harness'
import { at, auth, authKey, makeRouteApp, mintKey, mintUser, type RouteApp } from '../test/route-fixtures'

describe('POST /api/admin/users/:id/revoke-cli', () => {
  test('CASE-16: also revokes the user’s D1 API keys — the key stops authenticating afterwards', async () => {
    const { app, db, kv, env } = makeRouteApp()
    await mintUser(db, kv, 'admin', { role: 'superadmin' })
    await mintUser(db, kv, 'owner')
    const secret = await mintKey(db, 'owner')

    // Sanity: the key authenticates before the kill-switch runs.
    const before = await app.request('/api/api-keys', { headers: authKey(secret) }, env)
    expect(before.status).toBe(200)

    const res = await app.request(
      '/api/admin/users/owner/revoke-cli',
      { method: 'POST', headers: auth('admin') },
      env,
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ ok: true })

    // The key must stop AUTHENTICATING — not merely have a column changed.
    const after = await app.request('/api/api-keys', { headers: authKey(secret) }, env)
    expect(after.status).toBe(401)
  })

  test('stamps cliRevokedAt, which is what refuses provider-issued CLI tokens (lib/session.ts)', async () => {
    const { app, db, kv, env } = makeRouteApp()
    await mintUser(db, kv, 'admin', { role: 'superadmin' })
    await mintUser(db, kv, 'owner')
    const before = Math.floor(Date.now() / 1000)

    await app.request('/api/admin/users/owner/revoke-cli', { method: 'POST', headers: auth('admin') }, env)

    const [owner] = await db.select().from(users).where(eq(users.id, 'owner'))
    expect(owner?.cliRevokedAt).toBeGreaterThanOrEqual(before)
    expect((await db.select().from(users).where(eq(users.id, 'admin')))[0]?.cliRevokedAt).toBeNull()
  })

  // The slice added D1-key revocation ALONGSIDE the pre-existing KV sweep, and nothing anywhere
  // characterized that sweep — deleting revokeUserCliTokens from the route left the whole suite
  // green. Both halves of the kill-switch belong under test, or offboarding can silently start
  // leaving CLI tokens live.
  test('still revokes the user’s KV CLI tokens — both halves of the kill-switch', async () => {
    const { app, db, kv, env } = makeRouteApp()
    await mintUser(db, kv, 'admin', { role: 'superadmin' })
    await mintUser(db, kv, 'owner')

    const before = await app.request('/api/api-keys', { headers: auth('owner') }, env)
    expect(before.status).toBe(200)

    await app.request('/api/admin/users/owner/revoke-cli', { method: 'POST', headers: auth('admin') }, env)

    const after = await app.request('/api/api-keys', { headers: auth('owner') }, env)
    expect(after.status).toBe(401)
    expect(await kv.get('cli:tok-owner')).toBeNull()
  })

  test('idempotent: a second call is a no-op, and a user with no keys is fine', async () => {
    const { app, db, kv, env } = makeRouteApp()
    await mintUser(db, kv, 'admin', { role: 'superadmin' })
    await mintUser(db, kv, 'nokeys')

    const first = await app.request(
      '/api/admin/users/nokeys/revoke-cli',
      { method: 'POST', headers: auth('admin') },
      env,
    )
    expect(first.status).toBe(200)
    expect(await first.json()).toEqual({ ok: true })

    const second = await app.request(
      '/api/admin/users/nokeys/revoke-cli',
      { method: 'POST', headers: auth('admin') },
      env,
    )
    expect(second.status).toBe(200)
    expect(await second.json()).toEqual({ ok: true })
  })

  test('does not touch another user’s keys', async () => {
    const { app, db, kv, env } = makeRouteApp()
    await mintUser(db, kv, 'admin', { role: 'superadmin' })
    await mintUser(db, kv, 'owner')
    await mintUser(db, kv, 'other')
    const otherSecret = await mintKey(db, 'other')

    await app.request('/api/admin/users/owner/revoke-cli', { method: 'POST', headers: auth('admin') }, env)

    const res = await app.request('/api/api-keys', { headers: authKey(otherSecret) }, env)
    expect(res.status).toBe(200)
  })
})

// Characterization of the rest of the superadmin console API (/admin in the web app). Before this
// block only revoke-cli was covered (~30% of the router), so a refactor could drop moderation
// endpoints, their filters or their 403 gate without a failing test.
describe('superadmin console API', () => {
  async function setup() {
    const r = makeRouteApp()
    await mintUser(r.db, r.kv, 'admin', { role: 'superadmin' })
    await mintUser(r.db, r.kv, 'owner')
    const sp = await seedSpace(r.db, { id: 'sp-1', slug: 'eng', name: 'Eng', createdBy: 'owner' })
    await seedMember(r.db, sp, 'owner')
    await seedSite(r.db, { id: 's-old', spaceId: sp, ownerId: 'owner', slug: 'old', visibility: 'private', createdAt: at(1) })
    await seedSite(r.db, { id: 's-new', spaceId: sp, ownerId: 'owner', slug: 'new', visibility: 'team', createdAt: at(2) })
    return r
  }
  const get = (r: RouteApp, path: string, who = 'admin') => r.app.request(path, { headers: auth(who) }, r.env)
  const send = (r: RouteApp, method: string, path: string) =>
    r.app.request(path, { method, headers: auth('admin') }, r.env)

  test('every endpoint is superadmin-only', async () => {
    const r = await setup()
    for (const [method, path] of [
      ['GET', '/api/admin/sites'],
      ['GET', '/api/admin/spaces'],
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/stats'],
      ['PATCH', '/api/admin/sites/s-new/archive'],
      ['PATCH', '/api/admin/sites/s-new/restore'],
      ['DELETE', '/api/admin/sites/s-new'],
      ['POST', '/api/admin/users/owner/revoke-cli'],
    ] as const) {
      const res = await r.app.request(path, { method, headers: auth('owner') }, r.env)
      expect(`${method} ${path} → ${res.status}`).toBe(`${method} ${path} → 403`)
    }
  })

  test('GET /sites lists every site newest first, with paging metadata', async () => {
    const r = await setup()
    const body = (await (await get(r, '/api/admin/sites')).json()) as { sites: { id: string; spaceSlug: string }[]; total: number; page: number; pageSize: number }
    expect(body.sites.map((s) => s.id)).toEqual(['s-new', 's-old'])
    expect(body.sites[0]?.spaceSlug).toBe('eng')
    expect({ total: body.total, page: body.page, pageSize: body.pageSize }).toEqual({ total: 2, page: 1, pageSize: 50 })
  })

  test('GET /sites filters by visibility and status', async () => {
    const r = await setup()
    const vis = (await (await get(r, '/api/admin/sites?visibility=private')).json()) as { sites: { id: string }[]; total: number }
    expect(vis.sites.map((s) => s.id)).toEqual(['s-old'])
    expect(vis.total).toBe(1)
    await send(r, 'PATCH', '/api/admin/sites/s-old/archive')
    const archived = (await (await get(r, '/api/admin/sites?status=archived')).json()) as { sites: { id: string }[] }
    expect(archived.sites.map((s) => s.id)).toEqual(['s-old'])
  })

  test('archive then restore flips the status; unknown ids 404', async () => {
    const r = await setup()
    expect((await send(r, 'PATCH', '/api/admin/sites/s-new/archive')).status).toBe(200)
    const statusOf = async () =>
      ((await (await get(r, '/api/admin/sites')).json()) as { sites: { id: string; status: string }[] }).sites.find((s) => s.id === 's-new')?.status
    expect(await statusOf()).toBe('archived')
    expect((await send(r, 'PATCH', '/api/admin/sites/s-new/restore')).status).toBe(200)
    expect(await statusOf()).toBe('active')
    expect((await send(r, 'PATCH', '/api/admin/sites/nope/archive')).status).toBe(404)
    expect((await send(r, 'PATCH', '/api/admin/sites/nope/restore')).status).toBe(404)
  })

  test('restoring a site past its expiry lands it in expired, not active', async () => {
    const r = await setup()
    await seedSite(r.db, { id: 's-exp', spaceId: 'sp-1', ownerId: 'owner', slug: 'exp', status: 'archived', expiresAt: at(0) })
    await send(r, 'PATCH', '/api/admin/sites/s-exp/restore')
    const rows = ((await (await get(r, '/api/admin/sites?status=expired')).json()) as { sites: { id: string }[] }).sites
    expect(rows.map((s) => s.id)).toEqual(['s-exp'])
  })

  test('DELETE /sites/:id removes the row and its stored files', async () => {
    const r = await setup()
    const key = await seedFile(r.db, r.r2, 's-new', { path: 'index.html', text: '<h1>hi</h1>' })
    expect(await r.r2.get(key)).not.toBeNull()
    expect((await send(r, 'DELETE', '/api/admin/sites/s-new')).status).toBe(200)
    expect(await r.r2.get(key)).toBeNull()
    const left = ((await (await get(r, '/api/admin/sites')).json()) as { sites: { id: string }[] }).sites
    expect(left.map((s) => s.id)).toEqual(['s-old'])
    expect((await send(r, 'DELETE', '/api/admin/sites/s-new')).status).toBe(404)
  })

  test('GET /spaces includes member counts', async () => {
    const r = await setup()
    const body = (await (await get(r, '/api/admin/spaces')).json()) as { slug: string; memberCount: number }[]
    expect(body.find((s) => s.slug === 'eng')?.memberCount).toBe(1)
  })

  test('GET /users lists users with their roles', async () => {
    const r = await setup()
    const body = (await (await get(r, '/api/admin/users')).json()) as { id: string; role: string }[]
    expect(Object.fromEntries(body.map((u) => [u.id, u.role]))).toEqual({ admin: 'superadmin', owner: 'member' })
  })
})

describe('GET /api/users (people picker)', () => {
  test('lists everyone but the caller, sorted by email, without roles', async () => {
    const r = makeRouteApp()
    await mintUser(r.db, r.kv, 'me', { email: 'me@example.com' })
    await mintUser(r.db, r.kv, 'zed', { email: 'zed@example.com' })
    await mintUser(r.db, r.kv, 'amy', { email: 'amy@example.com' })
    const res = await r.app.request('/api/users', { headers: auth('me') }, r.env)
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual([
      { id: 'amy', email: 'amy@example.com', name: null },
      { id: 'zed', email: 'zed@example.com', name: null },
    ])
  })

  test('requires sign-in', async () => {
    const r = makeRouteApp()
    const res = await r.app.request('/api/users', {}, r.env)
    expect(res.status).toBe(401)
  })
})
