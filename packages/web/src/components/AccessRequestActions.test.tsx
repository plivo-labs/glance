import { afterEach, describe, expect, test } from 'bun:test'
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import type { Notification } from '@/lib/notifications'
import { AccessRequestActions } from './NotificationsBell'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
  cleanup()
})

const request = (snippet: string | null): Notification => ({
  id: 'n1',
  type: 'access_request',
  actorId: 'req',
  actorName: 'Bea',
  siteLabel: 'sp/doc',
  filePath: null,
  threadId: null,
  commentId: null,
  snippet,
  read: true,
  readAt: null,
  createdAt: new Date().toISOString(),
})

function stubFetch(status = 200) {
  const calls: { url: string; body: unknown }[] = []
  globalThis.fetch = ((url: string, init?: RequestInit) => {
    calls.push({ url, body: JSON.parse(String(init?.body)) })
    return Promise.resolve(Response.json(status === 200 ? { ok: true } : { error: 'x' }, { status }))
  }) as unknown as typeof fetch
  return calls
}

describe('AccessRequestActions', () => {
  test('Share with <name> approves mode user and reports it resolved', async () => {
    const calls = stubFetch()
    const resolved: string[] = []
    render(<AccessRequestActions request={request(null)} actorName="Bea" onResolved={(id, s) => resolved.push(`${id}:${s}`)} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share with Bea' }))
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ url: '/api/sites/access-requests/n1/approve', body: { mode: 'user' } }])
    expect(resolved).toEqual(['n1:shared'])
  })

  test('Share with team needs a second, confirming click', async () => {
    const calls = stubFetch()
    render(<AccessRequestActions request={request(null)} actorName="Bea" onResolved={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share with team' }))
    expect(calls).toEqual([])
    fireEvent.click(screen.getByRole('button', { name: 'Confirm share with team' }))
    await new Promise((r) => setTimeout(r, 0))
    expect(calls).toEqual([{ url: '/api/sites/access-requests/n1/approve', body: { mode: 'team' } }])
  })

  test('a failed approve shows an inline error and keeps the buttons', async () => {
    stubFetch(500)
    render(<AccessRequestActions request={request(null)} actorName="Bea" onResolved={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share with Bea' }))
    expect(await screen.findByText("Couldn't share. Try again.")).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Share with Bea' })).toBeTruthy()
  })

  test('a 409 (approved in another tab) shows Already handled, no buttons', async () => {
    stubFetch(409)
    render(<AccessRequestActions request={request(null)} actorName="Bea" onResolved={() => {}} />)
    fireEvent.click(screen.getByRole('button', { name: 'Share with Bea' }))
    expect(await screen.findByText('Already handled')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })

  test('an approved request shows the outcome, no buttons', () => {
    render(<AccessRequestActions request={request('team')} actorName="Bea" onResolved={() => {}} />)
    expect(screen.getByText('Shared with team')).toBeTruthy()
    expect(screen.queryByRole('button')).toBeNull()
  })
})
