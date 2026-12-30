// The dashboard's per-feed render brain. The route used to gate every tab on one Promise.all of
// all five feeds; now the component holds one slot per feed (pending/resolved/rejected) and this
// pure function derives the whole tab model from them, so each tab paints as its OWN feed settles.
// Everything decision-shaped lives here, unit-tested: which tabs exist (Shared pops in only once
// its feed resolves with rows), per-tab content (rows / skeleton / contained error),
// 401 → login signal, the ?tab= URL parse, and stability (same data in new slot identities must
// derive an identical model, so revalidation can't churn tabs or steal the active one).

import { ApiError } from './api'
import { slugify } from './slug'
import type { CommentFeedItem, SiteSummary, SpaceSummary, TeamUpload } from './types'

export type FeedSlot<T> =
  | { status: 'pending' }
  | { status: 'resolved'; data: T }
  | { status: 'rejected'; error: unknown }

export interface FeedSlots {
  sites: FeedSlot<SiteSummary[]>
  starred: FeedSlot<SiteSummary[]>
  shared: FeedSlot<SiteSummary[]>
  spaces: FeedSlot<SpaceSummary[]>
  team: FeedSlot<TeamUpload[]>
  comments: FeedSlot<CommentFeedItem[]>
}

export const TAB_IDS = ['sites', 'starred', 'shared', 'spaces', 'team', 'comments'] as const
export type TabId = (typeof TAB_IDS)[number]

/** Parse a ?tab= URL value: a known tab id passes through, anything else means 'sites'. */
export const tabFromParam = (value: string | null): TabId =>
  TAB_IDS.includes(value as TabId) ? (value as TabId) : 'sites'

export type TabContent<T> =
  | { kind: 'loading' }
  | { kind: 'rows'; rows: T }
  | { kind: 'error'; message: string }

// Discriminated on `id` so the component can switch and get the right row type per tab.
// Shared exists only when its feed resolved with rows, so it carries `rows` directly — a
// conditional tab being "loading" or "errored" is unrepresentable.
export type DashboardTab =
  | { id: 'sites'; label: 'Your sites'; count: number | null; content: TabContent<SiteSummary[]> }
  | { id: 'starred'; label: 'Starred'; count: number | null; content: TabContent<SiteSummary[]> }
  | { id: 'shared'; label: 'Shared with me'; count: number; rows: SiteSummary[] }
  | { id: 'spaces'; label: 'Your spaces'; count: number | null; content: TabContent<SpaceSummary[]> }
  | { id: 'team'; label: 'Team activity'; count: null; content: TabContent<TeamUpload[]> }
  | { id: 'comments'; label: 'Comments'; count: null; content: TabContent<CommentFeedItem[]> }

export interface FeedState {
  tabs: DashboardTab[]
  // `requestedTab` reconciled against the tabs that actually exist — e.g. Shared emptied or
  // errored away while active → fall back to Your sites so the panel never blanks (#38).
  activeTab: TabId
  // Any feed rejecting with a 401 means the session lapsed; the component redirects to login.
  unauthorized: boolean
  // ?tab= names a conditional tab whose feed has RESOLVED without producing it (last share
  // removed, deep link to a tab the user doesn't have). The component clears the param so the URL
  // matches reality — otherwise it's unreachable via the UI (re-clicking the already-active
  // fallback tab fires no onValueChange) and silently re-steals the view if the tab pops back.
  // A pending feed is a deep link still waiting for its tab; a rejected feed proves nothing.
  staleTab: boolean
}

const isUnauthorized = (slot: FeedSlot<unknown>): boolean =>
  slot.status === 'rejected' && slot.error instanceof ApiError && slot.error.status === 401

/** A rejected feed's user-facing message: the Error's own, else the fallback. */
export const errorMessage = (error: unknown, fallback: string): string =>
  error instanceof Error ? error.message : fallback

const contentOf = <T>(slot: FeedSlot<T>): TabContent<T> => {
  switch (slot.status) {
    case 'pending':
      return { kind: 'loading' }
    case 'resolved':
      return { kind: 'rows', rows: slot.data }
    case 'rejected':
      return { kind: 'error', message: errorMessage(slot.error, 'Something went wrong. Try refreshing.') }
  }
}

export function deriveFeedState(
  slots: FeedSlots,
  view: { requestedTab: TabId; openSignup?: boolean },
): FeedState {
  // The Spaces tab lists GROUP spaces only: the personal space is "Your sites".
  const groupSpaces: FeedSlot<SpaceSummary[]> =
    slots.spaces.status === 'resolved'
      ? { status: 'resolved', data: slots.spaces.data.filter((s) => s.type === 'group') }
      : slots.spaces

  // Sites, Starred, Spaces, Team and Comments always exist (a failed feed degrades to a contained
  // error INSIDE its tab). Shared exists only once its feed resolves with rows — no tab for an
  // empty or unknown feed, so it pops in on resolve and disappears if a revalidation empties it.
  const tabs: DashboardTab[] = [
    {
      id: 'sites',
      label: 'Your sites',
      count: slots.sites.status === 'resolved' ? slots.sites.data.length : null,
      content: contentOf(slots.sites),
    },
    // UNCONDITIONAL, unlike Shared below: the tab (and its empty state) is how someone
    // discovers stars before they have any, so it renders at zero stars and a failed feed
    // degrades to a contained error inside it rather than removing the tab — which also means a
    // ?tab=starred deep link can never go stale.
    {
      id: 'starred',
      label: 'Starred',
      count: slots.starred.status === 'resolved' ? slots.starred.data.length : null,
      content: contentOf(slots.starred),
    },
    ...(slots.shared.status === 'resolved' && slots.shared.data.length > 0
      ? [{ id: 'shared', label: 'Shared with me', count: slots.shared.data.length, rows: slots.shared.data } as const]
      : []),
    // UNCONDITIONAL, like Starred: with no group space yet, the tab's empty state is where
    // someone learns spaces exist and creates the first one.
    {
      id: 'spaces',
      label: 'Your spaces',
      count: groupSpaces.status === 'resolved' ? groupSpaces.data.length : null,
      content: contentOf(groupSpaces),
    },
    // No company-wide tier on an open-signup deploy, so no team feed to show a tab for.
    ...(view.openSignup ? [] : [{ id: 'team', label: 'Team activity', count: null, content: contentOf(slots.team) } as const]),
    { id: 'comments', label: 'Comments', count: null, content: contentOf(slots.comments) },
  ]

  const exists = tabs.some((t) => t.id === view.requestedTab)
  return {
    tabs,
    activeTab: exists ? view.requestedTab : 'sites',
    unauthorized: Object.values(slots).some(isUnauthorized),
    // An absent tab can only be Shared (or Team, on an open-signup deploy); it goes stale only
    // once its own feed RESOLVES without producing it. A rejected feed (transient 500, network blip, or the 401 that's about
    // to redirect to login) proves nothing about the tab's absence — erasing the ?tab= deep link
    // there would lose it across a refresh or the login round-trip.
    staleTab: !exists && slots[view.requestedTab].status === 'resolved',
  }
}

/** Hide a root file path when it only repeats the site identity. Nested paths remain useful
 *  context even when their basename matches the site slug. */
export function feedRowPath(item: { filePath: string; siteSlug: string }): string | null {
  if (item.filePath === 'index.html') return null
  if (item.filePath.includes('/')) return item.filePath
  const basename = item.filePath.replace(/\.[^.]*$/, '')
  return slugify(basename) === item.siteSlug ? null : item.filePath
}
