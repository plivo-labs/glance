import { describe, expect, test } from 'bun:test'
import { safeNext } from './auth'

describe('safeNext', () => {
  test('keeps same-origin paths with their query and hash', () => {
    for (const path of ['/', '/dashboard?tab=team', '/ada/report/#c-1', '/cli?code=ABCD2345', '/s?next=https://other.example/']) {
      expect(safeNext(path)).toBe(path)
    }
  })

  test('returns the normalized form of a path', () => {
    expect(safeNext('/ada/my report')).toBe('/ada/my%20report')
    expect(safeNext('/ada/../bo')).toBe('/bo')
  })

  test('refuses anything that is not a path on this origin', () => {
    const slash = ['/', '\\']
    const ignored = ['', '\t', '\n', '\r']
    for (const second of slash) {
      for (const char of ignored) expect(safeNext(`/${char}${second}other.example`)).toBeNull()
    }
    for (const value of [null, undefined, '', 'dashboard', 'https://other.example/', '//', '/.//other.example']) {
      expect(safeNext(value)).toBeNull()
    }
  })
})
