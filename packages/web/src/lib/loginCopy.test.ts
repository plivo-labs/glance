import { describe, expect, test } from 'bun:test'
import { accessNote, legalLinks, loginFeatures, deniedMessage } from './loginCopy'

describe('login copy', () => {
  test('a single-company deploy keeps its pitch and its approved-accounts note', () => {
    const labels = loginFeatures(false).map((f) => f.label)
    expect(labels).toContain('SSO for your domain')
    expect(labels).toContain('private · members · team')
    expect(accessNote('Google Workspace', false)).toBe('Approved Google Workspace accounts only · sessions expire after 24h')
    expect(accessNote(null, false)).toBe('Sessions expire after 24h')
  })

  test('an open-signup deploy promises neither a company SSO nor an org-wide tier', () => {
    const features = loginFeatures(true)
    expect(features).toHaveLength(loginFeatures(false).length)
    const text = features.map((f) => `${f.label} ${f.detail}`).join(' ')
    expect(text).not.toContain('team')
    expect(text).not.toContain('your domain')
    expect(text).not.toContain('org')
    expect(features.map((f) => f.label)).toContain('private · members')
    expect(accessNote('Google Workspace', true)).toBe('Any verified account · sessions expire after 24h')
  })

  test('only the configured policy links are listed, terms first', () => {
    expect(legalLinks({})).toEqual([])
    expect(legalLinks({ privacyUrl: null, termsUrl: '', acceptableUseUrl: null })).toEqual([])
    expect(
      legalLinks({ privacyUrl: 'https://e.com/privacy', termsUrl: 'https://e.com/tos', acceptableUseUrl: 'https://e.com/aup' }),
    ).toEqual([
      { label: 'Terms', href: 'https://e.com/tos' },
      { label: 'Acceptable use', href: 'https://e.com/aup' },
      { label: 'Privacy', href: 'https://e.com/privacy' },
    ])
    expect(legalLinks({ privacyUrl: 'https://e.com/privacy' })).toEqual([{ label: 'Privacy', href: 'https://e.com/privacy' }])
  })
})

describe('deniedMessage', () => {
  test('a company deploy says it is restricted; an open one does not', () => {
    expect(deniedMessage(false)).toContain('approved work accounts')
    expect(deniedMessage(true)).not.toContain('work accounts')
    expect(deniedMessage(true)).toContain('verified')
  })
})
