// Characterization tests for the owner's sites table (dashboard "Your sites"): each row action
// must hit the right endpoint with the right body. These are the calls the API contract tests
// cover from the other side, so a removal on either side shows up here.
import { afterEach, describe, expect, test } from 'bun:test'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { createMemoryRouter, RouterProvider } from 'react-router'
import type { SiteSummary } from '@/lib/types'
import { SitesTable } from './SitesTable'

const SITE: SiteSummary = {
  id: 'site-1',
  spaceSlug: 'alice',
  siteSlug: 'q3-report',
  title: 'Q3 report',
  visibility: 'private',
  status: 'active',
  url: 'https://glance.example.com/alice/q3-report',
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-02T00:00:00.000Z',
}

const OLDER: SiteSummary = {
  ...SITE,
  id: 'site-0',
  siteSlug: 'old-notes',
  title: 'Old notes',
  createdAt: '2026-01-01T00:00:00.000Z',
}

type Call = { method: string; url: string; body: unknown }

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function stubFetch(handler: (c: Call) => unknown = () => ({})) {
  const calls: Call[] = []
  globalThis.fetch = (async (url: string, init?: RequestInit) => {
    const c = { method: init?.method ?? 'GET', url, body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined }
    calls.push(c)
    return new Response(JSON.stringify(handler(c) ?? {}), { status: 200, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return calls
}

function renderTable(sites: SiteSummary[] = [SITE]) {
  let loads = 0
  const router = createMemoryRouter(
    [{ path: '/', element: <SitesTable sites={sites} />, loader: () => ++loads }],
    { initialEntries: ['/'] },
  )
  render(<RouterProvider router={router} />)
  return { loads: () => loads }
}

async function openRowMenu(row = 0) {
  const buttons = await screen.findAllByRole('button', { name: 'More actions' })
  fireEvent.pointerDown(buttons[row] as HTMLElement, { button: 0 })
}

const nonGet = (calls: Call[]) => calls.filter((c) => c.method !== 'GET')

describe('SitesTable', () => {
  test('renders a row per site, newest first, with name and URL', async () => {
    renderTable([OLDER, SITE])
    await screen.findByText('Q3 report')
    const names = screen.getAllByRole('row').map((r) => r.textContent ?? '')
    const iNew = names.findIndex((t) => t.includes('Q3 report'))
    const iOld = names.findIndex((t) => t.includes('Old notes'))
    expect(iNew).toBeGreaterThan(0)
    expect(iNew).toBeLessThan(iOld)
  })

  test('the row menu lists every owner action', async () => {
    renderTable()
    await openRowMenu()
    for (const name of [/Rename/, /Move/, /Share/, /Summarize/, /Copy link/, /Fork/, /Expiry/, /Delete/]) {
      expect(await screen.findByRole('menuitem', { name })).toBeDefined()
    }
  })

  test('Rename patches the title and revalidates', async () => {
    const calls = stubFetch()
    const { loads } = renderTable()
    await openRowMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: /Rename/ }))
    const dialog = await screen.findByRole('dialog')
    const input = within(dialog).getByLabelText('Title') as HTMLInputElement
    expect(input.value).toBe('Q3 report')
    fireEvent.change(input, { target: { value: 'Q3 final' } })
    fireEvent.click(within(dialog).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(loads()).toBe(2))
    expect(nonGet(calls)).toEqual([{ method: 'PATCH', url: '/api/sites/alice/q3-report', body: { title: 'Q3 final' } }])
  })

  test('Delete asks for confirmation, then deletes', async () => {
    const calls = stubFetch()
    const { loads } = renderTable()
    await openRowMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: /Delete/ }))
    const dialog = await screen.findByRole('alertdialog')
    expect(dialog.textContent).toContain('Delete alice/q3-report?')
    expect(nonGet(calls)).toHaveLength(0)
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete' }))
    await waitFor(() => expect(loads()).toBe(2))
    expect(nonGet(calls)).toEqual([{ method: 'DELETE', url: '/api/sites/alice/q3-report', body: undefined }])
  })

  test('Move lists other spaces and posts the destination', async () => {
    const calls = stubFetch((c) =>
      c.method === 'GET'
        ? [
            { id: 'sp-1', slug: 'alice', name: 'Alice', type: 'personal' },
            { id: 'sp-2', slug: 'platform', name: 'Platform', type: 'group' },
          ]
        : { url: 'https://glance.example.com/platform/q3-report' },
    )
    renderTable()
    await openRowMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: /Move/ }))
    const dialog = await screen.findByRole('dialog')
    await waitFor(() => expect(calls.some((c) => c.url === '/api/spaces/mine')).toBe(true))
    const moveBtn = within(dialog).getByRole('button', { name: 'Move' }) as HTMLButtonElement
    expect(moveBtn.disabled).toBe(true)
    const select = await within(dialog).findByRole('combobox')
    fireEvent.click(select)
    fireEvent.keyDown(select, { key: 'ArrowDown' })
    const options = await screen.findAllByRole('option')
    // The current space is filtered out: only Platform is a destination.
    expect(options.map((o) => o.textContent)).toEqual(['platform'])
    fireEvent.click(options[0] as HTMLElement)
    await waitFor(() => expect(moveBtn.disabled).toBe(false))
    fireEvent.click(moveBtn)
    await waitFor(() => expect(nonGet(calls)).toHaveLength(1))
    expect(nonGet(calls)[0]).toEqual({ method: 'POST', url: '/api/sites/alice/q3-report/move', body: { space: 'platform' } })
  })

  test('Move with no other space explains why', async () => {
    stubFetch(() => [{ id: 'sp-1', slug: 'alice', name: 'Alice', type: 'personal' }])
    renderTable()
    await openRowMenu()
    fireEvent.click(await screen.findByRole('menuitem', { name: /Move/ }))
    expect(await screen.findByText(/only in one space/)).toBeDefined()
  })

  test('an Expiry preset patches expires', async () => {
    const calls = stubFetch()
    const { loads } = renderTable()
    await openRowMenu()
    const sub = await screen.findByRole('menuitem', { name: /Expiry/ })
    fireEvent.keyDown(sub, { key: 'ArrowRight' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'In 7 days' }))
    await waitFor(() => expect(loads()).toBe(2))
    expect(nonGet(calls)).toEqual([{ method: 'PATCH', url: '/api/sites/alice/q3-report', body: { expires: '7d' } }])
  })

  test('the visibility chip patches visibility', async () => {
    const calls = stubFetch()
    renderTable()
    const chip = await screen.findByRole('button', { name: /Private/ })
    fireEvent.pointerDown(chip, { button: 0 })
    fireEvent.click(await screen.findByRole('menuitemradio', { name: /Team/ }))
    await waitFor(() => expect(nonGet(calls)).toHaveLength(1))
    expect(nonGet(calls)[0]).toEqual({ method: 'PATCH', url: '/api/sites/alice/q3-report', body: { visibility: 'team' } })
  })
})
