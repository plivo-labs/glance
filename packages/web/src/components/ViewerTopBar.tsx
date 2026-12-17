import { useAiFeatures } from '@/lib/aiFeatures'
import { AlignLeft, ChartColumn, ChevronRight, Command, Download, FileCode, FileText, GitFork, History, Menu, MessageSquare, Share2, Sparkles, Star } from 'lucide-react'
import { type ReactNode, Suspense, lazy, useEffect, useState } from 'react'
import { Link } from 'react-router'
import { toast } from 'sonner'
import { useStar } from '@/hooks/useStar'
import { api } from '@/lib/api'
import { DOWNLOAD_FORMATS, type DownloadFormat, shortcutLabel } from '@/lib/download'
import type { ViewerSite, Visibility } from '@/lib/types'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ForkDialog } from '@/components/ForkDialog'
import { ThemeMenu, patchTheme } from '@/components/theme-select'
import { VISIBILITY_META, VisibilityBadge, VisibilityMenu } from '@/components/visibility'
import { BrandMark, ByPlivo, Spinner } from '@/components/states'

// Lazy: all three open only from the menu. A static import puts their chunks in the viewer route's
// import graph, so the iframe cannot mount until they download.
const SummarySheet = lazy(() => import('@/components/SummarySheet').then((m) => ({ default: m.SummarySheet })))
const ShareDialog = lazy(() => import('@/components/ShareDialog').then((m) => ({ default: m.ShareDialog })))
const InsightsSheet = lazy(() => import('@/components/InsightsSheet').then((m) => ({ default: m.InsightsSheet })))

// The persistent top chrome for the viewer: brand (→ dashboard) + a breadcrumb, then one action
// row — Star, Comments, hamburger. Replaces the old floating PreviewToolbar dock.
//
// C2b: "review mode" is gone — Comments is a plain TOGGLE for the rail panel, always present (an
// open-count badge rides along), and there is no separate Done button; the rail's own ✕ closes it
// too. Commenting is unconditional elsewhere (viewer.tsx) — the rail is just a
// panel you open and close, not a gate on any of that.
//
// Star, Comments and Download (an icon, like Star; a menu of PDF / Markdown / plain text, document
// sites only) earn a permanent slot from `sm` up. On a phone the owner row (name, visibility picker, theme)
// leaves no room for a fourth icon, so Download moves into the hamburger menu there. Recently opened
// / Search / Fork / TL;DR / Share always live in the hamburger menu. Those menu items are driven from shared state
// (ForkDialog, SummarySheet, ShareDialog) held here, so the menu item and the sheet/dialog it
// opens are one action.
const DOWNLOAD_NOT_READY = 'Download is available once the page has loaded'

const FORMAT_ICON: Record<DownloadFormat, ReactNode> = {
  pdf: <FileText />,
  md: <FileCode />,
  txt: <AlignLeft />,
}

