import { describe, expect, test } from 'bun:test'
import { anonymousAccess, checkAccess } from './access'
import { canPublishPublicly, publicSitesDomain, publicSitesEnabled } from './public-sites'
import { filterVisibility, isVisibility, writableVisibility } from './visibility'

const OFF = { ALLOWED_HD: '*' }
const ON = { ALLOWED_HD: '*', PUBLIC_SITES_DOMAIN: 'example.com' }
// OFF/ON are open-signup deploys, where a named domain also needs the mailbox proven at sign-in.
const staff = { email: 'ada@example.com', mailboxProven: true as const }
const outsider = { email: 'bob@gmail.com' }

describe('PUBLIC_SITES_DOMAIN', () => {
  test('unset, blank or not a plain domain reads as off', () => {
    for (const v of [undefined, '', '  ', '**', '*.com', 'example', 'exa mple.com', 'https://example.com', '.com', 'a@b@c.com']) {
      expect(publicSitesDomain({ PUBLIC_SITES_DOMAIN: v })).toBeNull()
      expect(publicSitesEnabled({ PUBLIC_SITES_DOMAIN: v })).toBe(false)
    }
  })

  test('a domain is read case-insensitively, with or without a leading @', () => {
    expect(publicSitesDomain({ PUBLIC_SITES_DOMAIN: ' Example.COM ' })).toBe('example.com')
    expect(publicSitesDomain({ PUBLIC_SITES_DOMAIN: '@example.com' })).toBe('example.com')
  })

  test('only an address in exactly that domain may publish', () => {
    expect(canPublishPublicly(ON, staff)).toBe(true)
    expect(canPublishPublicly(ON, { email: 'Ada@Example.com', mailboxProven: true })).toBe(true)
    for (const email of [
      'bob@gmail.com',
      'eve@notexample.com',
      'eve@example.com.evil.io',
      'eve@sub.example.com',
      'example.com',
    ]) {
      expect(canPublishPublicly(ON, { email })).toBe(false)
    }
    expect(canPublishPublicly(ON, null)).toBe(false)
    expect(canPublishPublicly(OFF, staff)).toBe(false)
  })
})

describe('a named domain and how the address was proven', () => {
  const COMPANY = { ALLOWED_HD: 'example.com', PUBLIC_SITES_DOMAIN: 'example.com' }

  test('single-domain deploy: sign-in already required hd, so the address is enough', () => {
    expect(canPublishPublicly(COMPANY, { email: 'ada@example.com' })).toBe(true)
  })

  test('open sign-up: the address alone is not enough; the session must carry the proof', () => {
    expect(canPublishPublicly(ON, { email: 'ada@example.com' })).toBe(false)
    expect(canPublishPublicly(ON, { email: 'ada@example.com', mailboxProven: true })).toBe(true)
    expect(canPublishPublicly(ON, { email: 'eve@gmail.com', mailboxProven: true })).toBe(false)
    expect(writableVisibility(ON, 'public', { email: 'ada@example.com' })).toBe('members')
  })
})

describe('PUBLIC_SITES_DOMAIN "*"', () => {
  const ALL = { ALLOWED_HD: '*', PUBLIC_SITES_DOMAIN: ' * ' }

  test('every signed-in account may publish; nobody without an account', () => {
    expect(publicSitesEnabled(ALL)).toBe(true)
    expect(canPublishPublicly(ALL, staff)).toBe(true)
    expect(canPublishPublicly(ALL, outsider)).toBe(true)
    expect(canPublishPublicly(ALL, null)).toBe(false)
    expect(writableVisibility(ALL, 'public', outsider)).toBe('public')
    expect(writableVisibility(ALL, 'public')).toBe('members')
  })
})

describe('writing the public tier', () => {
  test('stored only for an account that may publish', () => {
    expect(writableVisibility(ON, 'public', staff)).toBe('public')
    expect(writableVisibility(ON, 'public', outsider)).toBe('members')
    expect(writableVisibility(ON, 'public')).toBe('members')
    expect(writableVisibility({ ...ON, ALLOWED_HD: 'example.com' }, 'public', outsider)).toBe('team')
  })

  test('default deploy: public is still the legacy value, whoever sends it', () => {
    expect(writableVisibility(OFF, 'public', staff)).toBe('members')
    expect(writableVisibility({ ALLOWED_HD: 'example.com' }, 'public', staff)).toBe('team')
  })

  test('the other tiers are untouched by the setting', () => {
    for (const v of ['private', 'members']) expect(writableVisibility(ON, v, staff)).toBe(v)
    expect(writableVisibility(ON, 'team', staff)).toBe('members')
    expect(writableVisibility(ON, 'group', staff)).toBe('members')
    expect(isVisibility(writableVisibility(ON, 'nonsense', staff))).toBe(false)
  })

  test('a listing can always be filtered by rows stored as public', () => {
    expect(filterVisibility('public')).toBe('public')
    expect(filterVisibility('group')).toBe('members')
    expect(filterVisibility('team')).toBe('team')
  })
})

describe('reading a public site', () => {
  const site = (over: object = {}) => ({
    visibility: 'public' as const,
    status: 'active' as const,
    ownerId: 'owner',
    ...over,
  })

  test('checkAccess admits any signed-in user and still 401s a null user', () => {
    expect(checkAccess(site(), { id: 'stranger', role: 'member' }, false).ok).toBe(true)
    expect(checkAccess(site(), null, false)).toEqual({ ok: false, status: 401 })
  })

  test('anonymousAccess admits a signed-out visitor to an active public site only', () => {
    expect(anonymousAccess(site()).ok).toBe(true)
    for (const visibility of ['private', 'members', 'team'] as const) {
      expect(anonymousAccess(site({ visibility }))).toEqual({ ok: false, status: 401 })
    }
    expect(anonymousAccess(site({ status: 'archived' }))).toEqual({ ok: false, status: 410 })
    expect(anonymousAccess(site({ status: 'expired' }))).toEqual({ ok: false, status: 410, reason: 'expired' })
    expect(anonymousAccess(site({ expiresAt: '2000-01-01T00:00:00.000Z' }))).toEqual({
      ok: false,
      status: 410,
      reason: 'expired',
    })
  })
})
