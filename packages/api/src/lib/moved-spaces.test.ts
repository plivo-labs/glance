import { describe, expect, test } from 'bun:test'
import { countingKv, makeKv } from '../test/harness'
import type { Bindings } from '../types'
import { MOVED_SPACES_KEY, movedSpaces, movedSpacesOrigin, movedSpaceTarget, MovedSpacesUnavailable } from './moved-spaces'

const APP_URL = 'https://glance.example.com'
const ELSEWHERE = 'https://internal.example.com'

function env(kv: ReturnType<typeof makeKv> | ReturnType<typeof countingKv>, origin?: string) {
  return { APP_URL, MOVED_SPACES_ORIGIN: origin, GLANCE_SESSIONS: kv } as unknown as Bindings
}

describe('movedSpacesOrigin', () => {
  test('unset, blank or not an http(s) URL reads as off', () => {
    for (const value of [undefined, '', '   ', 'internal.example.com', 'javascript:alert(1)', 'ftp://x.example.com']) {
      expect(movedSpacesOrigin({ APP_URL, MOVED_SPACES_ORIGIN: value })).toBeNull()
    }
  })

  test('a URL is reduced to its origin', () => {
    expect(movedSpacesOrigin({ APP_URL, MOVED_SPACES_ORIGIN: `${ELSEWHERE}/some/path?x=1` })).toBe(ELSEWHERE)
    expect(movedSpacesOrigin({ APP_URL, MOVED_SPACES_ORIGIN: ` ${ELSEWHERE}/ ` })).toBe(ELSEWHERE)
  })

  test('pointing it back at this deploy is off, not a redirect loop', () => {
    expect(movedSpacesOrigin({ APP_URL, MOVED_SPACES_ORIGIN: `${APP_URL}/` })).toBeNull()
  })
})

describe('movedSpaces', () => {
  test('off: empty, and the list is never read', async () => {
    const kv = countingKv()
    await kv.put(MOVED_SPACES_KEY, JSON.stringify(['alice']))
    expect((await movedSpaces(env(kv))).size).toBe(0)
    expect(kv.ops().get).toBe(0)
  })

  test('on: the slugs stored under the KV key', async () => {
    const kv = makeKv()
    await kv.put(MOVED_SPACES_KEY, JSON.stringify(['alice', 'platform', '', 7, null]))
    expect([...(await movedSpaces(env(kv, ELSEWHERE)))].sort()).toEqual(['alice', 'platform'])
  })

  test('with the origin set, a missing or malformed list is refused, never read as "nothing is reserved"', async () => {
    await expect(movedSpaces(env(makeKv(), ELSEWHERE))).rejects.toBeInstanceOf(MovedSpacesUnavailable)
    for (const bad of ['not json', '{"alice":true}', '"alice"']) {
      const kv = makeKv()
      await kv.put(MOVED_SPACES_KEY, bad)
      await expect(movedSpaces(env(kv, ELSEWHERE))).rejects.toBeInstanceOf(MovedSpacesUnavailable)
    }
  })

  test('entries are matched like slugs: trimmed and lowercase', async () => {
    const kv = makeKv()
    await kv.put(MOVED_SPACES_KEY, '["Alice"," platform ", 7, ""]')
    expect([...(await movedSpaces(env(kv, ELSEWHERE)))].sort()).toEqual(['alice', 'platform'])
  })

  test('a caller handing out a slug reads past the remembered copy', async () => {
    const kv = makeKv()
    const e = env(kv, ELSEWHERE)
    await kv.put(MOVED_SPACES_KEY, '["alice"]')
    expect((await movedSpaces(e)).has('bob')).toBe(false)
    await kv.put(MOVED_SPACES_KEY, '["alice","bob"]')
    expect((await movedSpaces(e)).has('bob')).toBe(false) // the redirect path: up to a minute old
    expect((await movedSpaces(e, { fresh: true })).has('bob')).toBe(true)
  })

  test('an empty list is a valid answer, and a refused read is not remembered', async () => {
    const kv = makeKv()
    const e = env(kv, ELSEWHERE)
    await expect(movedSpaces(e)).rejects.toBeInstanceOf(MovedSpacesUnavailable)
    await kv.put(MOVED_SPACES_KEY, '[]')
    expect((await movedSpaces(e)).size).toBe(0)
  })

  test('the list is read once per isolate, not once per request', async () => {
    const kv = countingKv()
    await kv.put(MOVED_SPACES_KEY, JSON.stringify(['alice']))
    const e = env(kv, ELSEWHERE)
    await movedSpaces(e)
    await movedSpaces(e)
    await movedSpaces(e)
    expect(kv.ops().get).toBe(1)
  })
})

describe('movedSpaceTarget', () => {
  const slugs = new Set(['alice', 'platform'])
  const target = (path: string) => movedSpaceTarget(ELSEWHERE, slugs, new URL(`${APP_URL}${path}`))

  test('a moved space keeps its path and query on the other origin', () => {
    expect(target('/alice')).toBe(`${ELSEWHERE}/alice`)
    expect(target('/alice/report')).toBe(`${ELSEWHERE}/alice/report`)
    expect(target('/alice/report/a%20b/c.html?thread=t1&review=1&x=1&x=2')).toBe(
      `${ELSEWHERE}/alice/report/a%20b/c.html?thread=t1&review=1&x=1&x=2`,
    )
  })

  test('everything else stays here', () => {
    for (const path of ['/', '/login', '/dashboard', '/bob/report', '/alice-1/report', '/alicex', '/Alice/report']) {
      expect(target(path)).toBeNull()
    }
  })
})
