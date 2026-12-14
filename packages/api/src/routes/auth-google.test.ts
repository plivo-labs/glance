import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { users } from '../db/schema'
import { makeDb, makeKv } from '../test/harness'
import type { AppEnv } from '../types'
import { auth } from './auth'

const base = {
  APP_URL: 'https://glance.example.com',
  SESSION_SECRET: 'test-session-secret',
  ALLOWED_HD: 'example.com',
} as AppEnv['Bindings']

describe('GET /google guard (creds optional)', () => {
  test('google-route-500-without-creds: unset creds → clean 404, never a thrown 500', async () => {
    const res = await auth.request('/google', { method: 'GET' }, base)
    expect(res.status).toBe(404)
  })

  test('google-route-redirects-when-configured: creds set → 302 to accounts.google.com', async () => {
    const env = { ...base, GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret' } as AppEnv['Bindings']
    const res = await auth.request('/google', { method: 'GET' }, env)
    expect(res.status).toBe(302)
    expect(res.headers.get('location') ?? '').toContain('accounts.google.com')
  })

  test('a single-domain deploy hints its domain to Google; open signup sends no hd hint', async () => {
    const creds = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'secret' }
    const scoped = await auth.request('/google', { method: 'GET' }, { ...base, ...creds } as AppEnv['Bindings'])
    expect(new URL(scoped.headers.get('location') ?? '').searchParams.get('hd')).toBe('example.com')

    const open = await auth.request('/google', { method: 'GET' }, { ...base, ...creds, ALLOWED_HD: '*' } as AppEnv['Bindings'])
    expect(open.status).toBe(302)
    expect(new URL(open.headers.get('location') ?? '').searchParams.has('hd')).toBe(false)
  })

  test('GET /callback with unset creds → 404 (never constructs Google)', async () => {
    const res = await auth.request('/callback?code=x&state=y', { method: 'GET' }, base)
    expect(res.status).toBe(404)
  })
})

describe('POST /dev-login', () => {
  test('a SUPERADMIN_EMAIL row linked to a real Google account → 409 link, not a 500', async () => {
    const db = makeDb()
    const env = {
      ...base,
      APP_URL: 'http://localhost:5173',
      SUPERADMIN_EMAIL: 'owner@example.com',
      GLANCE_SESSIONS: makeKv(),
    } as unknown as AppEnv['Bindings']
    await db.insert(users).values({ id: 'owner', email: 'owner@example.com', googleId: 'g-real', role: 'superadmin' })
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
      c.set('db', db)
      await next()
    })
    app.route('/api/auth', auth)

    const res = await app.request('/api/auth/dev-login', { method: 'POST' }, env)

    expect(res.status).toBe(409)
    expect(await res.json()).toEqual({ error: 'link' })
    expect((await db.select().from(users))[0]?.googleId).toBe('g-real')
  })
})
