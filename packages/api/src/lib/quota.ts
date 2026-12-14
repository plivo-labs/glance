import { envText } from './env'
import { and, eq, ne, sql } from 'drizzle-orm'
import type { DrizzleD1Database } from 'drizzle-orm/d1'
import { files, sites } from '../db/schema'
import type { Bindings } from '../types'

const MB = 1024 * 1024

/** The per-account storage cap in bytes, or null when the deploy sets none (the default).
 *  USER_STORAGE_LIMIT_MB is a positive number of megabytes; anything else reads as "no cap". */
export function userStorageLimitBytes(env: Pick<Bindings, 'USER_STORAGE_LIMIT_MB'>): number | null {
  const mb = Number(envText(env.USER_STORAGE_LIMIT_MB) || Number.NaN)
  return Number.isFinite(mb) && mb > 0 ? Math.floor(mb * MB) : null
}

/** Bytes of site files stored by the sites `ownerId` owns, optionally leaving one site out (the
 *  one a replace is about to swap, whose current bytes are freed by that same upload). */
export async function storageUsedBy(db: DrizzleD1Database, ownerId: string, exceptSiteId?: string): Promise<number> {
  const rows = await db
    .select({ bytes: sql<number>`coalesce(sum(${files.size}), 0)` })
    .from(files)
    .innerJoin(sites, eq(files.siteId, sites.id))
    .where(exceptSiteId ? and(eq(sites.ownerId, ownerId), ne(sites.id, exceptSiteId)) : eq(sites.ownerId, ownerId))
  return Number(rows[0]?.bytes ?? 0)
}

/** Whether storing `incomingBytes` more for `ownerId` stays within the deploy's cap. Storage is
 *  counted against the site's OWNER, so an editor's redeploy spends the owner's allowance. With no
 *  cap configured this answers without touching the database. */
export async function storageAllows(
  env: Pick<Bindings, 'USER_STORAGE_LIMIT_MB'>,
  db: DrizzleD1Database,
  ownerId: string,
  incomingBytes: number,
  exceptSiteId?: string,
  // Who is asking. The figures describe the OWNER's account, so only the owner is told them: an
  // editor whose redeploy is refused learns that it was refused, not how much the owner stores.
  callerId: string = ownerId,
): Promise<{ ok: true } | { ok: false; body: { error: string; limitBytes?: number; usedBytes?: number } }> {
  const limitBytes = userStorageLimitBytes(env)
  if (limitBytes === null) return { ok: true }
  const usedBytes = await storageUsedBy(db, ownerId, exceptSiteId)
  if (usedBytes + incomingBytes <= limitBytes) return { ok: true }
  const limitMb = Math.round((limitBytes / MB) * 10) / 10
  return {
    ok: false,
    body: {
      error: `storage limit of ${limitMb}MB per account exceeded`,
      ...(callerId === ownerId ? { limitBytes, usedBytes } : {}),
    },
  }
}
