import { describe, expect, test } from 'bun:test'
import { deployFact } from './deployFact'

// The store behind useOpenSignup / useAiFeatures. The hooks themselves are one line over it.
describe('deployFact', () => {
  test('notifies subscribers only when the value actually changes', () => {
    const fact = deployFact(true)
    let calls = 0
    const unsubscribe = fact.subscribe(() => calls++)
    fact.set(true)
    expect(calls).toBe(0)
    fact.set(false)
    fact.set(false)
    expect(calls).toBe(1)
    unsubscribe()
    fact.set(true)
    expect(calls).toBe(1)
    expect(fact.get()).toBe(true)
  })
})
