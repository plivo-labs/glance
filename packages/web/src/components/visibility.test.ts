import { describe, expect, test } from 'bun:test'
import { offeredVisibilities } from './visibility'

describe('offeredVisibilities', () => {
  test('a single-company deploy offers every tier', () => {
    expect(offeredVisibilities(false, 'private')).toEqual(['private', 'members', 'team'])
  })

  test('an open-signup deploy never offers team as something to switch to', () => {
    expect(offeredVisibilities(true, 'private')).toEqual(['private', 'members'])
    expect(offeredVisibilities(true, 'members')).toEqual(['private', 'members'])
  })

  test('a site already on team still shows its current value', () => {
    expect(offeredVisibilities(true, 'team')).toEqual(['private', 'members', 'team'])
  })

  test('public is offered only to an account that may publish publicly', () => {
    expect(offeredVisibilities(false, 'private')).not.toContain('public')
    expect(offeredVisibilities(true, 'private')).not.toContain('public')
    expect(offeredVisibilities(true, 'private', true)).toEqual(['private', 'members', 'public'])
    expect(offeredVisibilities(false, 'team', true)).toEqual(['private', 'members', 'team', 'public'])
  })

  test('a page already public still shows its current value to someone who could not set it', () => {
    expect(offeredVisibilities(true, 'public')).toEqual(['private', 'members', 'public'])
  })
})
