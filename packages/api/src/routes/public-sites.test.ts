import { describe, expect, test } from 'bun:test'
import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { events, sites as sitesTable } from '../db/schema'
import { ANONYMOUS_VIEWER } from '../lib/public-sites'
import { verifyToken } from '../lib/token'
import { mintToken, setup as contentSetup } from '../test/content-fixtures'
import { makeDb, makeKv, seedFile, seedMember, seedSite, seedSpace, seedUser } from '../test/harness'
import { APP_URL, auth, makeRouteApp, mintUser, type RouteApp } from '../test/route-fixtures'
import type { AppEnv } from '../types'
import { auth as authRoutes } from './auth'
import { upload } from './upload'

// PUBLIC_SITES_DOMAIN turns on a `public` tier: a page anyone can open with the link, signed in
// or not. Only an account in that domain can publish one, and a signed-out visitor gets the page
// and nothing else. Every case that matters also runs WITHOUT the setting, to pin that a deploy
// which never set it answers exactly as before.

const DOMAIN = 'example.com'
const OPEN = { ALLOWED_HD: '*' }

async function setup(vars: Record<string, unknown> = { PUBLIC_SITES_DOMAIN: DOMAIN }) {
  const ctx = makeRouteApp()
  ctx.app.route('/api/upload', upload)
  const env = { ...ctx.env, ...OPEN, ...vars } as AppEnv['Bindings']
  await mintUser(ctx.db, ctx.kv, 'ada', { email: `ada@${DOMAIN}` }) // may publish
  await mintUser(ctx.db, ctx.kv, 'bob', { email: 'bob@gmail.com' }) // signed up from outside
  for (const id of ['ada', 'bob']) {
    await seedSpace(ctx.db, { id, slug: id, type: 'personal', createdBy: id })
    await seedMember(ctx.db, id, id)
  }
  return { ...ctx, env }
}

type Ctx = Awaited<ReturnType<typeof setup>>

const visibilityOf = async (db: RouteApp['db'], slug: string) =>
  (await db.select({ v: sitesTable.visibility }).from(sitesTable).where(eq(sitesTable.slug, slug)))[0]?.v

/** A site in `owner`'s personal space with one index.html, stored with `visibility` directly. */
async function seedPage(
  s: Ctx,
  owner: string,
  slug: string,
  visibility: 'private' | 'members' | 'team' | 'public',
  over = {},
) {
  const id = await seedSite(s.db, { spaceId: owner, ownerId: owner, slug, visibility, ...over })
  await seedFile(s.db, s.r2, id, { path: 'index.html', text: '<h1>hi</h1>' })
  return id
}

const meta = (s: Ctx, path: string, as?: string, headers: Record<string, string> = {}) =>
  s.app.request(`/api/sites/${path}`, { headers: { ...(as ? auth(as) : {}), ...headers } }, s.env)

const patch = (s: Ctx, path: string, as: string, visibility: string) =>
  s.app.request(
    `/api/sites/${path}`,
    { method: 'PATCH', headers: auth(as), body: JSON.stringify({ visibility }) },
    s.env,
  )

function uploadAs(s: Ctx, user: string, slug: string, visibility: string) {
  const fd = new FormData()
  fd.append('files', new File(['<h1>hi</h1>'], 'index.html', { type: 'text/html' }))
  fd.append('visibility', visibility)
  return s.app.request(
    `/api/upload/${user}/${slug}`,
    { method: 'POST', headers: { Authorization: `Bearer tok-${user}`, Origin: APP_URL }, body: fd },
    s.env,
  )
}

