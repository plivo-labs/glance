import { and, asc, eq, inArray, ne, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { siteUserShares, sites, spaceMembers, users as usersTable } from '../db/schema'
import { D1_MAX_IN, chunk } from '../lib/d1'
import { isOpenSignup } from '../lib/oauth'
import { requireAuth } from '../middleware/auth'
import type { AppEnv } from '../types'

export const users = new Hono<AppEnv>()

const project = { id: usersTable.id, email: usersTable.email, name: usersTable.name }

// GET /api/users — the people the share and invite pickers offer; always excludes the caller (you
// don't share with yourself).
//
// One company domain (the default): the full member list. Everyone signed in is a colleague, so
// exposing the directory is acceptable.
//
// Open signup (ALLOWED_HD "*"): accounts are strangers to each other, so there is NO directory.
// The list is only the people the caller already works with (members of their spaces, and anyone
// their own sites are shared with). Anyone else is reached by `?email=` with their exact address,
// which answers for that one address and nothing else: no prefix or substring matching to walk.
users.get('/', requireAuth, async (c) => {
  const me = c.get('user')
  const db = c.get('db')
  const email = c.req.query('email')?.trim().toLowerCase()

  if (email !== undefined) {
    if (!email.includes('@')) return c.json([])
    const rows = await db
      .select(project)
      .from(usersTable)
      .where(and(sql`lower(${usersTable.email}) = ${email}`, ne(usersTable.id, me.id)))
      .limit(1)
    return c.json(rows)
  }

  if (!isOpenSignup(c.env)) {
    const rows = await db.select(project).from(usersTable).orderBy(asc(usersTable.email))
    return c.json(rows.filter((u) => u.id !== me.id))
  }

  const mySpaces = db.select({ id: spaceMembers.spaceId }).from(spaceMembers).where(eq(spaceMembers.userId, me.id))
  const mySites = db.select({ id: sites.id }).from(sites).where(eq(sites.ownerId, me.id))
  const [coMembers, sharedWith] = await Promise.all([
    db.select({ id: spaceMembers.userId }).from(spaceMembers).where(inArray(spaceMembers.spaceId, mySpaces)),
    db.select({ id: siteUserShares.userId }).from(siteUserShares).where(inArray(siteUserShares.siteId, mySites)),
  ])
  const known = new Set([...coMembers, ...sharedWith].map((r) => r.id))
  known.delete(me.id)
  if (known.size === 0) return c.json([])
  const rows = (
    await Promise.all(
      chunk([...known], D1_MAX_IN).map((ids) => db.select(project).from(usersTable).where(inArray(usersTable.id, ids))),
    )
  ).flat()
  return c.json(rows.sort((a, b) => a.email.localeCompare(b.email)))
})
