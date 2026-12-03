import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { listNotifications, markRead } from '../db/notifications'
import { requireSameOrigin } from '../middleware/auth'
import { makeDb, makeKv, seedSite, seedSpace, seedUser, seedUserShare } from '../test/harness'
import type { AppEnv } from '../types'
import { sites } from './sites'

const APP_URL = 'https://glance.example.com'

async function setup() {
  const db = makeDb()
  const kv = makeKv()
  const env = { APP_URL, SESSION_SECRET: 's', GLANCE_SESSIONS: kv } as unknown as AppEnv['Bindings']
  const app = new Hono<AppEnv>()
  app.use('/api/*', requireSameOrigin)
  app.use('/api/*', async (c, next) => {
    c.set('db', db)
    await next()
  })
  app.route('/api/sites', sites)
  for (const [id, name] of [['owner', null], ['req', 'Bea Req']] as const) {
    await seedUser(db, { id, email: `${id}@example.com`, name })
    await kv.put(`cli:tok-${id}`, JSON.stringify({ id, email: `${id}@example.com`, name, role: 'member' }))
  }
  await seedSpace(db, { id: 'sp', slug: 'mine', createdBy: 'owner' })
  const site = await seedSite(db, { id: 'site', spaceId: 'sp', ownerId: 'owner', slug: 'doc', visibility: 'private' })
  return { db, app, env, site }
}

const request = (app: Hono<AppEnv>, env: AppEnv['Bindings'], who = 'req', path = 'mine/doc') =>
  app.request(
    `/api/sites/${path}/access-request`,
    { method: 'POST', headers: { Authorization: `Bearer tok-${who}`, Origin: APP_URL } },
    env,
  )

describe('POST /access-request', () => {
  test('a 403 viewer raises one access_request notification for the owner', async () => {
    const { db, app, env } = await setup()
    const res = await request(app, env)
    expect(res.status).toBe(200)
    const { items } = await listNotifications(db, 'owner')
    expect(items).toHaveLength(1)
    expect(items[0]).toMatchObject({ type: 'access_request', siteId: 'site', actorId: 'req', actorName: 'Bea Req', siteLabel: 'mine/doc' })
  })

  test('the owner, or a viewer who already reaches the site, gets 409 and raises nothing', async () => {
    const { db, app, env, site } = await setup()
    expect((await request(app, env, 'owner')).status).toBe(409)
    await seedUserShare(db, site, 'req')
    expect((await request(app, env)).status).toBe(409)
    expect((await listNotifications(db, 'owner')).items).toHaveLength(0)
  })

  test('missing site → 404', async () => {
    const { app, env } = await setup()
    expect((await request(app, env, 'req', 'mine/nope')).status).toBe(404)
  })

  test('dedupe: repeats while unread raise nothing; once read, a new request lands', async () => {
    const { db, app, env } = await setup()
    await request(app, env)
    await request(app, env)
    expect((await listNotifications(db, 'owner')).items).toHaveLength(1)
    await markRead(db, 'owner')
    await request(app, env)
    expect((await listNotifications(db, 'owner')).items).toHaveLength(2)
  })

  test('slack: the owner gets one "requested access" DM linking to the dashboard', async () => {
    const { app, env } = await setup()
    const posts: { channel: string; text: string }[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString()
      if (url.includes('users.lookupByEmail')) {
        expect(url).toContain(encodeURIComponent('owner@example.com'))
        return Response.json({ ok: true, user: { id: 'U-OWNER' } })
      }
      posts.push(JSON.parse(String(init?.body)))
      return Response.json({ ok: true })
    }) as unknown as typeof fetch
    const slackEnv = { ...env, SLACK_BOT_TOKEN: 'xoxb-test', SLACK_FETCH: fetchImpl } as AppEnv['Bindings']
    expect((await request(app, slackEnv)).status).toBe(200)
    await request(app, slackEnv) // deduped: no second DM
    expect(posts).toHaveLength(1)
    expect(posts[0].channel).toBe('U-OWNER')
    expect(posts[0].text).toBe(`*Bea Req* requested access to *<${APP_URL}/dashboard|mine/doc>*`)
  })
})
