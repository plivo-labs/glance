import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import type { Hono } from 'hono'
import { sites as sitesTable } from '../db/schema'
import { seedMember, seedNotification, seedSite, seedSpace, seedUserShare } from '../test/harness'
import { APP_URL, auth, makeRouteApp, mintUser, type RouteApp } from '../test/route-fixtures'
import type { AppEnv } from '../types'
import { upload } from './upload'
import { users } from './users'

// ALLOWED_HD "*" opens sign-in to any verified email. Accounts on such a deploy are strangers, so
// nothing may treat "signed in" as "colleague": no user directory, and no `team` tier (which means
// "everyone signed in") is ever stored. Each case runs against BOTH kinds of deploy so the
// single-company behaviour is pinned next to the open one.

// An open sign-up deploy takes content only with one content origin per site.
const OPEN = { ALLOWED_HD: '*', CONTENT_URL: 'https://*.pages.example.com' }
const COMPANY = { ALLOWED_HD: 'example.com' }

async function setup(hd: { ALLOWED_HD: string }) {
  const ctx = makeRouteApp()
  ctx.app.route('/api/users', users)
  ctx.app.route('/api/upload', upload)
  const env = { ...ctx.env, ...hd } as AppEnv['Bindings']
  await mintUser(ctx.db, ctx.kv, 'ada', { email: 'ada@gmail.com' })
  await mintUser(ctx.db, ctx.kv, 'bob', { email: 'bob@outlook.com' })
  await mintUser(ctx.db, ctx.kv, 'cy', { email: 'cy@yahoo.com' })
  await seedSpace(ctx.db, { id: 'ada', slug: 'ada', type: 'personal', createdBy: 'ada' })
  await seedMember(ctx.db, 'ada', 'ada')
  return { ...ctx, env }
}

const visibilityOf = async (db: RouteApp['db'], slug: string) =>
  (await db.select({ v: sitesTable.visibility }).from(sitesTable).where(eq(sitesTable.slug, slug)))[0]?.v

const createSite = (app: Hono<AppEnv>, env: AppEnv['Bindings'], siteSlug: string, visibility?: string) =>
  app.request(
    '/api/sites',
    { method: 'POST', headers: auth('ada'), body: JSON.stringify({ spaceSlug: 'ada', siteSlug, visibility }) },
    env,
  )

function uploadSite(app: Hono<AppEnv>, env: AppEnv['Bindings'], slug: string, visibility?: string) {
  const fd = new FormData()
  fd.append('files', new File(['<h1>hi</h1>'], 'index.html', { type: 'text/html' }))
  if (visibility !== undefined) fd.append('visibility', visibility)
  return app.request(
    `/api/upload/ada/${slug}`,
    { method: 'POST', headers: { Authorization: 'Bearer tok-ada', Origin: APP_URL }, body: fd },
    env,
  )
}

