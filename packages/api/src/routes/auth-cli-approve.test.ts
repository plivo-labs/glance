import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { generateApiKey, hashApiKey } from '../lib/api-key'
import { createSession } from '../lib/session'
import { makeDb, makeKv, seedApiKey, seedUser } from '../test/harness'
import type { AppEnv } from '../types'
import { auth } from './auth'

const USER = { id: 'u1', email: 'ada@example.com', name: null, role: 'member' as const }

async function setup() {
  const db = makeDb()
  const kv = makeKv()
  const env = {
    GLANCE_SESSIONS: kv,
    SESSION_SECRET: 'sekret',
    APP_URL: 'https://glance.example.com',
    ALLOWED_HD: 'example.com',
  } as unknown as AppEnv['Bindings']
  const app = new Hono<AppEnv>()
  app.use('*', async (c, next) => {
    c.set('db', db)
    await next()
  })
  app.get('/sign-in', async (c) => {
    await createSession(c, USER)
    return c.text('ok')
  })
  app.route('/api/auth', auth)
  await seedUser(db, { id: USER.id, email: USER.email })

  const start = await app.request('/api/auth/cli/start', { method: 'POST' }, env)
  const { deviceCode, userCode } = (await start.json()) as { deviceCode: string; userCode: string }
  const approve = (headers: Record<string, string>) =>
    app.request(
      '/api/auth/cli/approve',
      { method: 'POST', headers: { ...headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ userCode }) },
      env,
    )
  const poll = async () =>
    (await (await app.request(`/api/auth/cli/poll?device_code=${deviceCode}`, {}, env)).json()) as {
      status: string
      accessToken?: string
    }
  return { app, db, kv, env, approve, poll }
}

describe('POST /cli/approve', () => {
  test('a signed-in browser session approves the code', async () => {
    const { app, env, approve, poll } = await setup()
    const cookie = ((await app.request('/sign-in', {}, env)).headers.get('set-cookie') ?? '').split(';')[0]
    expect((await approve({ Cookie: cookie })).status).toBe(200)
    const done = await poll()
    expect(done.status).toBe('complete')
    expect(done.accessToken).toBeString()
  })

  for (const control of [true, false]) {
    test(`other credentials leave the code pending (key, control: ${control})`, async () => {
      const { db, approve, poll } = await setup()
      const key = generateApiKey()
      await seedApiKey(db, { userId: USER.id, hash: await hashApiKey(key), grants: { control, data: null } })
      expect((await approve({ Authorization: `Bearer ${key}` })).status).toBe(403)
      expect(await poll()).toEqual({ status: 'pending' })
    })
  }

  test('other credentials leave the code pending (CLI token)', async () => {
    const { kv, approve, poll } = await setup()
    await kv.put('cli:tok', JSON.stringify(USER))
    expect((await approve({ Authorization: 'Bearer tok' })).status).toBe(403)
    expect(await poll()).toEqual({ status: 'pending' })
  })
})
