// Characterization tests for the dashboard route: the page a signed-in user lands on. They pin
// what the user sees and which API calls each action makes, so feature removals and refactors
// elsewhere can't silently break the main flow. The real loader (network) is bypassed: each test
// hands the component the feed promises directly, like settings-keys.test.tsx does.
import { afterEach, describe, expect, test } from 'bun:test'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import { ApiError } from '@/lib/api'
import type { CommentFeedItem, SiteSummary, SpaceSummary, TeamUpload } from '@/lib/types'
import { Component } from './dashboard'

type Feeds = {
  sites: SiteSummary[] | Error
  starred: SiteSummary[] | Error
  shared: SiteSummary[] | Error
  spaces: SpaceSummary[] | Error
  team: TeamUpload[] | Error
  comments: CommentFeedItem[] | Error
}

const settle = <T,>(v: T | Error): Promise<T> => {
  const p = v instanceof Error ? Promise.reject(v) : Promise.resolve(v)
  p.catch(() => {})
  return p
}

const SITE: SiteSummary = {
  id: 'site-1',
  spaceSlug: 'alice',
  siteSlug: 'q3-report',
  title: 'Q3 report',
  visibility: 'team',
  status: 'active',
  url: 'https://glance.example.com/alice/q3-report',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
}

const PERSONAL: SpaceSummary = { id: 'sp-1', slug: 'alice', name: 'Alice', type: 'personal' }
const GROUP: SpaceSummary = { id: 'sp-2', slug: 'platform', name: 'Platform', type: 'group' }

const EMPTY: Feeds = { sites: [], starred: [], shared: [], spaces: [PERSONAL], team: [], comments: [] }

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function stubFetch(handler: (method: string, url: string, body: unknown) => unknown) {
  const calls: { method: string; url: string; body: unknown }[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET'
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined
    calls.push({ method, url, body })
    return new Response(JSON.stringify(handler(method, url, body) ?? {}), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }) as unknown as typeof fetch
  return calls
}

function renderDashboard(feeds: Partial<Feeds> = {}, opts: { url?: string; hasUsedCli?: boolean } = {}) {
  const f = { ...EMPTY, ...feeds }
  const router = createMemoryRouter(
    [
      {
        id: 'root',
        path: '/',
        loader: () => ({ user: { id: 'u1', hasUsedCli: opts.hasUsedCli ?? false } }),
        children: [
          {
            path: 'dashboard',
            Component,
            loader: () => ({
              sites: settle(f.sites),
              starred: settle(f.starred),
              shared: settle(f.shared),
              spaces: settle(f.spaces),
              team: settle(f.team),
              comments: settle(f.comments),
            }),
          },
          { path: 'login', element: <div>login page</div> },
          { path: ':space', element: <div>space page</div> },
        ],
      },
    ],
    { initialEntries: [opts.url ?? '/dashboard'] },
  )
  render(<RouterProvider router={router} />)
  return router
}

const tab = (name: RegExp) => screen.findByRole('tab', { name })

