import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { ApiError } from './lib/api'
import { RootError } from './router'

const realFetch = globalThis.fetch

function renderError(path: string, status: number) {
  const router = createMemoryRouter(
    [
      {
        path: '/:space/:site/*',
        loader: () => {
          throw new ApiError(status, 'x')
        },
        Component: () => null,
        ErrorBoundary: RootError,
      },
    ],
    { initialEntries: [path] },
  )
  return render(<RouterProvider router={router} />)
}

afterEach(() => {
  globalThis.fetch = realFetch
  cleanup()
})

describe('RootError — Request access on a site 403', () => {
  test('POSTs the access request for the route site, then shows "Request sent" disabled', async () => {
    const calls: { url: string; method?: string }[] = []
    globalThis.fetch = ((url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method })
      return Promise.resolve(Response.json({ ok: true }))
    }) as unknown as typeof fetch
    renderError('/sp/doc', 403)
    fireEvent.click(await screen.findByRole('button', { name: 'Request access' }))
    const sent = await screen.findByRole('button', { name: 'Request sent' })
    expect(sent.hasAttribute('disabled')).toBe(true)
    expect(calls).toEqual([{ url: '/api/sites/sp/doc/access-request', method: 'POST' }])
  })

  test('a failed request shows an inline error and keeps the button', async () => {
    globalThis.fetch = (() => Promise.resolve(Response.json({ error: 'boom' }, { status: 500 }))) as unknown as typeof fetch
    renderError('/sp/doc', 403)
    fireEvent.click(await screen.findByRole('button', { name: 'Request access' }))
    expect(await screen.findByText("Couldn't send the request. Try again.")).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Request access' })).toBeTruthy()
  })

  test('no button on a 404', async () => {
    renderError('/sp/doc', 404)
    await screen.findByText('Not found')
    expect(screen.queryByRole('button', { name: 'Request access' })).toBeNull()
  })
})
