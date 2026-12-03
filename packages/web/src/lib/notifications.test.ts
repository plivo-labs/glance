import { describe, expect, test } from 'bun:test'
import { notificationLabel } from './notifications'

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
