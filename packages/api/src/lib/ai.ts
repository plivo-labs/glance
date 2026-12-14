import { envText } from './env'
import type { Bindings } from '../types'

type AiEnv = Pick<Bindings, 'AI' | 'ENABLE_AI_FEATURES'>

const OFF = new Set(['0', 'false', 'off', 'no'])

/** Whether this deploy offers the AI features (summaries, ask, voice transcripts). On unless
 *  ENABLE_AI_FEATURES says otherwise, so a deploy that never set it behaves as before. */
export function isAiEnabled(env: Pick<Bindings, 'ENABLE_AI_FEATURES'>): boolean {
  return !OFF.has(envText(env.ENABLE_AI_FEATURES).toLowerCase())
}

/** The Workers AI binding the AI features may use, or undefined when they are switched off. Every
 *  AI call site already degrades on a missing binding (summary `unavailable`, ask 502, a voice
 *  comment keeping its placeholder body), so switching off is the same as not having one bound. */
export function aiBinding(env: AiEnv): Ai | undefined {
  return isAiEnabled(env) ? env.AI : undefined
}
