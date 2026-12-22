import { describe, expect, test } from 'bun:test'
import type { AppEnv } from '../types'
import { isGoogleEnabled } from './oauth'
import { bootstrapDecision, buildPublicConfig, secretEquals } from './bootstrap'

const TOKEN = 'expected-bootstrap-token'

describe('secretEquals (constant-time)', () => {
  test('secretEquals-correctness: equal → true; unequal & length-mismatch → false', async () => {
    expect(await secretEquals('abc123', 'abc123')).toBe(true)
    expect(await secretEquals('abc123', 'abc124')).toBe(false) // same length, differ
    expect(await secretEquals('abc', 'abcdef')).toBe(false) // length mismatch
    expect(await secretEquals('', '')).toBe(true)
    expect(await secretEquals('x', '')).toBe(false)
  })
})

describe('bootstrapDecision (pure)', () => {
  test('decision-no-token-configured-404: expectedToken unset → inert 404', async () => {
    const d = await bootstrapDecision({
      expectedToken: undefined,
      providedToken: 'anything',
      status: async () => ({ hasSuperadmin: false, superadminIsConfiguredEmail: false }),
    })
    expect(d).toEqual({ ok: false, status: 404 })
  })

  test('decision-bad-token-rejected: wrong token → 401', async () => {
    const d = await bootstrapDecision({
      expectedToken: TOKEN,
      providedToken: 'wrong',
      status: async () => ({ hasSuperadmin: false, superadminIsConfiguredEmail: false }),
    })
    expect(d).toEqual({ ok: false, status: 401 })
  })

  test('decision-good-token-no-superadmin-ok', async () => {
    const d = await bootstrapDecision({
      expectedToken: TOKEN,
      providedToken: TOKEN,
      status: async () => ({ hasSuperadmin: false, superadminIsConfiguredEmail: false }),
    })
    expect(d).toEqual({ ok: true })
  })

  test('decision-good-token-existing-configured-superadmin-ok: idempotent re-mint', async () => {
    const d = await bootstrapDecision({
      expectedToken: TOKEN,
      providedToken: TOKEN,
      status: async () => ({ hasSuperadmin: true, superadminIsConfiguredEmail: true }),
    })
    expect(d).toEqual({ ok: true })
  })

  test('decision-different-superadmin-exists-410', async () => {
    const d = await bootstrapDecision({
      expectedToken: TOKEN,
      providedToken: TOKEN,
      status: async () => ({ hasSuperadmin: true, superadminIsConfiguredEmail: false }),
    })
    expect(d).toEqual({ ok: false, status: 410 })
  })

  test('a bad token never leaks superadmin state (401) and never reads DB status', async () => {
    let statusReads = 0
    const d = await bootstrapDecision({
      expectedToken: TOKEN,
      providedToken: 'wrong',
      status: async () => {
        statusReads++
        return { hasSuperadmin: true, superadminIsConfiguredEmail: false }
      },
    })
    expect(d).toEqual({ ok: false, status: 401 })
    expect(statusReads).toBe(0) // reject path does no I/O
  })

  test('an unset token is inert (404) and never reads DB status', async () => {
    let statusReads = 0
    const d = await bootstrapDecision({
      expectedToken: undefined,
      providedToken: TOKEN,
      status: async () => {
        statusReads++
        return { hasSuperadmin: false, superadminIsConfiguredEmail: false }
      },
    })
    expect(d).toEqual({ ok: false, status: 404 })
    expect(statusReads).toBe(0)
  })
})

// The login-page extras a deploy that sets none of them reports.
const NO_EXTRAS = {
  openSignup: false,
  privacyUrl: null,
  termsUrl: null,
  acceptableUseUrl: null,
}

describe('buildPublicConfig (pure)', () => {
  test('login-page extras: links pass through only as http(s) URLs, and open signup is reported', () => {
    const base = { googleEnabled: true, oidcName: null, hasSuperadmin: true, bootstrapTokenSet: false }
    expect(
      buildPublicConfig({
        ...base,
        openSignup: true,
        privacyUrl: ' https://example.com/privacy ',
        termsUrl: 'https://example.com/terms',
        acceptableUseUrl: 'https://example.com/aup',
      }),
    ).toMatchObject({
      openSignup: true,
      privacyUrl: 'https://example.com/privacy',
      termsUrl: 'https://example.com/terms',
      acceptableUseUrl: 'https://example.com/aup',
    })
    // These end up in an href, so a scheme that can run script (or plain junk) is dropped.
    expect(
      buildPublicConfig({ ...base, privacyUrl: 'javascript:alert(1)', termsUrl: 'not a url', acceptableUseUrl: '' }),
    ).toMatchObject(NO_EXTRAS)
  })

  test('config-shape: bootstrapAvailable iff token set AND no superadmin; googleEnabled + oidcName passthrough', () => {
    expect(
      buildPublicConfig({
        googleEnabled: true,
        oidcName: null,
        oidcAutoRedirect: false,
        hasSuperadmin: false,
        bootstrapTokenSet: true,
      }),
    ).toEqual({
      googleEnabled: true,
      oidcName: null,
      oidcAutoRedirect: false,
      bootstrapAvailable: true,
      ...NO_EXTRAS,
    })
    expect(
      buildPublicConfig({
        googleEnabled: false,
        oidcName: 'Okta',
        oidcAutoRedirect: true,
        hasSuperadmin: true,
        bootstrapTokenSet: true,
      }),
    ).toEqual({
      googleEnabled: false,
      oidcName: 'Okta',
      oidcAutoRedirect: true,
      bootstrapAvailable: false,
      ...NO_EXTRAS,
    })
    expect(
      buildPublicConfig({
        googleEnabled: false,
        oidcName: null,
        oidcAutoRedirect: false,
        hasSuperadmin: false,
        bootstrapTokenSet: false,
      }),
    ).toEqual({
      googleEnabled: false,
      oidcName: null,
      oidcAutoRedirect: false,
      bootstrapAvailable: false,
      ...NO_EXTRAS,
    })
  })

  test('config-shape: googleEnabled true only when BOTH client id+secret set', () => {
    const env = (o: Partial<AppEnv['Bindings']>) => o as AppEnv['Bindings']
    expect(isGoogleEnabled(env({ GOOGLE_CLIENT_ID: 'a', GOOGLE_CLIENT_SECRET: 'b' }))).toBe(true)
    expect(isGoogleEnabled(env({ GOOGLE_CLIENT_ID: 'a' }))).toBe(false)
    expect(isGoogleEnabled(env({ GOOGLE_CLIENT_SECRET: 'b' }))).toBe(false)
    expect(isGoogleEnabled(env({}))).toBe(false)
  })
})
