import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import type { LoaderFunctionArgs } from 'react-router'
import type { PublicConfig } from '@/lib/types'
import { loader } from './login'

const realFetch = globalThis.fetch
const realLocation = window.location
let replaced: string[] = []

const OKTA_ONLY: PublicConfig = {
  googleEnabled: false,
  oidcName: 'Okta',
  oidcAutoRedirect: true,
  bootstrapAvailable: false,
}

function serve(config: PublicConfig) {
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const path = String(input)
    if (path === '/api/auth/me') return Response.json({ error: 'unauthorized' }, { status: 401 })
    return Response.json(config)
  }) as typeof fetch
}

/** Runs the loader; a redirect to the provider never settles, so race it with the answer. */
async function run(query: string) {
  const request = new Request(`http://glance.test/login${query}`)
  return Promise.race([
    loader({ request } as LoaderFunctionArgs),
    new Promise((resolve) => setTimeout(() => resolve('pending'), 50)),
  ])
}

beforeEach(() => {
  replaced = []
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { ...realLocation, replace: (url: string) => replaced.push(url) },
  })
})

afterEach(() => {
  globalThis.fetch = realFetch
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
})

describe('login loader with OIDC_AUTO_REDIRECT', () => {
  test('sends the browser straight to the provider, keeping ?next=', async () => {
    serve(OKTA_ONLY)
    expect(await run('?next=%2Fspace%2Fteam')).toBe('pending')
    expect(replaced).toEqual(['/api/auth/oidc?next=%2Fspace%2Fteam'])
  })

  test('without ?next= the redirect carries no query', async () => {
    serve(OKTA_ONLY)
    await run('')
    expect(replaced).toEqual(['/api/auth/oidc'])
  })

  for (const flag of ['error=denied', 'signed_out=1', 'manual=1']) {
    test(`?${flag} keeps the login page, so a failed or signed-out login does not loop`, async () => {
      serve(OKTA_ONLY)
      expect(await run(`?${flag}`)).toEqual(OKTA_ONLY)
      expect(replaced).toEqual([])
    })
  }

  test('does not redirect when Google is also offered', async () => {
    serve({ ...OKTA_ONLY, googleEnabled: true })
    expect(await run('')).toMatchObject({ googleEnabled: true })
    expect(replaced).toEqual([])
  })

  test('does not redirect unless the deploy asked for it', async () => {
    serve({ ...OKTA_ONLY, oidcAutoRedirect: false })
    expect(await run('')).toMatchObject({ oidcName: 'Okta' })
    expect(replaced).toEqual([])
  })
})
