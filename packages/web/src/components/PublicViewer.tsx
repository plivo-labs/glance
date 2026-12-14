import { useMemo, useRef, useState } from 'react'
import { Link, useLocation } from 'react-router'
import { isAudioFile } from '@/lib/audio'
import { encodePathSegments } from '@/lib/paths'
import type { ViewerSite } from '@/lib/types'
import { AudioView } from '@/components/AudioView'
import { BrandMark, Spinner } from '@/components/states'
import { Button } from '@/components/ui/button'
import { VisibilityBadge } from '@/components/visibility'

// What a signed-out visitor gets for a `public` page: the page itself, its title, and a way to
// sign in. Deliberately its own small component, not the full viewer with things switched off —
// comments, sharing, forking, summaries, search and the recents sidebar all assume an account, and
// none of their requests would be answered here.
export function PublicViewer({
  site,
  sitePath,
  entryPath,
}: {
  site: ViewerSite
  sitePath: string
  entryPath: string | null
}) {
  const location = useLocation()
  const audioRef = useRef<HTMLAudioElement>(null)
  const [loaded, setLoaded] = useState(false)
  const isAudio = entryPath !== null && isAudioFile(entryPath)
  // contentUrl always ends in `/`; the in-site path is appended so relative links keep resolving.
  const src = useMemo(() => site.contentUrl + encodePathSegments(sitePath), [site.contentUrl, sitePath])
  const audioSrc = useMemo(() => site.contentUrl + encodePathSegments(entryPath ?? ''), [site.contentUrl, entryPath])
  const next = encodeURIComponent(location.pathname + location.search)

  return (
    <div className="fixed inset-0 flex flex-col bg-background">
      <header className="flex h-12 shrink-0 items-center gap-2 border-b bg-background px-3 md:gap-3">
        <Link to="/" className="flex shrink-0 items-center gap-2 font-display font-semibold text-sm tracking-[-0.02em]">
          <BrandMark />
          glance
        </Link>
        <span className="min-w-0 flex-1 truncate text-sm">{site.title ?? site.siteSlug}</span>
        <VisibilityBadge value={site.visibility} className="hidden shrink-0 sm:inline-flex" />
        <Button asChild size="sm" variant="outline">
          <Link to={`/login?next=${next}`}>Sign in</Link>
        </Button>
      </header>
      <div className="relative min-h-0 flex-1 bg-surface">
        {isAudio ? (
          <AudioView src={audioSrc} fileName={(entryPath ?? '').split('/').pop() ?? ''} audioRef={audioRef} />
        ) : (
          <iframe
            // Same white canvas and sandbox as the signed-in viewer (see routes/viewer.tsx), minus
            // the microphone: that is only ever used to record a comment.
            className="size-full border-0 bg-white"
            style={{ colorScheme: 'light' }}
            src={src}
            title={site.title ?? site.siteSlug}
            onLoad={() => setLoaded(true)}
            sandbox="allow-scripts allow-same-origin allow-popups allow-popups-to-escape-sandbox allow-forms allow-top-navigation-by-user-activation allow-modals"
          />
        )}
        {!isAudio && !loaded && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 bg-background text-muted-foreground">
            <Spinner className="size-6" />
            <span className="text-sm">Loading…</span>
          </div>
        )}
      </div>
    </div>
  )
}
