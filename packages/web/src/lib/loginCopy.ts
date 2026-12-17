import type { PublicConfig } from './types'

// The login page's copy that depends on how the deploy is configured (GET /api/config). Kept out
// of the route so it is plain data and functions.

const FEATURES = [
  {
    label: 'SSO for your domain',
    detail: 'Sign in with your work account — no new account, no shared password.',
  },
  {
    label: 'Drag-drop or CLI',
    detail: 'Drop a folder in the browser or run glance deploy. Same upload, same URL.',
  },
  {
    label: 'private · members · team',
    detail: 'Three visibility levels per site — from just you to everyone in your org.',
  },
  {
    label: '$0/month on Cloudflare',
    detail: 'Workers, R2, D1 and KV at the edge. No servers to patch, global by default.',
  },
]

// An open-signup deploy has no company behind it: anyone signs in, and there is no org-wide tier.
const OPEN_SIGNUP_FEATURES: Record<number, (typeof FEATURES)[number]> = {
  0: { label: 'Sign in and go', detail: 'Use the account you already have — nothing new to set up, no password to share.' },
  2: {
    label: 'private · members',
    detail: 'Private by default. A page is seen only by you and the people you share it with.',
  },
}

/** The pitch cells for this deploy: the open-signup ones replace the two that describe a company. */
export function loginFeatures(openSignup: boolean) {
  return openSignup ? FEATURES.map((f, i) => OPEN_SIGNUP_FEATURES[i] ?? f) : FEATURES
}

/** The line under the sign-in buttons saying who may sign in. */
export function accessNote(provider: string | null, openSignup: boolean): string {
  if (openSignup) return 'Any verified account · sessions expire after 24h'
  return provider ? `Approved ${provider} accounts only · sessions expire after 24h` : 'Sessions expire after 24h'
}

/** The policy links a deploy configured, in the order they are shown. */
export function legalLinks(config: Pick<PublicConfig, 'termsUrl' | 'acceptableUseUrl' | 'privacyUrl'>) {
  return [
    { label: 'Terms', href: config.termsUrl },
    { label: 'Acceptable use', href: config.acceptableUseUrl },
    { label: 'Privacy', href: config.privacyUrl },
  ].filter((l): l is { label: string; href: string } => typeof l.href === 'string' && l.href !== '')
}

/** What a refused sign-in is told. One company's deploy refuses accounts outside it. A deploy
 *  anyone can sign up to has no such rule, so there the wording blames nothing in particular: the
 *  usual cause is an email the provider has not verified, but a provider-side refusal lands here too. */
export function deniedMessage(openSignup: boolean): string {
  return openSignup
    ? "Couldn't sign you in with that account. Check that its email address is verified, then try again."
    : 'Wrong door — Glance is restricted to approved work accounts.'
}
