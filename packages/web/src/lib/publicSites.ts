import { deployFact, useDeployFact } from './deployFact'
import type { Me } from './types'

// Whether this account may make a page `public` (see `Me.canPublishPublic`). False until a `me`
// says otherwise, which is also what a deploy without a public tier never says.
const fact = deployFact(false)
// Whether the deploy has a `public` tier at all (see `Me.publicSites`), whoever may publish to it.
const tier = deployFact(false)

/** Record the answer from a freshly fetched `me` (null when logged out). */
export function notePublicSites(me: Pick<Me, 'canPublishPublic' | 'publicSites'> | null): void {
  fact.set(me?.canPublishPublic === true)
  tier.set(me?.publicSites === true)
}

export function useCanPublishPublic(): boolean {
  return useDeployFact(fact)
}

export function useHasPublicSites(): boolean {
  return useDeployFact(tier)
}
