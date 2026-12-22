import { describe, expect, test } from 'bun:test'
import {
  HANDOFF_TTL_SECONDS,
  handoffClaims,
  handoffEligible,
  handoffSecret,
  handoffTarget,
  signHandoff,
  verifyHandoff,
} from './cli-handoff'

const SHARED_SECRET = 'a'.repeat(40)
const SOURCE = { APP_URL: 'https://public.example.com' }
const TARGET = 'https://team.example.com'
const NOW = 1_800_000_000

describe('handoffTarget', () => {
  const full = {
    ...SOURCE,
    CLI_HANDOFF_TO: TARGET,
    CLI_HANDOFF_DOMAIN: 'Example.com',
    CLI_HANDOFF_SECRET: SHARED_SECRET,
  }

  test('on when all three are set', () => {
    expect(handoffTarget(full)).toEqual({ to: TARGET, domain: 'example.com', secret: SHARED_SECRET })
  })

  test('off when any is missing, the secret is short, the domain is *, or the target is this instance', () => {
    expect(handoffTarget(SOURCE)).toBeNull()
    expect(handoffTarget({ ...full, CLI_HANDOFF_TO: '' })).toBeNull()
    expect(handoffTarget({ ...full, CLI_HANDOFF_DOMAIN: '' })).toBeNull()
    expect(handoffTarget({ ...full, CLI_HANDOFF_SECRET: 'short' })).toBeNull()
    expect(handoffTarget({ ...full, CLI_HANDOFF_DOMAIN: '*' })).toBeNull()
    expect(handoffTarget({ ...full, CLI_HANDOFF_TO: 'https://public.example.com/x' })).toBeNull()
  })

  test('the target must be https (http only for localhost)', () => {
    expect(handoffTarget({ ...full, CLI_HANDOFF_TO: 'http://team.example.com' })).toBeNull()
    expect(handoffTarget({ ...full, CLI_HANDOFF_TO: 'http://localhost:8827' })?.to).toBe('http://localhost:8827')
    expect(handoffTarget({ ...full, CLI_HANDOFF_TO: 'not a url' })).toBeNull()
  })

  test('handoffSecret: only a long enough secret', () => {
    expect(handoffSecret({ ...SOURCE, CLI_HANDOFF_SECRET: SHARED_SECRET })).toBe(SHARED_SECRET)
    expect(handoffSecret({ ...SOURCE, CLI_HANDOFF_SECRET: 'short' })).toBeNull()
    expect(handoffSecret(SOURCE)).toBeNull()
  })
})

describe('handoffEligible', () => {
  const proven = { email: 'Ada@Example.com', mailboxProven: true as const }

  test('a CLI login with a proven mailbox in the domain', () => {
    expect(handoffEligible('cli', proven, 'example.com')).toBe(true)
  })

  test('never an API key or a browser session', () => {
    expect(handoffEligible('key', proven, 'example.com')).toBe(false)
    expect(handoffEligible('session', proven, 'example.com')).toBe(false)
  })

  test('never without mailbox proof, or outside the domain', () => {
    expect(handoffEligible('cli', { email: 'ada@example.com' }, 'example.com')).toBe(false)
    expect(handoffEligible('cli', { email: 'ada@other.com', mailboxProven: true }, 'example.com')).toBe(false)
    expect(handoffEligible('cli', { email: 'ada@sub.example.com', mailboxProven: true }, 'example.com')).toBe(false)
  })
})

describe('signHandoff / verifyHandoff', () => {
  const claims = () => handoffClaims(SOURCE, TARGET, 'Ada@Example.com', NOW)

  test('round trip', async () => {
    const c = claims()
    const got = await verifyHandoff(SHARED_SECRET, await signHandoff(SHARED_SECRET, c), TARGET, NOW)
    expect(got).toEqual(c)
    expect(got?.email).toBe('ada@example.com')
    expect(got?.iss).toBe('https://public.example.com')
  })

  test('refuses another secret, another audience, expiry, and tampering', async () => {
    const token = await signHandoff(SHARED_SECRET, claims())
    expect(await verifyHandoff('b'.repeat(40), token, TARGET, NOW)).toBeNull()
    expect(await verifyHandoff(SHARED_SECRET, token, 'https://elsewhere.example.com', NOW)).toBeNull()
    expect(await verifyHandoff(SHARED_SECRET, token, TARGET, NOW + HANDOFF_TTL_SECONDS)).toBeNull()
    const [payload, sig] = token.split('.')
    const forged = btoa(JSON.stringify({ ...claims(), email: 'boss@example.com' }))
      .replace(/\+/g, '-')
      .replace(/\//g, '_')
      .replace(/=+$/, '')
    expect(await verifyHandoff(SHARED_SECRET, `${forged}.${sig}`, TARGET, NOW)).toBeNull()
    expect(await verifyHandoff(SHARED_SECRET, `${payload}.`, TARGET, NOW)).toBeNull()
    expect(await verifyHandoff(SHARED_SECRET, 'garbage', TARGET, NOW)).toBeNull()
    expect(await verifyHandoff(SHARED_SECRET, 'a.b.c', TARGET, NOW)).toBeNull()
  })

  test('refuses a pass that lives too long', async () => {
    const token = await signHandoff(SHARED_SECRET, { ...claims(), exp: NOW + 86_400 })
    expect(await verifyHandoff(SHARED_SECRET, token, TARGET, NOW)).toBeNull()
  })
})
