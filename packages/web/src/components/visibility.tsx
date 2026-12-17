import { Building2, ChevronDown, Globe, Lock, type LucideIcon, Users } from 'lucide-react'
import { useState } from 'react'
import type { Visibility } from '@/lib/types'
import { useOpenSignup } from '@/lib/openSignup'
import { useCanPublishPublic } from '@/lib/publicSites'
import { ConfirmDialog } from '@/components/ConfirmDialog'
import { cn } from '@/lib/utils'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'

export const VISIBILITIES: Visibility[] = ['private', 'members', 'team', 'public']

/** The tiers a picker offers. An open-signup deploy has no company-wide tier, and `public` is for
 *  accounts the deploy lets publish that way; either is otherwise offered only when it is already
 *  the current value (never as something to switch TO). */
export function offeredVisibilities(openSignup: boolean, current: Visibility, canPublishPublic = false): Visibility[] {
  return VISIBILITIES.filter(
    (v) => v === current || (v === 'team' ? !openSignup : v === 'public' ? canPublishPublic : true),
  )
}

export const VISIBILITY_META: Record<Visibility, { label: string; hint: string; icon: LucideIcon; badge: string }> = {
  // Neutral tags: visibility is not a status, so it carries no hue — the icon and label do the
  // work, and the quieter ink marks the narrowest tier.
  private: { label: 'Private', hint: 'Only you', icon: Lock, badge: 'bg-secondary text-muted-foreground' },
  members: { label: 'Members', hint: 'This space only', icon: Users, badge: 'bg-secondary text-foreground/80' },
  team: { label: 'Team', hint: 'Everyone in your org', icon: Building2, badge: 'bg-secondary text-foreground/80' },
  public: { label: 'Public', hint: 'Anyone with the link', icon: Globe, badge: 'bg-secondary text-foreground/80' },
}

export function VisibilityBadge({ value, className }: { value: Visibility; className?: string }) {
  const m = VISIBILITY_META[value]
  const Icon = m.icon
  return (
    <span
      className={cn(
        'inline-flex items-center gap-1 rounded-sm px-2 py-0.5 font-mono text-label uppercase',
        m.badge,
        className,
      )}
    >
      <Icon className="size-3" />
      {m.label}
    </span>
  )
}

export function VisibilityMenu({
  value,
  onChange,
  disabled,
  trigger = 'button',
}: {
  value: Visibility
  onChange: (v: Visibility) => void
  disabled?: boolean
  // 'chip' renders the status badge itself as the trigger (for dense table rows); 'button' is
  // the standalone form-control look used on the deploy card.
  trigger?: 'button' | 'chip'
}) {
  const m = VISIBILITY_META[value]
  const Icon = m.icon
  const offered = offeredVisibilities(useOpenSignup(), value, useCanPublishPublic())
  // Going public is the one change that reaches people without an account, so it asks first.
  const [confirmPublic, setConfirmPublic] = useState(false)
  const choose = (v: Visibility) => (v === 'public' && value !== 'public' ? setConfirmPublic(true) : onChange(v))
  return (
    <>
      <ConfirmDialog
        open={confirmPublic}
        onOpenChange={setConfirmPublic}
        title="Make this page public?"
        description="Anyone with the link will be able to open it, without signing in. They can only view it. You can change this back at any time."
        confirmLabel="Make public"
        onConfirm={() => onChange('public')}
      />
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          {trigger === 'chip' ? (
            <button
              type="button"
              disabled={disabled}
              className={cn(
                'inline-flex items-center gap-1 rounded-sm px-2 py-0.5 font-mono text-label uppercase transition-colors hover:bg-accent disabled:opacity-50',
                m.badge,
              )}
            >
              <Icon className="size-3" />
              {m.label}
              <ChevronDown className="size-3 opacity-60" />
            </button>
          ) : (
            <Button variant="outline" size="sm" disabled={disabled} className="gap-1.5">
              <Icon className="size-3.5" />
              {m.label}
              <ChevronDown className="size-3.5 opacity-60" />
            </Button>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60">
          <DropdownMenuLabel>Who can see this</DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuRadioGroup value={value} onValueChange={(v) => choose(v as Visibility)}>
            {offered.map((v) => {
              const meta = VISIBILITY_META[v]
              const I = meta.icon
              return (
                <DropdownMenuRadioItem key={v} value={v} className="gap-2">
                  <I className="size-3.5 shrink-0" />
                  <span className="flex-1">{meta.label}</span>
                  <span className="text-xs text-muted-foreground">{meta.hint}</span>
                </DropdownMenuRadioItem>
              )
            })}
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  )
}