export function ViewerTopBar({
  site,
  sitePath,
  railOpen,
  commentCount,
  onToggleRail,
  onToggleSidebar,
  onSearch,
  onDownload,
  downloadReady = true,
  downloading = false,
  downloadMenuOpen,
  onDownloadMenuOpenChange,
  viewTheme,
  onViewTheme,
}: {
  site: ViewerSite
  sitePath: string
  railOpen: boolean
  commentCount: number
  onToggleRail: () => void
  onToggleSidebar: () => void
  onSearch: () => void
  // Downloads the page in a format (document sites only — absent hides the control).
  onDownload?: (format: DownloadFormat) => void
  // False while the frame has not announced itself (still loading, or a file with no annotate
  // client — a PDF, image or text file): nothing there could answer a text export or say which file
  // to render, so the control is disabled rather than doing nothing.
  downloadReady?: boolean
  // One download at a time: the trigger shows a spinner (and stays focusable) and the items are disabled meanwhile.
  downloading?: boolean
  // Controlled so the ⌘⇧S shortcut (held by the viewer) can open the menu; omit both to leave it uncontrolled.
  downloadMenuOpen?: boolean
  onDownloadMenuOpenChange?: (open: boolean) => void
  // Viewer-LOCAL theme override (non-owners): current value + setter. Client-side only — the
  // viewer posts glance:theme into the frame; nothing is written server-side.
  viewTheme?: string | null
  onViewTheme?: (slug: string | null) => void
}) {
  const [summaryOpen, setSummaryOpen] = useState(false)
  const aiFeatures = useAiFeatures()
  const [shareOpen, setShareOpen] = useState(false)
  const [insightsOpen, setInsightsOpen] = useState(false)
  const [forkOpen, setForkOpen] = useState(false)
  // Always controlled inside, so the "not ready yet" rule holds whether or not the viewer drives the menu.
  const [localMenuOpen, setLocalMenuOpen] = useState(false)
  const menuOpen = downloadMenuOpen ?? localMenuOpen
  const setMenuOpen = onDownloadMenuOpenChange ?? setLocalMenuOpen
  // The page stopped being ready with the menu open: close it for good, or it would pop open again when it is.
  useEffect(() => {
    if (!downloadReady) setMenuOpen(false)
  }, [downloadReady, setMenuOpen])
  // Star has a permanent slot in the row, so it is the one action with no menu-item twin.
  const { starred, toggle: toggleStar } = useStar(site)
  return (
    <header className="flex h-12 shrink-0 items-center gap-2 border-b bg-background px-3 md:gap-3">
      <Link
        to="/dashboard"
        className="flex shrink-0 items-center gap-2 font-display font-semibold text-sm tracking-[-0.02em]"
      >
        <BrandMark />
        <span className="flex items-baseline gap-1.5">
          glance
          {/* The breadcrumb needs the room on smaller screens; the byline yields first. */}
          <ByPlivo className="hidden lg:inline" />
        </span>
      </Link>

      <nav aria-label="Breadcrumb" className="flex min-w-0 items-center gap-1.5 text-muted-foreground text-sm">
        <ChevronRight className="size-3.5 shrink-0 opacity-40" />
        {/* The space slug is the first thing to go on a phone — the file being viewed matters more. */}
        <span className="hidden shrink-0 md:inline">{site.spaceSlug}</span>
        <span className="hidden opacity-40 md:inline">/</span>
        <span className={cn('truncate', !sitePath && 'text-foreground')}>{site.title ?? site.siteSlug}</span>
        {sitePath && (
          <>
            <span className="opacity-40">/</span>
            <span className="truncate text-foreground">{sitePath}</span>
          </>
        )}
      </nav>

      {/* Right after the name, so "what site is this — private / members / team" is answered
          without opening a dialog. The owner gets the live picker; everyone else a read-only chip. */}
      {site.isOwner ? <ViewerVisibility site={site} /> : <VisibilityBadge value={site.visibility} className="shrink-0" />}

      {/* Design theme: the owner gets a live switcher (hidden on phones — visibility wins the
          space); a re-skin needs a reload since the theme is injected server-side at serve time. */}
      <span className="hidden shrink-0 sm:inline-flex">
        {site.isOwner ? (
          <ViewerTheme site={site} />
        ) : onViewTheme ? (
          // Non-owners re-skin only their OWN view: the choice never touches the server — the
          // parent posts glance:theme into the frame and remembers it in localStorage. Absent
          // handler (audio sites: no document to theme) → no chip, like onPrint.
          <ThemeMenu
            trigger="chip"
            value={viewTheme ?? null}
            onChange={(t) => onViewTheme?.(t)}
            menuLabel="View in theme — just for you"
            defaultLabel="Site default"
            defaultHint="as the owner shipped it"
          />
        ) : null}
      </span>

      <div className="ml-auto flex shrink-0 items-center gap-2">
        <Button
          variant="ghost"
          size="icon"
          className="size-8"
          title={starred ? 'Remove star' : 'Star this page'}
          aria-label={starred ? 'Remove star' : 'Star this page'}
          aria-pressed={starred}
          onClick={() => void toggleStar()}
        >
          <Star className={starred ? 'fill-brand text-brand' : 'opacity-40'} />
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={onToggleRail}
          aria-pressed={railOpen}
          className={cn('gap-1.5', commentCount > 0 && 'text-brand-text')}
          title={commentCount > 0 ? `${commentCount} open comment${commentCount === 1 ? '' : 's'}` : 'Comments'}
        >
          <MessageSquare className="size-3.5" />
          Comments
          {commentCount > 0 && (
            <span className="flex h-4 min-w-4 items-center justify-center rounded-full bg-brand px-1 font-semibold text-[10px] text-brand-foreground leading-none tabular-nums">
              {commentCount > 9 ? '9+' : commentCount}
            </span>
          )}
        </Button>
        {onDownload && (
          <>
            {/* aria-disabled, not disabled: a disabled button is not focusable and (pointer-events-none)
                shows no tooltip, so nobody could learn why it is off. The menu just refuses to open. */}
            <DropdownMenu
              open={menuOpen && downloadReady}
              onOpenChange={(open) => {
                if (downloadReady || !open) setMenuOpen(open)
              }}
            >
              <DropdownMenuTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={cn('hidden size-8 sm:inline-flex', !downloadReady && 'opacity-50')}
                  aria-label="Download"
                  title={downloadReady ? `Download (${shortcutLabel()})` : DOWNLOAD_NOT_READY}
                  aria-busy={downloading}
                  aria-disabled={!downloadReady || undefined}
                  aria-describedby={downloadReady ? undefined : 'viewer-download-hint'}
                  data-testid="viewer-download-btn"
                >
                  {downloading ? <Spinner /> : <Download />}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-48">
                {DOWNLOAD_FORMATS.map(({ format, label, ext }) => (
                  <DropdownMenuItem key={format} disabled={downloading} data-testid={`viewer-download-${format}-item`} onSelect={() => onDownload(format)}>
                    {FORMAT_ICON[format]}
                    {label}
                    <span aria-hidden="true" className="ml-auto font-mono text-muted-foreground text-xs">
                      {ext}
                    </span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            {!downloadReady && (
              <span id="viewer-download-hint" className="sr-only">
                {DOWNLOAD_NOT_READY}
              </span>
            )}
          </>
        )}
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button variant="ghost" size="icon" className="size-8" aria-label="Menu">
              <Menu />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end" className="w-48">
            <DropdownMenuItem onSelect={onToggleSidebar}>
              <History />
              Recently opened
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={onSearch}>
              <Command />
              Search
            </DropdownMenuItem>
            {/* Fork is deliberately NOT gated on site.isOwner (unlike Share): anyone who can read a
                site can fork it, so a plain viewer gets this too. */}
            <DropdownMenuItem onSelect={() => setForkOpen(true)}>
              <GitFork />
              Fork
            </DropdownMenuItem>
            {aiFeatures && (
              <DropdownMenuItem onSelect={() => setSummaryOpen(true)}>
                <Sparkles />
                TL;DR
              </DropdownMenuItem>
            )}
            {onDownload &&
              DOWNLOAD_FORMATS.map(({ format, label }) => (
                <DropdownMenuItem
                  key={format}
                  className="sm:hidden"
                  disabled={!downloadReady || downloading}
                  data-testid={`viewer-download-menu-${format}-item`}
                  onSelect={() => onDownload(format)}
                >
                  {FORMAT_ICON[format]}
                  Download {label}
                </DropdownMenuItem>
              ))}
            {site.isOwner && (
              <DropdownMenuItem onSelect={() => setShareOpen(true)}>
                <Share2 />
                Share…
              </DropdownMenuItem>
            )}
            {site.isOwner && (
              <DropdownMenuItem onSelect={() => setInsightsOpen(true)}>
                <ChartColumn />
                Insights
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {/* All four render through a portal, so they can live inside the header without affecting
          layout. Controlled (no inline trigger) — their menu items drive this state. */}
      <ForkDialog site={site} open={forkOpen} onOpenChange={setForkOpen} />
      <Suspense fallback={null}>
        <SummarySheet
          spaceSlug={site.spaceSlug}
          siteSlug={site.siteSlug}
          open={summaryOpen}
          onOpenChange={setSummaryOpen}
        />
        {site.isOwner && (
          <ShareDialog
            spaceSlug={site.spaceSlug}
            siteSlug={site.siteSlug}
            title={site.title}
            open={shareOpen}
            onOpenChange={setShareOpen}
          />
        )}
        {site.isOwner && (
          <InsightsSheet
            spaceSlug={site.spaceSlug}
            siteSlug={site.siteSlug}
            open={insightsOpen}
            onOpenChange={setInsightsOpen}
          />
        )}
      </Suspense>
    </header>
  )
}

// Owner-only tier picker, same chip as the dashboard table. It holds its own value rather than
// revalidating: the viewer's loader also re-fires the comments prefetch, and a visibility PATCH is
// no reason to pay for that — the tier is the only thing that changed.
function ViewerVisibility({ site }: { site: ViewerSite }) {
  const [visibility, setVisibility] = useState(site.visibility)

  async function change(v: Visibility) {
    const prev = visibility
    setVisibility(v)
    try {
      await api.patch(`/api/sites/${site.spaceSlug}/${site.siteSlug}`, { visibility: v })
      toast.success('Visibility updated', { description: VISIBILITY_META[v].label })
    } catch (err) {
      setVisibility(prev)
      toast.error('Could not update visibility', { description: err instanceof Error ? err.message : undefined })
    }
  }

  return (
    <span className="shrink-0">
      <VisibilityMenu trigger="chip" value={visibility} onChange={change} />
    </span>
  )
}

// Owner-only theme switcher. The theme is injected into the served HTML by the content worker, so
// after a successful PATCH the page reloads — the iframe's annotate response is no-store and the
// themed etag never matches across a switch, so the reload always shows the new skin. (No local
// state: the reload repaints everything, and on failure the chip should keep showing the truth.)
function ViewerTheme({ site }: { site: ViewerSite }) {
  return (
    <ThemeMenu
      trigger="chip"
      value={site.theme}
      onChange={(t) =>
        void patchTheme(site.spaceSlug, site.siteSlug, t).then((ok) => {
          if (ok) window.location.reload()
        })
      }
    />
  )
}
