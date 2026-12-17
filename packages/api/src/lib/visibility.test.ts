import { describe, expect, test } from 'bun:test'
import { isVisibility, normalizeVisibility } from './visibility'

describe('normalizeVisibility', () => {
  test('maps the legacy `group` tier onto `members`', () => {
    expect(normalizeVisibility('group')).toBe('members')
  })
  test('maps the removed `public` tier onto `team`', () => {
    expect(normalizeVisibility('public')).toBe('team')
  })
  test('passes every other value through untouched', () => {
    for (const v of ['private', 'members', 'team', 'bogus', undefined, null, 5]) {
      expect(normalizeVisibility(v)).toBe(v)
    }
  })
})

describe('isVisibility', () => {
  test('accepts the stored tiers', () => {
    for (const v of ['private', 'members', 'team', 'public']) expect(isVisibility(v)).toBe(true)
  })
  // `public` is a stored tier on a deploy that turned it on, so it is a valid VALUE. Whether a
  // request may write it is decided before this, by writableVisibility (see public-sites.test.ts).
  test('rejects the legacy `group` (must be normalized first) and junk', () => {
    expect(isVisibility('group')).toBe(false)
    expect(isVisibility('')).toBe(false)
    expect(isVisibility(undefined)).toBe(false)
  })
})
