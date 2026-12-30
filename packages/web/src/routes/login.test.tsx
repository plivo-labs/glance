// Characterization tests for /login: which sign-in methods show for a deployment's config, where
// each one sends the browser (with ?next= preserved), first-run setup, and the loader's redirect
// for a visitor who is already signed in.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import type { PublicConfig } from '@/lib/types'
import { Component, loader } from './login'

const NONE: PublicConfig = { googleEnabled: false, oidcName: null, bootstrapAvailable: false }

// Sign-in buttons assign window.location.href; capture it instead of letting happy-dom navigate.
const realLocation = window.location
let assigned: string | null = null
beforeEach(() => {
  assigned = null
  Object.defineProperty(window, 'location', {
    configurable: true,
    value: {
      origin: 'https://glance.example.com',
      get href() {
        return assigned ?? 'https://glance.example.com/login'
      },
      set href(v: string) {
        assigned = v
      },
    },
  })
})
const realFetch = globalThis.fetch
afterEach(() => {
  Object.defineProperty(window, 'location', { configurable: true, value: realLocation })
  globalThis.fetch = realFetch
})

function renderLogin(config: PublicConfig, url = '/login') {
  const router = createMemoryRouter([{ path: '/login', Component, loader: () => config }], { initialEntries: [url] })
  render(<RouterProvider router={router} />)
}

function stubFetch(routes: Record<string, { status: number; json: unknown }>) {
  const calls: { method: string; url: string; body: unknown }[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    calls.push({ method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined })
    const r = routes[url] ?? { status: 404, json: { error: 'not found' } }
    return new Response(JSON.stringify(r.json), { status: r.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return calls
}

describe('login page', () => {
  test('Google only: one Google button that keeps ?next=', async () => {
    renderLogin({ ...NONE, googleEnabled: true }, '/login?next=%2Falice%2Freport')
    fireEvent.click(await screen.findByRole('button', { name: /Sign in with Google/ }))
    expect(assigned).toBe(`/api/auth/google?next=${encodeURIComponent('/alice/report')}`)
    expect(screen.getByText(/Approved Google Workspace accounts only/)).toBeDefined()
  })

  test('OIDC only: a button named after the provider', async () => {
    renderLogin({ ...NONE, oidcName: 'Okta' })
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Okta' }))
    expect(assigned).toBe('/api/auth/oidc')
    expect(!!screen.queryByRole('button', { name: /Google/ })).toBe(false)
    expect(screen.getByText(/Approved Okta accounts only/)).toBeDefined()
  })

  test('both providers: OIDC first, Google second, generic footer', async () => {
    renderLogin({ ...NONE, googleEnabled: true, oidcName: 'Okta' })
    const buttons = (await screen.findAllByRole('button', { name: /^Sign in with/ })).map((b) => b.textContent?.replace(/^Google/, ''))
    expect(buttons).toEqual(['Sign in with Okta', 'Sign in with Google'])
    expect(screen.getByText(/Approved work accounts only/)).toBeDefined()
  })

  test('nothing configured: tells the visitor to ask an admin', async () => {
    renderLogin(NONE)
    expect(await screen.findByText(/No sign-in method is configured yet/)).toBeDefined()
  })

  test('?error= shows the matching message', async () => {
    renderLogin({ ...NONE, googleEnabled: true }, '/login?error=denied')
    expect(await screen.findByText(/restricted to approved work accounts/)).toBeDefined()
  })

  test('unknown ?error= falls back to a generic message', async () => {
    renderLogin({ ...NONE, googleEnabled: true }, '/login?error=weird')
    expect(await screen.findByText('Sign-in error.')).toBeDefined()
  })

  test('first-run setup posts the token and lands on next', async () => {
    const calls = stubFetch({ '/api/auth/bootstrap': { status: 200, json: { ok: true } } })
    renderLogin({ ...NONE, bootstrapAvailable: true }, '/login?next=%2Fadmin')
    const submit = (await screen.findByRole('button', { name: 'Complete setup' })) as HTMLButtonElement
    expect(submit.disabled).toBe(true)
    fireEvent.change(screen.getByPlaceholderText('setup token'), { target: { value: 'tok-123' } })
    fireEvent.click(submit)
    await waitFor(() => expect(assigned).toBe('/admin'))
    expect(calls).toEqual([{ method: 'POST', url: '/api/auth/bootstrap', body: { token: 'tok-123' } }])
  })

  test('setup rejects an off-site next and goes to the dashboard instead', async () => {
    stubFetch({ '/api/auth/bootstrap': { status: 200, json: { ok: true } } })
    renderLogin({ ...NONE, bootstrapAvailable: true }, '/login?next=%2F%2Fevil.com')
    fireEvent.change(await screen.findByPlaceholderText('setup token'), { target: { value: 't' } })
    fireEvent.click(screen.getByRole('button', { name: 'Complete setup' }))
    await waitFor(() => expect(assigned).toBe('/dashboard'))
  })

  test('a wrong setup token shows why and stays on the page', async () => {
    stubFetch({ '/api/auth/bootstrap': { status: 401, json: { error: 'bad token' } } })
    renderLogin({ ...NONE, bootstrapAvailable: true })
    fireEvent.change(await screen.findByPlaceholderText('setup token'), { target: { value: 'nope' } })
    fireEvent.click(screen.getByRole('button', { name: 'Complete setup' }))
    expect(await screen.findByText('That setup token is incorrect.')).toBeDefined()
    expect(assigned).toBeNull()
  })
})

describe('login loader', () => {
  const req = (url: string) => ({ request: new Request(`https://glance.example.com${url}`), params: {} }) as never

  test('a signed-in visitor is redirected to a safe next', async () => {
    stubFetch({ '/api/auth/me': { status: 200, json: { id: 'u1' } } })
    const res = (await loader(req('/login?next=%2Falice%2Freport'))) as Response
    expect(res.headers.get('location')).toBe('/alice/report')
  })

  test('a signed-in visitor with an off-site next goes to the dashboard', async () => {
    stubFetch({ '/api/auth/me': { status: 200, json: { id: 'u1' } } })
    const res = (await loader(req('/login?next=https%3A%2F%2Fevil.com'))) as Response
    expect(res.headers.get('location')).toBe('/dashboard')
  })

  test('a signed-out visitor gets the public config', async () => {
    const config = { googleEnabled: true, oidcName: 'Okta', bootstrapAvailable: false }
    stubFetch({ '/api/auth/me': { status: 401, json: {} }, '/api/config': { status: 200, json: config } })
    expect(await loader(req('/login'))).toEqual(config)
  })

  test('if the config call fails, the page still renders with no methods', async () => {
    stubFetch({ '/api/auth/me': { status: 401, json: {} }, '/api/config': { status: 500, json: {} } })
    expect(await loader(req('/login'))).toEqual(NONE)
  })
})
