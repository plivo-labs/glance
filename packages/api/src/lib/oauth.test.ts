import { describe, expect, test } from 'bun:test'
import { acceptedGoogleEmail, isAllowedEmailDomain, isOpenSignup, googleProvesMailbox } from './oauth'

const company = { ALLOWED_HD: 'example.com' }
const open = { ALLOWED_HD: '*' }

describe('acceptedGoogleEmail: single-domain deploy (the default)', () => {
  test('a verified Workspace account of the allowed domain signs in, email lowercased', () => {
    expect(acceptedGoogleEmail(company, { email: 'Ada@Example.com', email_verified: true, hd: 'example.com' })).toBe(
      'ada@example.com',
    )
  })

  test.each([
    ['a consumer account (no hd claim)', { email: 'ada@gmail.com', email_verified: true }],
    ['another Workspace domain', { email: 'ada@other.com', email_verified: true, hd: 'other.com' }],
    ['the right address without the hd claim', { email: 'ada@example.com', email_verified: true }],
    ['the right hd with an address outside the domain', { email: 'ada@other.com', email_verified: true, hd: 'example.com' }],
    ['a look-alike domain suffix', { email: 'ada@notexample.com', email_verified: true, hd: 'example.com' }],
    ['an unverified email', { email: 'ada@example.com', email_verified: false, hd: 'example.com' }],
    ['no email at all', { email_verified: true, hd: 'example.com' }],
  ])('refuses %s', (_name, claims) => {
    expect(acceptedGoogleEmail(company, claims)).toBeNull()
  })
})

describe('acceptedGoogleEmail: open signup (ALLOWED_HD = "*")', () => {
  test('a consumer account with a verified email signs in', () => {
    expect(acceptedGoogleEmail(open, { email: 'Ada@Gmail.com', email_verified: true })).toBe('ada@gmail.com')
  })

  test('a Workspace account of any domain signs in', () => {
    expect(acceptedGoogleEmail(open, { email: 'ada@other.com', email_verified: true, hd: 'other.com' })).toBe(
      'ada@other.com',
    )
  })

  test.each([
    ['an unverified email', { email: 'ada@gmail.com', email_verified: false }],
    ['a missing email_verified claim', { email: 'ada@gmail.com' }],
    ['no email at all', { email_verified: true }],
    ['a value that is not an address', { email: 'ada', email_verified: true }],
  ])('still refuses %s', (_name, claims) => {
    expect(acceptedGoogleEmail(open, claims)).toBeNull()
  })
})

describe('isOpenSignup / isAllowedEmailDomain', () => {
  test('only the exact "*" value opens signup', () => {
    expect(isOpenSignup(open)).toBe(true)
    expect(isOpenSignup({ ALLOWED_HD: ' * ' })).toBe(true)
    expect(isOpenSignup(company)).toBe(false)
    expect(isOpenSignup({ ALLOWED_HD: '*.example.com' })).toBe(false)
    expect(isOpenSignup({ ALLOWED_HD: '' })).toBe(false)
  })

  test('a domain deploy matches the whole domain, not a suffix of it', () => {
    expect(isAllowedEmailDomain(company, 'ada@example.com')).toBe(true)
    expect(isAllowedEmailDomain(company, 'ada@sub.example.com')).toBe(false)
    expect(isAllowedEmailDomain(company, 'ada@notexample.com')).toBe(false)
  })
})

describe('ALLOWED_HD is compared the same way for the address and the hd claim', () => {
  test('a capital or a stray space in the setting does not refuse every sign-in', () => {
    const claims = { email: 'ada@example.com', email_verified: true, hd: 'example.com' }
    expect(acceptedGoogleEmail({ ALLOWED_HD: 'Example.com ' }, claims)).toBe('ada@example.com')
    expect(acceptedGoogleEmail({ ALLOWED_HD: 'example.com' }, { ...claims, hd: 'other.com' })).toBeNull()
    expect(acceptedGoogleEmail({ ALLOWED_HD: 'example.com' }, { ...claims, hd: undefined })).toBeNull()
  })
})

describe('googleProvesMailbox', () => {
  const OPEN = { ALLOWED_HD: '*' }
  test('a single-domain deploy has already required hd', () => {
    expect(googleProvesMailbox({ ALLOWED_HD: 'example.com' }, {}, 'ada@example.com')).toBe(true)
  })
  test('open sign-up: a Workspace account of the address\'s domain, or a gmail address', () => {
    expect(googleProvesMailbox(OPEN, { hd: 'example.com' }, 'ada@example.com')).toBe(true)
    expect(googleProvesMailbox(OPEN, { hd: 'Example.com' }, 'ada@example.com')).toBe(true)
    expect(googleProvesMailbox(OPEN, {}, 'ada@gmail.com')).toBe(true)
  })
  test('open sign-up: a consumer account on a company address, or another domain\'s hd, does not', () => {
    expect(googleProvesMailbox(OPEN, {}, 'ada@example.com')).toBe(false)
    expect(googleProvesMailbox(OPEN, { hd: 'evil.com' }, 'ada@example.com')).toBe(false)
    expect(googleProvesMailbox(OPEN, {}, 'ada@notgmail.com')).toBe(false)
  })
})
