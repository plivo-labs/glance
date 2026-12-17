import { describe, expect, test } from 'bun:test'
import type { Bindings } from '../types'
import { isAiEnabled } from './ai'
import { envText } from './env'
import { movedSpacesOrigin } from './moved-spaces'
import { isOpenSignup } from './oauth'
import { publicSitesDomain } from './public-sites'
import { userStorageLimitBytes } from './quota'

// wrangler hands a `vars` entry written as a JSON number or boolean to the worker as that type.
// Every optional setting must read such a value like its text, never throw from a request path.
const as = <K extends keyof Bindings>(key: K, value: unknown) => ({ [key]: value }) as unknown as Bindings

describe('envText', () => {
  test('trims text, stringifies numbers and booleans, reads unset as empty', () => {
    expect(envText('  a ')).toBe('a')
    expect(envText(0)).toBe('0')
    expect(envText(false)).toBe('false')
    expect(envText(undefined)).toBe('')
    expect(envText(null)).toBe('')
  })
})

describe('settings written as JSON numbers or booleans', () => {
  test('ENABLE_AI_FEATURES: 0 / false switch AI off; 1 / true leave it on', () => {
    expect(isAiEnabled(as('ENABLE_AI_FEATURES', 0))).toBe(false)
    expect(isAiEnabled(as('ENABLE_AI_FEATURES', false))).toBe(false)
    expect(isAiEnabled(as('ENABLE_AI_FEATURES', 1))).toBe(true)
    expect(isAiEnabled(as('ENABLE_AI_FEATURES', true))).toBe(true)
  })

  test('USER_STORAGE_LIMIT_MB: 100 is a 100 MB cap; blank is still no cap', () => {
    expect(userStorageLimitBytes(as('USER_STORAGE_LIMIT_MB', 100))).toBe(100 * 1024 * 1024)
    expect(userStorageLimitBytes(as('USER_STORAGE_LIMIT_MB', ' '))).toBeNull()
    expect(userStorageLimitBytes(as('USER_STORAGE_LIMIT_MB', undefined))).toBeNull()
  })

  test('the others read a wrong-typed value as unset instead of throwing', () => {
    expect(publicSitesDomain(as('PUBLIC_SITES_DOMAIN', true))).toBeNull()
    expect(publicSitesDomain(as('PUBLIC_SITES_DOMAIN', 5))).toBeNull()
    expect(movedSpacesOrigin({ ...as('MOVED_SPACES_ORIGIN', 1), APP_URL: 'https://a.example.com' })).toBeNull()
    expect(isOpenSignup(as('ALLOWED_HD', 1))).toBe(false)
  })
})