describe('dashboard', () => {
  test('lists your sites under the default tab, with a count', async () => {
    renderDashboard({ sites: [SITE] })
    expect(await screen.findByText('Q3 report')).toBeDefined()
    expect((await tab(/Your sites/)).textContent).toContain('1')
    expect(screen.getByRole('heading', { name: 'Your work' })).toBeDefined()
  })

  test('no sites → the empty state with getting-started help', async () => {
    renderDashboard()
    expect(await screen.findByText('No sites yet')).toBeDefined()
  })

  test('Shared and Spaces tabs appear only when they have rows', async () => {
    renderDashboard()
    await tab(/Your sites/)
    expect(!!screen.queryByRole('tab', { name: /Shared with me/ })).toBe(false)
    expect(!!screen.queryByRole('tab', { name: /Your spaces/ })).toBe(false)
  })

  test('Shared with me shows rows shared with the user', async () => {
    renderDashboard({ shared: [{ ...SITE, id: 'sh', title: 'Shared deck', role: 'editor' }] }, { url: '/dashboard?tab=shared' })
    expect(await screen.findByText('Shared deck')).toBeDefined()
    expect((await tab(/Shared with me/)).getAttribute('aria-selected')).toBe('true')
  })

  test('Your spaces lists group spaces with links', async () => {
    renderDashboard({ spaces: [PERSONAL, GROUP] }, { url: '/dashboard?tab=spaces' })
    const link = (await screen.findByText('Platform')).closest('a')
    expect(link?.getAttribute('href')).toBe('/platform')
  })

  test('a lapsed session (401 on any feed) redirects to login with next=', async () => {
    const router = renderDashboard({ team: new ApiError(401, 'unauthorized') }, { url: '/dashboard?tab=team' })
    expect(await screen.findByText('login page')).toBeDefined()
    expect(router.state.location.search).toBe(`?next=${encodeURIComponent('/dashboard?tab=team')}`)
  })

  test('a failed feed degrades only its own tab', async () => {
    renderDashboard({ sites: [SITE], team: new ApiError(500, 'boom') })
    expect(await screen.findByText('Q3 report')).toBeDefined()
    fireEvent.mouseDown(await tab(/Team activity/))
    expect(await screen.findByText("Couldn't load team activity")).toBeDefined()
  })

  test('a failed spaces feed keeps the toolbar and shows an alert', async () => {
    renderDashboard({ spaces: new ApiError(500, 'db down') })
    const alert = await screen.findByRole('alert')
    expect(alert.textContent).toContain("Couldn't load your spaces")
    expect(screen.getByRole('button', { name: /New/ })).toBeDefined()
  })

  test('Team activity shows who shipped each site', async () => {
    const upload: TeamUpload = { ...SITE, uploaderId: 'u2', uploaderName: 'Bob', uploaderEmail: 'bob@example.com' }
    renderDashboard({ team: [upload] }, { url: '/dashboard?tab=team' })
    expect(await screen.findByText('Bob')).toBeDefined()
    expect(screen.getByText('Q3 report')).toBeDefined()
  })

  test('Comments tab links each item to its thread', async () => {
    const item: CommentFeedItem = {
      kind: 'mention',
      id: 'c1',
      snippet: 'can you check the totals?',
      actorId: 'u2',
      actorName: 'Bob',
      spaceSlug: 'alice',
      siteSlug: 'q3-report',
      siteTitle: 'Q3 report',
      filePath: 'index.html',
      threadId: 't1',
      threadStatus: 'open',
      createdAt: '2026-11-01T00:00:00.000Z',
      editedAt: null,
    }
    renderDashboard({ comments: [item] }, { url: '/dashboard?tab=comments' })
    const row = (await screen.findByText(/mentioned you/)).closest('a')
    expect(row?.textContent).toContain('can you check the totals?')
    expect(row?.getAttribute('href')).toContain('/alice/q3-report')
    expect(row?.getAttribute('href')).toContain('t1')
  })

  test('the agent setup card shows the install one-liner until the CLI is used', async () => {
    renderDashboard()
    expect(await screen.findByText('Give this to your agent')).toBeDefined()
    expect(screen.getAllByText(/\/api\/install \| sh/).length).toBeGreaterThan(0)
  })

  test('the agent setup card is hidden once the CLI has been used', async () => {
    renderDashboard({}, { hasUsedCli: true })
    await screen.findByText('No sites yet')
    expect(!!screen.queryByText('Give this to your agent')).toBe(false)
  })

  test('the New menu offers record, upload, create space and install', async () => {
    renderDashboard()
    fireEvent.pointerDown(await screen.findByRole('button', { name: /New/ }), { button: 0 })
    for (const name of [/Record audio/, /Upload files/, /Create space/, /Install the CLI/]) {
      expect(await screen.findByRole('menuitem', { name })).toBeDefined()
    }
  })

  test('?new=space opens Create a space; Create posts and navigates to the space', async () => {
    const calls = stubFetch(() => ({ slug: 'design' }))
    const router = renderDashboard({}, { url: '/dashboard?new=space' })
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('Create a space')).toBeDefined()
    fireEvent.change(within(dialog).getByLabelText('Slug'), { target: { value: 'Design' } })
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'Design team' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(router.state.location.pathname).toBe('/design'))
    expect(calls).toEqual([{ method: 'POST', url: '/api/spaces', body: { slug: 'design', name: 'Design team' } }])
  })

  test('Create space with empty fields makes no request', async () => {
    const calls = stubFetch(() => ({}))
    renderDashboard({}, { url: '/dashboard?new=space' })
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await new Promise((r) => setTimeout(r, 20))
    expect(calls).toHaveLength(0)
  })
})