describe('who can make a page public', () => {
  test('an account in the domain can, on create, upload and change', async () => {
    const s = await setup()
    const created = await s.app.request(
      '/api/sites',
      {
        method: 'POST',
        headers: auth('ada'),
        body: JSON.stringify({ spaceSlug: 'ada', siteSlug: 'made', visibility: 'public' }),
      },
      s.env,
    )
    expect(created.status).toBe(201)
    expect(await visibilityOf(s.db, 'made')).toBe('public')

    expect((await uploadAs(s, 'ada', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('public')

    await seedPage(s, 'ada', 'changed', 'private')
    expect((await patch(s, 'ada/changed', 'ada', 'public')).status).toBe(200)
    expect(await visibilityOf(s.db, 'changed')).toBe('public')
  })

  test('an outside account cannot: the page stays signed-in only', async () => {
    const s = await setup()
    expect((await uploadAs(s, 'bob', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('members')

    await seedPage(s, 'bob', 'changed', 'private')
    expect((await patch(s, 'bob/changed', 'bob', 'public')).status).toBe(200)
    expect(await visibilityOf(s.db, 'changed')).toBe('members')
    expect((await meta(s, 'bob/changed')).status).toBe(401)
  })

  test('with "*" every account can, and a signed-out visitor gets the page', async () => {
    const s = await setup({ PUBLIC_SITES_DOMAIN: '*' })
    expect((await uploadAs(s, 'bob', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('public')
    expect((await meta(s, 'bob/uploaded')).status).toBe(200)
  })

  test('default deploy: nobody can, the value is the legacy one', async () => {
    const s = await setup({})
    expect((await uploadAs(s, 'ada', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(s.db, 'uploaded')).toBe('members')
    const company = await setup({ ALLOWED_HD: DOMAIN })
    expect((await uploadAs(company, 'ada', 'uploaded', 'public')).status).toBeLessThan(300)
    expect(await visibilityOf(company.db, 'uploaded')).toBe('team')
  })

  test('a copy of a public page is not public, whoever forks it', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', 'public')
    for (const who of ['ada', 'bob']) {
      const res = await s.app.request(
        '/api/sites/ada/doc/fork',
        { method: 'POST', headers: auth(who), body: '{}' },
        s.env,
      )
      expect(res.status).toBe(200)
    }
    const copies = await s.db.select({ slug: sitesTable.slug, v: sitesTable.visibility }).from(sitesTable)
    expect(copies.filter((c) => c.slug !== 'doc').map((c) => c.v)).toEqual(['private', 'private'])
  })
})

describe('a signed-out visitor', () => {
  test('gets a public page: view only, no manifest, a token bound to no account', async () => {
    const s = await setup()
    const id = await seedPage(s, 'ada', 'doc', 'public', { title: 'Hello' })
    const res = await meta(s, 'ada/doc')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body).toMatchObject({
      id,
      title: 'Hello',
      visibility: 'public',
      anonymous: true,
      isOwner: false,
      canReplace: false,
      starred: false,
      indexPath: 'index.html',
    })
    expect(body.files).toBeUndefined()
    expect(body.contentVersion).toBeUndefined()
    const token = String(body.contentUrl).match(/\/_t\/([^/]+)\/ada\/doc\/$/)?.[1]
    expect(await verifyToken(s.env.CONTENT_TOKEN_SECRET, 'ada/doc', token)).toBe(ANONYMOUS_VIEWER)
  })

  test.each(['private', 'members', 'team'] as const)('is asked to sign in for a %s page', async (tier) => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', tier)
    expect((await meta(s, 'ada/doc')).status).toBe(401)
  })

  test('gets 410 for an archived or expired public page, 404 for a missing one', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'gone', 'public', { status: 'archived' })
    await seedPage(s, 'ada', 'late', 'public', { expiresAt: '2000-01-01T00:00:00.000Z' })
    expect((await meta(s, 'ada/gone')).status).toBe(410)
    expect((await meta(s, 'ada/late')).status).toBe(410)
    expect((await meta(s, 'ada/nope')).status).toBe(404)
  })

  test('loses the page the moment it stops being public', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', 'public')
    expect((await meta(s, 'ada/doc')).status).toBe(200)
    expect((await patch(s, 'ada/doc', 'ada', 'private')).status).toBe(200)
    expect((await meta(s, 'ada/doc')).status).toBe(401)
  })

  test('reaches nothing else on a public page', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', 'public')
    for (const path of [
      'ada/doc/comments?file=index.html',
      'ada/doc/summary',
      'ada/doc/shares',
      'ada/doc/exists',
      'mine',
    ]) {
      expect((await meta(s, path)).status).toBe(401)
    }
    const fork = await s.app.request(
      '/api/sites/ada/doc/fork',
      { method: 'POST', headers: { Origin: APP_URL }, body: '{}' },
      s.env,
    )
    expect(fork.status).toBe(401)
  })

  test('is limited per address when the deploy binds a limiter', async () => {
    const seen: string[] = []
    const limiter = {
      limit: async ({ key }: { key: string }) => {
        seen.push(key)
        return { success: seen.length < 3 }
      },
    }
    const s = await setup({ PUBLIC_SITES_DOMAIN: DOMAIN, PUBLIC_VIEW_LIMITER: limiter })
    await seedPage(s, 'ada', 'doc', 'public')
    await seedPage(s, 'ada', 'secret', 'private')
    const ip = { 'cf-connecting-ip': '203.0.113.7' }
    expect((await meta(s, 'ada/doc', undefined, ip)).status).toBe(200)
    expect((await meta(s, 'ada/doc', undefined, ip)).status).toBe(200)
    expect((await meta(s, 'ada/doc', undefined, ip)).status).toBe(429)
    expect(seen).toEqual(['203.0.113.7', '203.0.113.7', '203.0.113.7'])
    // Neither a signed-in viewer nor a page that is not public ever touches the limiter.
    expect((await meta(s, 'ada/doc', 'bob')).status).toBe(200)
    expect((await meta(s, 'ada/secret', undefined, ip)).status).toBe(401)
    expect(seen.length).toBe(3)
  })

  test('default deploy: even a row stored as public needs a sign-in', async () => {
    const s = await setup({})
    await seedPage(s, 'ada', 'doc', 'public')
    expect((await meta(s, 'ada/doc')).status).toBe(401)
  })
})

describe('a signed-in viewer of a public page', () => {
  test('opens it like any page they can reach, with their own token', async () => {
    const s = await setup()
    await seedPage(s, 'ada', 'doc', 'public')
    const res = await meta(s, 'ada/doc', 'bob')
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.anonymous).toBeUndefined()
    const token = String(body.contentUrl).match(/\/_t\/([^/]+)\//)?.[1]
    expect(await verifyToken(s.env.CONTENT_TOKEN_SECRET, 'ada/doc', token)).toBe('bob')
  })
})

describe('GET /api/auth/me', () => {
  async function me(vars: Record<string, unknown>, email: string) {
    const db = makeDb()
    const kv = makeKv()
    const env = { APP_URL, SESSION_SECRET: 's', GLANCE_SESSIONS: kv, ...OPEN, ...vars } as unknown as AppEnv['Bindings']
    const app = new Hono<AppEnv>()
    app.use('*', async (c, next) => {
      c.set('db', db)
      await next()
    })
    app.route('/api/auth', authRoutes)
    await seedUser(db, { id: 'u', email })
    await kv.put('cli:tok-u', JSON.stringify({ id: 'u', email, name: null, role: 'member' }))
    const res = await app.request('/api/auth/me', { headers: { Authorization: 'Bearer tok-u' } }, env)
    return (await res.json()) as Record<string, unknown>
  }

  test('says who may publish publicly, and says nothing on a default deploy', async () => {
    expect((await me({ PUBLIC_SITES_DOMAIN: DOMAIN }, `ada@${DOMAIN}`)).canPublishPublic).toBe(true)
    expect('canPublishPublic' in (await me({ PUBLIC_SITES_DOMAIN: DOMAIN }, 'bob@gmail.com'))).toBe(false)
    expect('canPublishPublic' in (await me({}, `ada@${DOMAIN}`))).toBe(false)
  })
})

describe('content worker', () => {
  async function page(visibility: 'private' | 'team' | 'public', over = {}) {
    const s = contentSetup()
    const owner = await seedUser(s.db)
    const sp = await seedSpace(s.db, { createdBy: owner, slug: 'sp' })
    const siteId = await seedSite(s.db, { spaceId: sp, ownerId: owner, slug: 'site', visibility, ...over })
    await seedFile(s.db, s.r2, siteId, { path: 'index.html', text: '<html><body><h1>hi</h1></body></html>' })
    await seedFile(s.db, s.r2, siteId, { path: 'notes.md', text: '# notes', mimeType: 'text/markdown' })
    const get = async (path: string, token = mintToken(ANONYMOUS_VIEWER, 'sp/site')) =>
      s.app.request(`/_t/${await token}/sp/site/${path}`, {}, s.env)
    return { ...s, siteId, owner, get }
  }

  test('serves a public page to a visitor token, out of search indexes', async () => {
    const s = await page('public')
    const res = await s.get('index.html')
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('<h1>hi</h1>')
    expect(res.headers.get('x-robots-tag')).toBe('noindex, nofollow')
    expect((await s.get('notes.md')).status).toBe(200)
  })

  test('a visitor never gets the annotate client, glance.db or the raw source', async () => {
    const s = await page('public')
    const html = await (await s.get('index.html?glance_annotate=1')).text()
    expect(html).not.toContain('__GLANCE')
    expect(html).not.toContain('_glance/')
    // Control: the same request with an account behind it does get both.
    const signedIn = await (await s.get('index.html?glance_annotate=1', mintToken(s.owner, 'sp/site'))).text()
    expect(signedIn).toContain('__GLANCE_DB__')
    expect(signedIn).toContain('_glance/annotate.js')
    const md = await s.get('notes.md?glance_annotate=1&raw=1')
    expect(md.headers.get('content-type')).toContain('text/html')
    expect(await md.text()).not.toContain('# notes')
  })

  test('a visitor view is not counted; a signed-in one still is', async () => {
    const s = await page('public')
    await s.get('index.html')
    expect(await s.db.select().from(events)).toEqual([])
    const viewer = await seedUser(s.db)
    await s.get('index.html', mintToken(viewer, 'sp/site'))
    expect((await s.db.select().from(events)).map((e) => e.userId)).toEqual([viewer])
  })

  test.each(['private', 'team'] as const)('refuses a visitor token on a %s page', async (tier) => {
    const s = await page(tier)
    expect((await s.get('index.html')).status).toBe(401)
  })

  test('refuses a visitor token on an archived or expired public page', async () => {
    expect((await (await page('public', { status: 'archived' })).get('index.html')).status).toBe(410)
    expect((await (await page('public', { expiresAt: '2000-01-01T00:00:00.000Z' })).get('index.html')).status).toBe(410)
  })

  test('an address with no token is still refused, public or not', async () => {
    const s = await page('public')
    expect((await s.app.request('/sp/site/index.html', {}, s.env)).status).toBe(403)
  })
})
