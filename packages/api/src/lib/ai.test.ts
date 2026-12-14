import { describe, expect, test } from 'bun:test'
import { aiBinding, isAiEnabled } from './ai'
import { summarizeDeps } from './summarize'

const AI = { run: async () => ({}) } as unknown as Ai

describe('ENABLE_AI_FEATURES', () => {
  test('unset keeps the AI features on, so an existing deploy is unchanged', () => {
    expect(isAiEnabled({})).toBe(true)
    expect(isAiEnabled({ ENABLE_AI_FEATURES: '' })).toBe(true)
    expect(isAiEnabled({ ENABLE_AI_FEATURES: '1' })).toBe(true)
    expect(isAiEnabled({ ENABLE_AI_FEATURES: 'true' })).toBe(true)
    expect(aiBinding({ AI })).toBe(AI)
  })

  test('0 / false / off / no switch them off, whatever the case or padding', () => {
    for (const value of ['0', 'false', 'off', 'no', ' FALSE ', 'Off']) {
      expect(isAiEnabled({ ENABLE_AI_FEATURES: value })).toBe(false)
    }
  })

  test('switched off, the binding is withheld even though it is bound', () => {
    expect(aiBinding({ AI, ENABLE_AI_FEATURES: '0' })).toBeUndefined()
    // Summaries and ask both take their binding from summarizeDeps.
    expect(summarizeDeps({ AI, ENABLE_AI_FEATURES: '0' }).ai).toBeUndefined()
    expect(summarizeDeps({ AI }).ai).toBe(AI)
  })

  test('switched on without a binding there is still nothing to call', () => {
    expect(aiBinding({ ENABLE_AI_FEATURES: '1' })).toBeUndefined()
  })
})
