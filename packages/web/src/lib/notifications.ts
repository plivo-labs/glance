import { api } from '@/lib/api'
import type { Me, ShareSet } from '@/lib/types'
import type { WhatsNewList } from '@/lib/whatsNew'

// Web client for the notifications API. Mirrors the api NotificationView / listNotifications shape.
// The unread count rides the list response — no separate count endpoint (the root loader carries it).

export interface Notification {
  id: string
  type: 'mention' | 'comment' | 'share' | 'access_request'
  actorId: string | null
  actorName: string | null // display name (name ?? email); null once the actor is deleted
  siteLabel: string | null // "space/slug"
  filePath: string | null
  threadId: string | null
  commentId: string | null
  snippet: string | null
  read: boolean
  readAt: string | null
  createdAt: string
}

export function notificationLabel(n: Pick<Notification, 'type' | 'actorName'>): { actor: string; verb: string } {
  return {
    actor: n.actorName ?? 'Someone',
    verb:
      n.type === 'comment'
        ? 'commented'
        : n.type === 'share'
          ? 'shared a site with you'
          : n.type === 'access_request'
            ? 'requested access'
            : 'mentioned you',
  }
}

export interface NotificationList {
  items: Notification[]
  unreadCount: number
}

export const EMPTY_NOTIFICATIONS: NotificationList = { items: [], unreadCount: 0 }

// The root loader's data: identity (awaited) + DEFERRED promises the header widgets consume via
// <Await> — notifications (Bell/inbox) and whatsNew (Sparkles panel). Lives here (not in the entry
// file) so consumers don't import from main.tsx.
export type RootData = {
  user: Me | null
  notifications: Promise<NotificationList>
  whatsNew: Promise<WhatsNewList>
}

export const notifications = {
  list: () => api.get<NotificationList>('/api/notifications'),
  // Mark read: pass ids for specific rows (click-through), omit to mark ALL read (opening the bell).
  markRead: (ids?: string[]) => api.post<{ ok: true }>('/api/notifications/read', ids ? { ids } : {}),
}

// Access requests. `siteLabel` is "space/slug". The requester raises one from the 403 page; the owner
// answers from the bell by adding them as a viewer (PUT /shares replaces the whole set, so read it
// first and append) or by opening the site to the whole team.
export const accessRequests = {
  request: (siteLabel: string) => api.post<{ ok: true }>(`/api/sites/${siteLabel}/access-request`),
  shareWithUser: async (siteLabel: string, userId: string) => {
    const path = `/api/sites/${siteLabel}/shares`
    const current = await api.get<ShareSet>(path)
    if (current.users.some((u) => u.id === userId)) return
    await api.put(path, { users: [...current.users, { id: userId, role: 'viewer' }], groupIds: current.groupIds })
  },
  shareWithTeam: (siteLabel: string) => api.patch(`/api/sites/${siteLabel}`, { visibility: 'team' }),
}
