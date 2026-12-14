import { deployFact, useDeployFact } from './deployFact'
import type { Me } from './types'

// Whether this deploy lets anyone sign up (see `Me.openSignup`). False until a `me` says
// otherwise: every caller keeps the single-company behaviour by default.
const fact = deployFact(false)

/** Record the deploy mode from a freshly fetched `me` (null when logged out). */
export function noteOpenSignup(me: Pick<Me, 'openSignup'> | null): void {
  fact.set(me?.openSignup === true)
}

export function useOpenSignup(): boolean {
  return useDeployFact(fact)
}
