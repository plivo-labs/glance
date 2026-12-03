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

describe('accessRequests.shareWithUser — appends a viewer to the whole share set', () => {
  const realFetch = globalThis.fetch
  afterEach(() => {
    globalThis.fetch = realFetch
  })
  function stubShares(users: { id: string; role: string }[]) {
    const puts: unknown[] = []
    globalThis.fetch = ((_url: string, init?: RequestInit) => {
      if (init?.method === 'PUT') puts.push(JSON.parse(String(init.body)))
      const body = init?.method === 'PUT' ? { ok: true } : { userIds: users.map((u) => u.id), groupIds: ['g1'], users }
      return Promise.resolve(Response.json(body))
    }) as unknown as typeof fetch
    return puts
  }

  test('keeps existing users (and their roles) and groups, adds the requester as viewer', async () => {
    const puts = stubShares([{ id: 'ed', role: 'editor' }])
    await accessRequests.shareWithUser('sp/doc', 'req')
    expect(puts).toEqual([{ users: [{ id: 'ed', role: 'editor' }, { id: 'req', role: 'viewer' }], groupIds: ['g1'] }])
  })

  test('requester already shared → no PUT (their role is kept)', async () => {
    const puts = stubShares([{ id: 'req', role: 'editor' }])
    await accessRequests.shareWithUser('sp/doc', 'req')
    expect(puts).toEqual([])
  })
})
