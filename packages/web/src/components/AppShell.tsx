import { useCallback, useState } from 'react'
import { Link, NavLink, Outlet, useLoaderData, useNavigation } from 'react-router'
import { Command, KeyRound, LogOut, Moon, Sun, SunMoon } from 'lucide-react'
import type { RootData } from '@/lib/notifications'
import { api } from '@/lib/api'
import { toggleTheme, useTheme } from '@/components/theme'
import { CommandPalette } from '@/components/CommandPalette'
import { GithubGlyph, REPO_URL } from '@/components/github'
import { HelpButton } from '@/components/HelpButton'
import { BrandMark, ByPlivo } from '@/components/states'
import { NotificationsBell } from '@/components/NotificationsBell'
import { WhatsNewButton } from '@/components/WhatsNewButton'
import { UserAvatar } from '@/components/UserAvatar'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { cn } from '@/lib/utils'

export function AppShell() {
  const { user, notifications, whatsNew } = useLoaderData() as RootData
  const nav = useNavigation()
  const theme = useTheme()
  const [cmdOpen, setCmdOpen] = useState(false)

  // ⌘K / Ctrl-K opens the palette. Listener attached in a ref callback that returns its
  // cleanup (React 19) — no useEffect.
  const bindHotkeys = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        setCmdOpen((o) => !o)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  async function signOut() {
    try {
      await api.post('/api/auth/logout')
    } finally {
      window.location.href = '/login'
    }
  }

  return (
    <div ref={bindHotkeys} className="pl-app-bg min-h-screen">
      <div
        className={cn(
          'fixed inset-x-0 top-0 z-50 h-0.5 bg-brand transition-opacity duration-300',
          nav.state !== 'idle' ? 'animate-pulse opacity-100' : 'opacity-0',
        )}
      />
      <header className="sticky top-0 z-40 border-b border-border/70 bg-background/80 backdrop-blur-md">
        <div className="mx-auto flex h-14 max-w-6xl items-center gap-3 px-4 sm:px-6">
          <Link
            to="/dashboard"
            className="flex items-center gap-2 font-display font-semibold text-[15px] tracking-[-0.02em]"
          >
            <BrandMark />
            <span className="flex items-baseline gap-1.5">
              glance
              <ByPlivo className="hidden sm:inline" />
            </span>
          </Link>
          {user && (
            <nav className="ml-2 hidden items-center gap-1 sm:flex">
              <NavItem to="/dashboard">Dashboard</NavItem>
              {user.role === 'superadmin' && <NavItem to="/admin">Admin</NavItem>}
            </nav>
          )}
          <div className="ml-auto flex items-center gap-1.5">
            {/* Reads as a search field, not a CTA: no blue convergence, just a firmer hairline. */}
            <Button
              variant="outline"
              size="sm"
              className="gap-2 font-sans text-muted-foreground text-sm normal-case tracking-normal hover:border-border-strong hover:bg-background hover:text-foreground"
              onClick={() => setCmdOpen(true)}
            >
              <Command className="size-3.5" />
              <span className="hidden sm:inline">Search</span>
              <kbd className="hidden rounded border bg-muted px-1.5 py-px font-mono text-[10px] text-muted-foreground sm:inline">
                ⌘K
              </kbd>
            </Button>
            <Button variant="ghost" size="icon" onClick={toggleTheme} aria-label="Toggle theme" title="Toggle theme">
              {theme === 'dark' ? <Moon className="size-4" /> : <Sun className="size-4" />}
            </Button>
            <Button variant="ghost" size="icon" asChild>
              <a href={REPO_URL} target="_blank" rel="noreferrer" aria-label="Glance on GitHub" title="Glance on GitHub">
                <GithubGlyph className="size-4" />
              </a>
            </Button>
            {user && <HelpButton />}
            {user && <WhatsNewButton whatsNew={whatsNew} />}
            {user && <NotificationsBell notifications={notifications} />}
            {user ? (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button variant="ghost" size="icon" className="rounded-full" aria-label="Account menu">
                    <UserAvatar
                      userId={user.id}
                      name={user.name}
                      email={user.email}
                      className="size-7"
                      fallbackClassName="text-xs"
                    />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-56">
                  <DropdownMenuLabel className="font-normal">
                    <div className="text-xs text-muted-foreground">Signed in as</div>
                    <div className="truncate font-medium">{user.email}</div>
                  </DropdownMenuLabel>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem onSelect={() => toggleTheme()}>
                    <SunMoon />
                    Toggle theme
                  </DropdownMenuItem>
                  <DropdownMenuItem asChild>
                    <Link to="/settings/keys">
                      <KeyRound />
                      API Keys
                    </Link>
                  </DropdownMenuItem>
                  <DropdownMenuItem
                    className="text-destructive focus:text-destructive"
                    onSelect={() => signOut()}
                  >
                    <LogOut />
                    Sign out
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : (
              <Button asChild size="sm">
                <Link to="/login">Sign in</Link>
              </Button>
            )}
          </div>
        </div>
      </header>
      <main className="mx-auto max-w-6xl px-4 py-8 sm:px-6">
        <Outlet />
      </main>
      <CommandPalette open={cmdOpen} onOpenChange={setCmdOpen} user={user} />
    </div>
  )
}

function NavItem({ to, children }: { to: string; children: React.ReactNode }) {
  return (
    <NavLink
      to={to}
      className={({ isActive }) =>
        cn(
          'rounded-md px-3 py-1.5 text-sm font-medium transition-colors',
          isActive ? 'bg-secondary text-foreground' : 'text-muted-foreground hover:bg-secondary hover:text-foreground',
        )
      }
    >
      {children}
    </NavLink>
  )
}
