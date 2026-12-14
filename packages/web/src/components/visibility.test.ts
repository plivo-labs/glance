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
})
