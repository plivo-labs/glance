import { describe, expect, test } from 'bun:test'
import {
  allowedContentOrigin,
  contentCspSource,
  contentOrigin,
  perSiteOrigins,
  hostBoundScope,
  servesSite,
  sharedContentOrigin,
  siteLabel,
  tokenScope,
} from './content-origin'

const ONE = { CONTENT_URL: 'https://content.example.com' }
const EACH = { CONTENT_URL: 'https://*.pages.example.com' }
const A = '0b9f6f0e-1c2d-4e3f-8a4b-5c6d7e8f9a0b'
const B = '11111111-2222-4333-8444-555555555555'

describe('default deploy: one content origin', () => {
  test('every site and every helper answers with CONTENT_URL exactly', () => {
    expect(perSiteOrigins(ONE)).toBe(false)
    expect(contentOrigin(ONE, A)).toBe('https://content.example.com')
    expect(contentOrigin(ONE, B)).toBe('https://content.example.com')
    expect(sharedContentOrigin(ONE)).toBe('https://content.example.com')
    expect(contentCspSource(ONE)).toBe('https://content.example.com')
    expect(allowedContentOrigin(ONE, 'https://evil.example.com')).toBe('https://content.example.com')
    expect(servesSite(ONE, 'https://anything.example.net/_t/x/a/b/', A)).toBe(true)
  })

  test('a "*" anywhere but as the whole first label is not a wildcard', () => {
    for (const url of ['https://content.example.com/*', 'https://a*.example.com', 'https://a.*.example.com', '*']) {
      expect(perSiteOrigins({ CONTENT_URL: url })).toBe(false)
    }
  })
})

describe('per-site origins', () => {
  test('each site gets its own origin, stable and distinct', () => {
    expect(perSiteOrigins(EACH)).toBe(true)
    expect(contentOrigin(EACH, A)).toBe(`https://${A}.pages.example.com`)
    expect(contentOrigin(EACH, A)).toBe(contentOrigin(EACH, A.toUpperCase()))
    expect(contentOrigin(EACH, A)).not.toBe(contentOrigin(EACH, B))
    expect(sharedContentOrigin(EACH)).toBe('https://static.pages.example.com')
    expect(contentCspSource(EACH)).toBe('https://*.pages.example.com')
  })

  test('a port and http are kept, for local runs', () => {
    expect(contentOrigin({ CONTENT_URL: 'http://*.localhost:8788' }, A)).toBe(`http://${A}.localhost:8788`)
  })

  test('labels are valid DNS labels and never collide with the shared one or each other', () => {
    for (const id of [A, 'site', 'static', 'x-73697465', 'Has_Odd.Chars', '-lead', 'a'.repeat(80)]) {
      expect(siteLabel(id)).toMatch(/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/)
    }
    expect(siteLabel('static')).not.toBe('static')
    expect(siteLabel('site')).not.toBe(siteLabel('x-73697465'))
    expect(siteLabel('a_b')).not.toBe(siteLabel('ab'))
  })

  test('a base the app itself lives under is not taken as a wildcard', () => {
    for (const app of ['https://glance.pages.example.com', 'https://pages.example.com', 'https://a.b.pages.example.com']) {
      expect(perSiteOrigins({ ...EACH, APP_URL: app })).toBe(false)
    }
    for (const app of ['https://glance.example.com', 'https://notpages.example.com', 'https://pages.example.com.evil.net']) {
      expect(perSiteOrigins({ ...EACH, APP_URL: app })).toBe(true)
    }
    expect(perSiteOrigins({ CONTENT_URL: 'http://*.localhost:8788', APP_URL: 'http://localhost:8787' })).toBe(true)
  })

  test('a token is signed for the site on its own host, and only there', () => {
    expect(tokenScope(ONE, 'sp', 'site', A)).toBe('sp/site')
    expect(tokenScope(EACH, 'sp', 'site', A)).toBe(`sp/site@${A}`)
    expect(hostBoundScope(`https://${A}.pages.example.com/_t/x/sp/site/`, 'sp', 'site')).toBe(tokenScope(EACH, 'sp', 'site', A))
    expect(hostBoundScope(`https://${B}.pages.example.com/_t/x/sp/site/`, 'sp', 'site')).not.toBe(tokenScope(EACH, 'sp', 'site', A))
  })

  test('a site is served on its own host only', () => {
    expect(servesSite(EACH, `https://${A}.pages.example.com/_t/tok/sp/site/`, A)).toBe(true)
    expect(servesSite(EACH, `https://${B}.pages.example.com/_t/tok/sp/site/`, A)).toBe(false)
    expect(servesSite(EACH, 'https://static.pages.example.com/_t/tok/sp/site/', A)).toBe(false)
    expect(servesSite(EACH, `http://${A}.pages.example.com/_t/tok/sp/site/`, A)).toBe(false)
    expect(servesSite(EACH, `https://${A}.pages.example.com.evil.net/x`, A)).toBe(false)
  })

  test('CORS reflects only an origin that is one of ours', () => {
    const mine = `https://${A}.pages.example.com`
    expect(allowedContentOrigin(EACH, mine)).toBe(mine)
    for (const bad of [
      undefined,
      'https://evil.example.com',
      'https://pages.example.com',
      'https://a.b.pages.example.com',
      `http://${A}.pages.example.com`,
      `https://${A}.pages.example.com.evil.net`,
      'https://evilpages.example.com',
      'null',
    ]) {
      expect(allowedContentOrigin(EACH, bad)).toBe('https://static.pages.example.com')
    }
  })
})
