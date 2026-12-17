import { describe, expect, test } from 'bun:test'
import type { Hono } from 'hono'
import { storageUsedBy, userStorageLimitBytes } from '../lib/quota'
import { seedFile, seedMember, seedSite, seedSpace, seedUserShare } from '../test/harness'
import { APP_URL, auth, makeRouteApp, mintUser } from '../test/route-fixtures'
import type { AppEnv } from '../types'
import { upload } from './upload'

// USER_STORAGE_LIMIT_MB caps the site files one account's sites may hold. Unset (the default)
// there is no cap and no extra query. The cap here is 100 bytes so a test file can cross it.

const HUNDRED_BYTES = String(100 / (1024 * 1024))
const bytes = (n: number) => 'x'.repeat(n)

async function setup(limit?: string) {
  const ctx = makeRouteApp()
  ctx.app.route('/api/upload', upload)
  const env = { ...ctx.env, ALLOWED_HD: '*', CONTENT_URL: 'https://*.pages.example.com', USER_STORAGE_LIMIT_MB: limit } as AppEnv['Bindings']
  for (const id of ['ada', 'bob']) {
    await mintUser(ctx.db, ctx.kv, id, { email: `${id}@gmail.com` })
    await seedSpace(ctx.db, { id, slug: id, type: 'personal', createdBy: id })
    await seedMember(ctx.db, id, id)
  }
  return { ...ctx, env }
}

function deploy(app: Hono<AppEnv>, env: AppEnv['Bindings'], who: string, path: string, size: number, extra: Record<string, string> = {}) {
  const fd = new FormData()
  fd.append('files', new File([bytes(size)], 'index.html', { type: 'text/html' }))
  for (const [k, v] of Object.entries(extra)) fd.append(k, v)
  return app.request(
    `/api/upload/${path}`,
    { method: 'POST', headers: { Authorization: `Bearer tok-${who}`, Origin: APP_URL }, body: fd },
    env,
  )
}

describe('userStorageLimitBytes', () => {
  test('megabytes to bytes; anything but a positive number means no cap', () => {
    expect(userStorageLimitBytes({ USER_STORAGE_LIMIT_MB: '100' })).toBe(100 * 1024 * 1024)
    expect(userStorageLimitBytes({ USER_STORAGE_LIMIT_MB: ' 0.5 ' })).toBe(512 * 1024)
    for (const value of [undefined, '', '0', '-5', 'lots']) {
      expect(userStorageLimitBytes({ USER_STORAGE_LIMIT_MB: value })).toBeNull()
    }
  })
})

describe('per-account storage cap on upload', () => {
  test('uploads fit until the account total would cross the cap, then 413 and nothing is stored', async () => {
    const { app, env, db, r2 } = await setup(HUNDRED_BYTES)
    expect((await deploy(app, env, 'ada', 'ada/one', 60)).status).toBe(200)
    expect(await storageUsedBy(db, 'ada')).toBe(60)

    const stored = r2.store.size
    const over = await deploy(app, env, 'ada', 'ada/two', 41)
    expect(over.status).toBe(413)
    expect(await over.json()).toEqual({
      error: 'storage limit of 0MB per account exceeded',
      limitBytes: 100,
      usedBytes: 60,
    })
    expect(r2.store.size).toBe(stored) // rejected before any object was written
    expect(await storageUsedBy(db, 'ada')).toBe(60)

    // Exactly at the cap is allowed.
    expect((await deploy(app, env, 'ada', 'ada/two', 40)).status).toBe(200)
    expect(await storageUsedBy(db, 'ada')).toBe(100)
  })

  test('a redeploy swaps the site\'s bytes, so only the difference counts', async () => {
    const { app, env, db } = await setup(HUNDRED_BYTES)
    expect((await deploy(app, env, 'ada', 'ada/one', 90)).status).toBe(200)
    // 95 new bytes replace the 90 old ones: 95 total, under the cap.
    expect((await deploy(app, env, 'ada', 'ada/one?replace=true', 95)).status).toBe(200)
    expect(await storageUsedBy(db, 'ada')).toBe(95)
    // Growing past the cap is still refused, and the old content stays.
    expect((await deploy(app, env, 'ada', 'ada/one?replace=true', 101)).status).toBe(413)
    expect(await storageUsedBy(db, 'ada')).toBe(95)
  })

  test('each account has its own allowance', async () => {
    const { app, env } = await setup(HUNDRED_BYTES)
    expect((await deploy(app, env, 'ada', 'ada/one', 100)).status).toBe(200)
    expect((await deploy(app, env, 'bob', 'bob/one', 100)).status).toBe(200)
  })

  test('an editor\'s redeploy spends the owner\'s allowance, not the editor\'s', async () => {
    const { app, env, db, r2 } = await setup(HUNDRED_BYTES)
    // Ada is nearly full elsewhere; Bob (empty account) edits one of her sites.
    const big = await seedSite(db, { spaceId: 'ada', ownerId: 'ada', slug: 'big' })
    await seedFile(db, r2, big, { path: 'index.html', text: bytes(80) })
    const shared = await seedSite(db, { spaceId: 'ada', ownerId: 'ada', slug: 'shared' })
    await seedFile(db, r2, shared, { path: 'index.html', text: bytes(10) })
    await seedUserShare(db, shared, 'bob', 'editor')

    const edit = (size: number) => deploy(app, env, 'bob', 'ada/shared?replace=true', size, { expectedVersion: '0' })
    const refused = await edit(21)
    expect(refused.status).toBe(413) // 80 + 21 > 100, though Bob himself stores nothing
    // Bob is told it was refused, not how much Ada stores in sites he cannot see.
    const body = (await refused.json()) as Record<string, unknown>
    expect(body.error).toContain('storage limit')
    expect('usedBytes' in body || 'limitBytes' in body).toBe(false)
    expect((await edit(20)).status).toBe(200)
    expect(await storageUsedBy(db, 'bob')).toBe(0)
  })

  test('default deploy: no cap', async () => {
    const { app, env } = await setup(undefined)
    expect((await deploy(app, env, 'ada', 'ada/one', 5000)).status).toBe(200)
    expect((await deploy(app, env, 'ada', 'ada/two', 5000)).status).toBe(200)
  })
})

describe('per-account storage cap on fork', () => {
  const fork = (app: Hono<AppEnv>, env: AppEnv['Bindings']) =>
    app.request('/api/sites/ada/doc/fork', { method: 'POST', headers: auth('bob'), body: '{}' }, env)

  async function withSource(limit?: string) {
    const ctx = await setup(limit)
    const doc = await seedSite(ctx.db, { spaceId: 'ada', ownerId: 'ada', slug: 'doc', visibility: 'private' })
    await seedFile(ctx.db, ctx.r2, doc, { path: 'index.html', text: bytes(70) })
    await seedUserShare(ctx.db, doc, 'bob', 'viewer')
    return ctx
  }

  test('a fork is a full copy, so it counts against the forker', async () => {
    const { app, env, db } = await withSource(HUNDRED_BYTES)
    expect((await fork(app, env)).status).toBe(200)
    expect(await storageUsedBy(db, 'bob')).toBe(70)
    // A second copy would put Bob at 140 bytes.
    const over = await fork(app, env)
    expect(over.status).toBe(413)
    expect(await over.json()).toMatchObject({ limitBytes: 100, usedBytes: 70 })
    expect(await storageUsedBy(db, 'bob')).toBe(70)
  })

  test('default deploy: no cap', async () => {
    const { app, env } = await withSource(undefined)
    expect((await fork(app, env)).status).toBe(200)
    expect((await fork(app, env)).status).toBe(200)
  })
})
