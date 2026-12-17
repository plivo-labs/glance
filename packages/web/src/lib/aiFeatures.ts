import { deployFact, useDeployFact } from './deployFact'
import type { Me } from './types'

// Whether this deploy offers the AI features (see `Me.aiEnabled`): the TL;DR summary and "Ask"
// on a selection. On until a `me` says otherwise, which is also what an older server that never
// sends the field means.
const fact = deployFact(true)

/** Record the deploy's AI switch from a freshly fetched `me` (null when logged out). */
export function noteAiFeatures(me: Pick<Me, 'aiEnabled'> | null): void {
  fact.set(me?.aiEnabled !== false)
}

export function useAiFeatures(): boolean {
  return useDeployFact(fact)
}
