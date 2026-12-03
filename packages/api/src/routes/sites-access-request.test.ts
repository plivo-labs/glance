import { describe, expect, test } from 'bun:test'
import { Hono } from 'hono'
import { eq } from 'drizzle-orm'
import { listNotifications, markRead } from '../db/notifications'
import { resolveShareRole } from '../db/repo'
import { notifications, siteUserShares, sites as sitesTable } from '../db/schema'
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
    expect(items[0]).toMatchObject({ type: 'access_request', actorId: 'req', actorName: 'Bea Req', siteLabel: 'mine/doc' })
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

  test('dedupe holds for requests sent at the same time', async () => {
    const { db, app, env } = await setup()
    await Promise.all([request(app, env), request(app, env), request(app, env)])
    expect((await listNotifications(db, 'owner')).items).toHaveLength(1)
  })

  test('dedupe: one request per 24h, even after the owner read it', async () => {
    const { db, app, env } = await setup()
    await request(app, env)
    await markRead(db, 'owner')
    await request(app, env)
    expect((await listNotifications(db, 'owner')).items).toHaveLength(1)
    await db.update(notifications).set({ createdAt: new Date(Date.now() - 25 * 3600_000).toISOString() })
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

describe('POST /access-requests/:id/approve', () => {
  const approve = (app: Hono<AppEnv>, env: AppEnv['Bindings'], id: string, mode: unknown, who = 'owner') =>
    app.request(
      `/api/sites/access-requests/${id}/approve`,
      {
        method: 'POST',
        headers: { Authorization: `Bearer tok-${who}`, Origin: APP_URL, 'Content-Type': 'application/json' },
        body: JSON.stringify({ mode }),
      },
      env,
    )
  async function requested() {
    const s = await setup()
    await request(s.app, s.env)
    const [n] = (await listNotifications(s.db, 'owner')).items
    return { ...s, id: n.id }
  }

  test("mode user: adds a viewer share, tells the requester, stores 'shared' on the request", async () => {
    const { db, app, env, site, id } = await requested()
    expect((await approve(app, env, id, 'user')).status).toBe(200)
    expect(await resolveShareRole(db, site, 'req')).toBe('viewer')
    expect((await listNotifications(db, 'req')).items.map((n) => n.type)).toEqual(['share'])
    expect((await listNotifications(db, 'owner')).items[0].snippet).toBe('shared')
    expect((await request(app, env)).status).toBe(409)
  })

  test('mode user keeps an existing editor role and raises no second share notification', async () => {
    const { db, app, env, site, id } = await requested()
    await seedUserShare(db, site, 'req', 'editor')
    expect((await approve(app, env, id, 'user')).status).toBe(200)
    expect(await resolveShareRole(db, site, 'req')).toBe('editor')
    expect((await listNotifications(db, 'req')).items).toHaveLength(0)
  })

  test("mode team: site becomes team, request stores 'team'", async () => {
    const { db, app, env, site, id } = await requested()
    expect((await approve(app, env, id, 'team')).status).toBe(200)
    const [row] = await db.select({ v: sitesTable.visibility }).from(sitesTable).where(eq(sitesTable.id, site))
    expect(row.v).toBe('team')
    expect((await listNotifications(db, 'owner')).items[0].snippet).toBe('team')
  })

  test('a resolved request is final: a replay after revoke is 409 and re-grants nothing', async () => {
    const { db, app, env, site, id } = await requested()
    await approve(app, env, id, 'user')
    await db.delete(siteUserShares).where(eq(siteUserShares.userId, 'req'))
    expect((await approve(app, env, id, 'user')).status).toBe(409)
    expect((await approve(app, env, id, 'team')).status).toBe(409)
    expect(await resolveShareRole(db, site, 'req')).toBeNull()
    expect((await listNotifications(db, 'owner')).items[0].snippet).toBe('shared')
  })

  test('only the owner-recipient can approve; bad mode is 400', async () => {
    const { db, app, env, site, id } = await requested()
    expect((await approve(app, env, id, 'user', 'req')).status).toBe(404)
    expect((await approve(app, env, id, 'admin')).status).toBe(400)
    expect(await resolveShareRole(db, site, 'req')).toBeNull()
  })
})
