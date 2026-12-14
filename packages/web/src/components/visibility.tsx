import { Building2, ChevronDown, Lock, type LucideIcon, Users } from 'lucide-react'
import type { Visibility } from '@/lib/types'
import { useOpenSignup } from '@/lib/openSignup'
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

export const VISIBILITIES: Visibility[] = ['private', 'members', 'team']

/** The tiers a picker offers. An open-signup deploy has no company-wide tier, so `team` is offered
 *  only when it is already the current value (never as something to switch TO). */
export function offeredVisibilities(openSignup: boolean, current: Visibility): Visibility[] {
  return openSignup ? VISIBILITIES.filter((v) => v !== 'team' || v === current) : VISIBILITIES
}

export const VISIBILITY_META: Record<
  Visibility,
  { label: string; hint: string; icon: LucideIcon; badge: string }
> = {
  // Neutral tags: visibility is not a status, so it carries no hue — the icon and label do the
  // work, and the quieter ink marks the narrowest tier.
  private: { label: 'Private', hint: 'Only you', icon: Lock, badge: 'bg-secondary text-muted-foreground' },
  members: { label: 'Members', hint: 'This space only', icon: Users, badge: 'bg-secondary text-foreground/80' },
  team: { label: 'Team', hint: 'Everyone in your org', icon: Building2, badge: 'bg-secondary text-foreground/80' },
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
  const offered = offeredVisibilities(useOpenSignup(), value)
  return (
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
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as Visibility)}>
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
  )
}