describe('open signup: the team tier is never stored', () => {
  test('a new site with no tier named is private; on a company deploy it stays team', async () => {
    const open = await setup(OPEN)
    expect((await createSite(open.app, open.env, 'notes')).status).toBe(201)
    expect(await visibilityOf(open.db, 'notes')).toBe('private')

    const company = await setup(COMPANY)
    expect((await createSite(company.app, company.env, 'notes')).status).toBe(201)
    expect(await visibilityOf(company.db, 'notes')).toBe('team')
  })

  test.each(['team', 'public'])('an explicit %s narrows to members; a company deploy keeps team', async (tier) => {
    const open = await setup(OPEN)
    expect((await createSite(open.app, open.env, 'notes', tier)).status).toBe(201)
    expect(await visibilityOf(open.db, 'notes')).toBe('members')

    const company = await setup(COMPANY)
    expect((await createSite(company.app, company.env, 'notes', tier)).status).toBe(201)
    expect(await visibilityOf(company.db, 'notes')).toBe('team')
  })

  test('private and members are stored as asked', async () => {
    const { app, env, db } = await setup(OPEN)
    await createSite(app, env, 'one', 'private')
    await createSite(app, env, 'two', 'members')
    expect(await visibilityOf(db, 'one')).toBe('private')
    expect(await visibilityOf(db, 'two')).toBe('members')
  })

  test('changing an existing site to team narrows to members', async () => {
    const { app, env, db } = await setup(OPEN)
    await seedSite(db, { id: 's', spaceId: 'ada', ownerId: 'ada', slug: 'doc', visibility: 'private' })
    const res = await app.request(
      '/api/sites/ada/doc',
      { method: 'PATCH', headers: auth('ada'), body: JSON.stringify({ visibility: 'team' }) },
      env,
    )
    expect(res.status).toBe(200)
    expect(await visibilityOf(db, 'doc')).toBe('members')
  })

  test('an upload (the CLI deploy path) defaults to private, and an explicit team narrows to members', async () => {
    const open = await setup(OPEN)
    expect((await uploadSite(open.app, open.env, 'plain')).status).toBe(200)
    expect((await uploadSite(open.app, open.env, 'wide', 'team')).status).toBe(200)
    expect(await visibilityOf(open.db, 'plain')).toBe('private')
    expect(await visibilityOf(open.db, 'wide')).toBe('members')

    const company = await setup(COMPANY)
    expect((await uploadSite(company.app, company.env, 'plain')).status).toBe(200)
    expect(await visibilityOf(company.db, 'plain')).toBe('team')
  })

  test('a stranger cannot open a default-tier site; on a company deploy a colleague can', async () => {
    const open = await setup(OPEN)
    await createSite(open.app, open.env, 'notes')
    const denied = await open.app.request('/api/sites/ada/notes', { headers: auth('bob') }, open.env)
    expect(denied.status).toBe(403)

    const company = await setup(COMPANY)
    await createSite(company.app, company.env, 'notes')
    const allowed = await company.app.request('/api/sites/ada/notes', { headers: auth('bob') }, company.env)
    expect(allowed.status).toBe(200)
  })

  test('the team activity feed is empty even if a team row exists', async () => {
    const { app, env, db } = await setup(OPEN)
    await seedSite(db, { id: 's', spaceId: 'ada', ownerId: 'ada', slug: 'doc', visibility: 'team' })
    const res = await app.request('/api/sites/team', { headers: auth('bob') }, env)
    expect(await res.json()).toEqual([])
  })

  test('a fork does not copy a team tier left over from before the deploy opened sign-up', async () => {
    const { app, env, db } = await setup(OPEN)
    await seedSpace(db, { id: 'bob', slug: 'bob', type: 'personal', createdBy: 'bob' })
    await seedMember(db, 'bob', 'bob')
    await seedSite(db, { id: 's', spaceId: 'ada', ownerId: 'ada', slug: 'doc', visibility: 'team' })
    const res = await app.request('/api/sites/ada/doc/fork', { method: 'POST', headers: auth('bob'), body: '{}' }, env)
    expect(res.status).toBe(200)
    const copy = (await db.select().from(sitesTable).where(eq(sitesTable.ownerId, 'bob')))[0]
    expect(copy?.visibility).toBe('members')
  })

  test('an access request cannot be answered by opening the site to everyone', async () => {
    const { app, env, db } = await setup(OPEN)
    await seedSite(db, { id: 's', spaceId: 'ada', ownerId: 'ada', slug: 'doc', visibility: 'private' })
    const id = await seedNotification(db, { recipientId: 'ada', actorId: 'bob', siteId: 's', type: 'access_request' })
    const res = await app.request(
      `/api/sites/access-requests/${id}/approve`,
      { method: 'POST', headers: auth('ada'), body: JSON.stringify({ mode: 'team' }) },
      env,
    )
    expect(res.status).toBe(400)
    expect(await visibilityOf(db, 'doc')).toBe('private')
  })
})

describe('GET /api/users', () => {
  const list = async (app: Hono<AppEnv>, env: AppEnv['Bindings'], who: string, query = '') =>
    ((await (await app.request(`/api/users${query}`, { headers: auth(who) }, env)).json()) as { id: string }[]).map(
      (u) => u.id,
    )

  test('a company deploy lists every colleague except the caller', async () => {
    const { app, env } = await setup(COMPANY)
    expect(await list(app, env, 'ada')).toEqual(['bob', 'cy'])
  })

  test('open signup has no directory: a new account sees nobody', async () => {
    const { app, env } = await setup(OPEN)
    expect(await list(app, env, 'ada')).toEqual([])
    expect(await list(app, env, 'bob')).toEqual([])
  })

  test('open signup lists only people the caller already works with', async () => {
    const { app, env, db } = await setup(OPEN)
    await seedSpace(db, { id: 'crew', slug: 'crew', type: 'group', createdBy: 'ada' })
    await seedMember(db, 'crew', 'ada')
    await seedMember(db, 'crew', 'bob')
    expect(await list(app, env, 'ada')).toEqual(['bob'])
    expect(await list(app, env, 'bob')).toEqual(['ada'])
    expect(await list(app, env, 'cy')).toEqual([])

    await seedSite(db, { id: 's', spaceId: 'ada', ownerId: 'ada', slug: 'doc', visibility: 'private' })
    await seedUserShare(db, 's', 'cy', 'viewer')
    expect(await list(app, env, 'ada')).toEqual(['bob', 'cy'])
    // Being shared WITH does not expose the owner's other contacts to the recipient.
    expect(await list(app, env, 'cy')).toEqual([])
  })

  test('an exact email finds that one account, case-insensitively, and never the caller', async () => {
    const { app, env } = await setup(OPEN)
    expect(await list(app, env, 'ada', '?email=Bob@Outlook.com')).toEqual(['bob'])
    expect(await list(app, env, 'ada', '?email=ada@gmail.com')).toEqual([])
    expect(await list(app, env, 'ada', '?email=nobody@gmail.com')).toEqual([])
  })

  test.each(['bob', 'bob@', '@outlook.com', 'outlook.com', '%25', 'b%25@outlook.com', ''])(
    'a partial or wildcard email (%s) matches nobody',
    async (q) => {
      const { app, env } = await setup(OPEN)
      expect(await list(app, env, 'ada', `?email=${q}`)).toEqual([])
    },
  )
})
