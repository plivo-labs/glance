import { useSyncExternalStore } from 'react'

// A yes/no fact about this DEPLOY (not about the user or the page) that arrives with the signed-in
// user and is read by leaf components on routes with different loaders: the shell and the viewer
// each fetch `me` themselves, so it lives in a tiny store instead of one route's loader data.
// `initial` is what every reader sees until a `me` says otherwise; the server enforces the rule
// either way, so the value here only decides what the UI offers.
export interface DeployFact {
  readonly initial: boolean
  get(): boolean
  set(next: boolean): void
  subscribe(notify: () => void): () => void
}

export function deployFact(initial: boolean): DeployFact {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    initial,
    get: () => value,
    set(next) {
      if (next === value) return
      value = next
      for (const notify of listeners) notify()
    },
    subscribe(notify) {
      listeners.add(notify)
      return () => listeners.delete(notify)
    },
  }
}

/** Subscribe a component to a deploy fact. */
export function useDeployFact(fact: DeployFact): boolean {
  return useSyncExternalStore(fact.subscribe, fact.get, () => fact.initial)
}
