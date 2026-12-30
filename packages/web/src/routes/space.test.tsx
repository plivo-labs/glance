// Characterization tests for a space page (/:space): its sites, owner-only invite, and delete.
import { afterEach, describe, expect, test } from 'bun:test'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { ApiError } from '@/lib/api'
import type { SiteSummary, SpaceDetail } from '@/lib/types'
import { Component, loader } from './space'

const GROUP: SpaceDetail = {
  id: 'sp-2',
  slug: 'platform',
  name: 'Platform',
  type: 'group',
  memberCount: 3,
  isMember: true,
  isOwner: true,
  managed: false,
}

const SITE: SiteSummary & { isOwner: boolean } = {
  id: 'site-1',
  spaceSlug: 'platform',
  siteSlug: 'runbook',
  title: 'Runbook',
  visibility: 'members',
  status: 'active',
  url: 'https://glance.example.com/platform/runbook',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
  isOwner: false,
}

type Call = { method: string; url: string; body: unknown }
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function stubFetch(handler: (c: Call) => { status?: number; json: unknown }) {
  const calls: Call[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const c = { method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined }
    calls.push(c)
    const { status = 200, json } = handler(c)
    return new Response(JSON.stringify(json), { status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return calls
}

function renderSpace(space: SpaceDetail, sites = [SITE], role: 'member' | 'superadmin' = 'member') {
  const router = createMemoryRouter(
    [
      {
        id: 'root',
        path: '/',
        loader: () => ({ user: { id: 'u1', role } }),
        children: [
          { path: ':space', Component, loader: () => ({ space, sites }) },
          { path: 'dashboard', element: <div>dashboard page</div> },
        ],
      },
    ],
    { initialEntries: [`/${space.slug}`] },
  )
  render(<RouterProvider router={router} />)
  return router
}

describe('space page', () => {
  test('a group space shows its name, member count and sites', async () => {
    renderSpace(GROUP)
    expect(await screen.findByRole('heading', { name: 'Platform' })).toBeDefined()
    expect(screen.getByText('3 members')).toBeDefined()
    expect(screen.getByText('Runbook')).toBeDefined()
  })

  test('an empty space shows the empty state', async () => {
    renderSpace(GROUP, [])
    expect(await screen.findByText('No sites yet')).toBeDefined()
  })

  test('Invite and Delete are offered to the owner of a group space only', async () => {
    renderSpace({ ...GROUP, isOwner: false })
    await screen.findByRole('heading', { name: 'Platform' })
    expect(!!screen.queryByRole('button', { name: /Invite members/ })).toBe(false)
  })

  test('a personal space has no danger zone', async () => {
    renderSpace({ ...GROUP, type: 'personal', slug: 'alice', name: 'Alice' })
    await screen.findByRole('heading', { name: 'Alice' })
    expect(!!screen.queryByText('Danger zone')).toBe(false)
    expect(!!screen.queryByRole('button', { name: /Invite members/ })).toBe(false)
  })

  test('a managed space says members come from the sign-in provider, and only a superadmin may delete it', async () => {
    renderSpace({ ...GROUP, isOwner: false, managed: true })
    expect(await screen.findByText('Members come from your sign-in provider')).toBeDefined()
    expect(!!screen.queryByText('Danger zone')).toBe(false)
  })

  test('a superadmin sees the danger zone on a managed space', async () => {
    renderSpace({ ...GROUP, isOwner: false, managed: true }, [SITE], 'superadmin')
    expect(await screen.findByText('Danger zone')).toBeDefined()
  })

  test('Invite members posts one invite per picked person', async () => {
    const calls = stubFetch((c) =>
      c.method === 'GET'
        ? { json: [{ id: 'u2', name: 'Bob', email: 'bob@example.com' }] }
        : { json: { ok: true } },
    )
    renderSpace(GROUP)
    fireEvent.click(await screen.findByRole('button', { name: /Invite members/ }))
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(await within(dialog).findByText('Bob'))
    fireEvent.click(within(dialog).getByRole('button', { name: 'Invite' }))
    await waitFor(() => expect(calls.filter((c) => c.method === 'POST')).toHaveLength(1))
    expect(calls.find((c) => c.method === 'POST')).toEqual({
      method: 'POST',
      url: '/api/spaces/platform/members',
      body: { email: 'bob@example.com' },
    })
  })

  test('Delete space confirms, deletes and returns to the dashboard', async () => {
    const calls = stubFetch(() => ({ json: { ok: true } }))
    const router = renderSpace(GROUP)
    fireEvent.click(await screen.findByRole('button', { name: /Delete space/ }))
    const dialog = await screen.findByRole('alertdialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete space' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/dashboard'))
    expect(calls).toEqual([{ method: 'DELETE', url: '/api/spaces/platform', body: undefined }])
  })

  test('the loader fetches the space and its sites', async () => {
    const calls = stubFetch((c) => ({ json: c.url.endsWith('/sites') ? [SITE] : GROUP }))
    const data = await loader({ params: { space: 'platform' }, request: new Request('https://x/platform') } as never)
    expect(data).toEqual({ space: GROUP, sites: [SITE] })
    expect(calls.map((c) => c.url).sort()).toEqual(['/api/spaces/platform', '/api/spaces/platform/sites'])
  })

  test('the loader sends a signed-out visitor to login', async () => {
    stubFetch(() => ({ status: 401, json: { error: 'unauthorized' } }))
    const thrown = await loader({ params: { space: 'platform' }, request: new Request('https://x/platform') } as never).catch(
      (e: unknown) => e,
    )
    expect(thrown).not.toBeInstanceOf(ApiError)
    expect((thrown as Response).headers.get('location')).toContain('/login')
  })
})
