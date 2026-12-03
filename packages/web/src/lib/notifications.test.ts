import { afterEach, describe, expect, test } from 'bun:test'
import { accessRequests, notificationLabel } from './notifications'

describe('W1 — notificationLabel: actor + verb for mention/comment', () => {
  test('mention → actor name and "mentioned you"', () => {
    expect(notificationLabel({ type: 'mention', actorName: 'Dev R' })).toEqual({
      actor: 'Dev R',
      verb: 'mentioned you',
    })
  })

  test('comment → actor name and "commented"', () => {
    expect(notificationLabel({ type: 'comment', actorName: 'Priya N' })).toEqual({
      actor: 'Priya N',
      verb: 'commented',
    })
  })

  test('share → actor name and "shared a site with you"', () => {
    expect(notificationLabel({ type: 'share', actorName: 'Priya N' })).toEqual({
      actor: 'Priya N',
      verb: 'shared a site with you',
    })
  })

  test('access_request → actor name and "requested access"', () => {
    expect(notificationLabel({ type: 'access_request', actorName: 'Bea' })).toEqual({ actor: 'Bea', verb: 'requested access' })
  })

  test('null actorName → "Someone" for both types', () => {
    expect(notificationLabel({ type: 'mention', actorName: null }).actor).toBe('Someone')
    expect(notificationLabel({ type: 'comment', actorName: null }).actor).toBe('Someone')
  })
})

describe('accessRequests — owner answers from the bell', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })
  const req = { siteId: 'site-1', siteLabel: 'sp/doc' }
  // A tiny stateful /api/sites/sp/doc backend: the live site id, a share set PUT replaces whole, and
  // the PATCH bodies. GET /shares yields a tick so two approvals can interleave if not serialized.
  function stubSite(users: { id: string; role: string }[], liveId = 'site-1') {
    const state = { users, patches: [] as unknown[], writes: 0 }
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (url === '/api/sites/sp/doc' && init?.method === 'PATCH') state.patches.push(body)
      if (url === '/api/sites/sp/doc') return Response.json({ id: liveId })
      if (init?.method === 'PUT') {
        state.users = body.users
        state.writes++
        return Response.json({ ok: true })
      }
      const snapshot = state.users
      await new Promise((r) => setTimeout(r, 5))
      return Response.json({ userIds: [], groupIds: ['g1'], users: snapshot })
    }) as unknown as typeof fetch
    return state
  }

  test('share with user keeps existing users (and roles), adds the requester as viewer', async () => {
    const state = stubSite([{ id: 'ed', role: 'editor' }])
    await accessRequests.shareWithUser(req, 'req')
    expect(state.users).toEqual([{ id: 'ed', role: 'editor' }, { id: 'req', role: 'viewer' }])
  })

  test('requester already shared → no PUT (their role is kept)', async () => {
    const state = stubSite([{ id: 'req', role: 'editor' }])
    await accessRequests.shareWithUser(req, 'req')
    expect(state.writes).toBe(0)
  })

  test('two approvals at once both land (no lost grant)', async () => {
    const state = stubSite([])
    await Promise.all([accessRequests.shareWithUser(req, 'a'), accessRequests.shareWithUser(req, 'b')])
    expect(state.users.map((u) => u.id)).toEqual(['a', 'b'])
  })

  test('share with team PATCHes visibility team', async () => {
    const state = stubSite([])
    await accessRequests.shareWithTeam(req)
    expect(state.patches).toEqual([{ visibility: 'team' }])
  })

  test('label now names another site → both actions refuse and write nothing', async () => {
    const state = stubSite([], 'other-site')
    await expect(accessRequests.shareWithUser(req, 'req')).rejects.toThrow()
    await expect(accessRequests.shareWithTeam(req)).rejects.toThrow()
    expect(state.writes).toBe(0)
    expect(state.patches).toEqual([])
  })
})
