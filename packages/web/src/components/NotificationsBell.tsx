import { Bell } from 'lucide-react'
import { Suspense, useEffect, useState } from 'react'
import { Await, useNavigate } from 'react-router'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { Button } from '@/components/ui/button'
import { UserAvatar } from '@/components/UserAvatar'
import { ApiError } from '@/lib/api'
import { notificationHref } from '@/lib/mentions'
import {
  accessRequests,
  type Notification,
  type NotificationList,
  notificationLabel,
  notifications,
} from '@/lib/notifications'
import { useOpenSignup } from '@/lib/openSignup'
import { timeAgo } from '@/lib/time'
import { cn } from '@/lib/utils'

// Header bell + unread badge. The root loader's DEFERRED promise seeds the FIRST paint (via <Await>,
// no mount-fetch flash); from there the Bell OWNS its data in local state — a self-contained 60s
// poll and optimistic mark-read keep it fresh. No router revalidation, so nothing else (the
// dashboard's heavy feeds) re-fetches on the Bell's account. Lives only on shell pages — the viewer
// route is outside AppShell, so a notification click navigates INTO the viewer.
export function NotificationsBell({ notifications: promise }: { notifications: Promise<NotificationList> }) {
  return (
    <Suspense fallback={<BellButton unread={0} />}>
      <Await resolve={promise} errorElement={<BellButton unread={0} />}>
        {(data: NotificationList) => <BellMenu initial={data} />}
      </Await>
    </Suspense>
  )
}

function BellButton({ unread, ...props }: { unread: number } & React.ComponentProps<typeof Button>) {
  return (
    <Button variant="ghost" size="icon" className="relative" aria-label="Notifications" {...props}>
      <Bell className="size-4" />
      {unread > 0 && (
        <span className="-right-0.5 -top-0.5 absolute flex min-w-4 items-center justify-center rounded-full bg-brand px-1 font-mono font-semibold text-[10px] text-brand-foreground leading-4">
          {unread > 9 ? '9+' : unread}
        </span>
      )}
    </Button>
  )
}

function BellMenu({ initial }: { initial: NotificationList }) {
  const navigate = useNavigate()
  const [data, setData] = useState(initial)

  // Self-contained 60s freshness: poll the list into local state. Nothing else re-fetches (the Bell
  // is the only consumer). The root loader's promise is stable for the shell's lifetime, so seeding
  // `initial` once is correct — this poll is what keeps it current.
  useEffect(() => {
    const id = window.setInterval(() => {
      void notifications.list().then(setData, () => {})
    }, 60_000)
    return () => window.clearInterval(id)
  }, [])

  // Opening the bell marks everything read (decision #6): optimistic local flip, then persist.
  function onOpenChange(open: boolean) {
    if (open && data.unreadCount > 0) {
      setData((d) => ({ items: d.items.map((n) => ({ ...n, read: true })), unreadCount: 0 }))
      void notifications.markRead().catch(() => {})
    }
  }

  // Open a notification: optimistic read + persist, then deep-link into the viewer's review rail.
  function openItem(n: Notification) {
    setData((d) => ({
      items: d.items.map((x) => (x.id === n.id ? { ...x, read: true } : x)),
      unreadCount: n.read ? d.unreadCount : Math.max(0, d.unreadCount - 1),
    }))
    void notifications.markRead([n.id]).catch(() => {})
    navigate(notificationHref(n))
  }

  // Keep an approval in the Bell's own state so reopening the menu shows it resolved, not the buttons.
  function resolve(id: string, snippet: string) {
    setData((d) => ({ ...d, items: d.items.map((x) => (x.id === id ? { ...x, snippet } : x)) }))
  }

  return (
    <DropdownMenu onOpenChange={onOpenChange}>
      <DropdownMenuTrigger asChild>
        <BellButton unread={data.unreadCount} />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" className="w-80 p-0">
        <div className="border-b px-3 py-2 font-medium text-sm">Notifications</div>
        {data.items.length === 0 ? (
          <p className="px-3 py-6 text-center text-muted-foreground text-sm">You're all caught up.</p>
        ) : (
          <ul className="max-h-96 overflow-y-auto py-1">
            {data.items.map((n) => {
              const label = notificationLabel(n)
              return (
                <li key={n.id}>
                  <button
                    type="button"
                    onClick={() => openItem(n)}
                    className={cn(
                      'flex w-full items-start gap-2 px-3 py-2 text-left text-sm hover:bg-accent',
                      !n.read && 'bg-brand/5',
                    )}
                  >
                    <span className={cn('mt-1.5 size-1.5 shrink-0 rounded-full', n.read ? 'bg-transparent' : 'bg-brand')} />
                    <UserAvatar userId={n.actorId} name={n.actorName} className="mt-0.5 size-6" />
                    <span className="min-w-0 flex-1">
                      <span className="block truncate">
                        <span className="font-medium">{label.actor}</span> {label.verb}
                      </span>
                      {n.snippet && n.type !== 'access_request' && <span className="block truncate text-muted-foreground text-xs">{n.snippet}</span>}
                      <span className="block text-muted-foreground text-xs">
                        {n.siteLabel ?? 'a site'} · {timeAgo(n.createdAt)}
                      </span>
                    </span>
                  </button>
                  {n.type === 'access_request' && n.actorId && (
                    <AccessRequestActions request={n} actorName={label.actor} onResolved={resolve} />
                  )}
                </li>
              )
            })}
          </ul>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// Siblings of the item button (no nested buttons). Once approved (snippet set server-side) only the
// outcome shows.
export function AccessRequestActions({
  request,
  actorName,
  onResolved,
}: { request: Notification; actorName: string; onResolved: (id: string, snippet: string) => void }) {
  const [state, setState] = useState<'idle' | 'busy' | 'confirm-team' | 'failed' | 'handled'>('idle')
  const openSignup = useOpenSignup()
  if (request.snippet) {
    const done = request.snippet === 'team' ? 'Shared with team' : `Shared with ${actorName}`
    return <p className="px-3 pb-2 pl-11 text-muted-foreground text-xs">{done}</p>
  }
  // 409: approved elsewhere (another tab); retrying can never succeed.
  if (state === 'handled') return <p className="px-3 pb-2 pl-11 text-muted-foreground text-xs">Already handled</p>
  async function approve(mode: 'user' | 'team') {
    setState('busy')
    try {
      await accessRequests.approve(request.id, mode)
      onResolved(request.id, mode === 'team' ? 'team' : 'shared')
    } catch (err) {
      setState(err instanceof ApiError && err.status === 409 ? 'handled' : 'failed')
    }
  }
  const confirming = state === 'confirm-team'
  // 'Share with team' means everyone signed in: not offered where anyone can sign up.
  return (
    <div className="flex flex-wrap items-center gap-2 px-3 pb-2 pl-11">
      <Button size="sm" disabled={state === 'busy'} onClick={() => approve('user')}>
        Share with {actorName}
      </Button>
      {!openSignup && (
        <Button
          size="sm"
          variant={confirming ? 'destructive' : 'outline'}
          disabled={state === 'busy'}
          onClick={() => (confirming ? approve('team') : setState('confirm-team'))}
        >
          {confirming ? 'Confirm share with team' : 'Share with team'}
        </Button>
      )}
      {state === 'failed' && <span className="text-destructive text-xs">Couldn't share. Try again.</span>}
    </div>
  )
}
