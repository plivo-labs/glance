import { afterEach, describe, expect, test } from 'bun:test'
import { OAuth2Client } from './oauth'

const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

const client = new OAuth2Client('glance-client', 'the-sécret✓', 'https://glance.example.com/cb', {
  authorization_endpoint: 'https://idp.example.com/authorize',
  token_endpoint: 'https://idp.example.com/token',
})

describe('OAuth2Client', () => {
  test('the code challenge is the S256 of the verifier (RFC 7636 appendix B)', async () => {
    const url = await client.createAuthorizationURL('s', 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', [])
    expect(url.searchParams.get('code_challenge')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
    expect(url.searchParams.has('scope')).toBe(false)
  })

  test('the token request authenticates with HTTP Basic and sends the code and verifier', async () => {
    let seen: Request | undefined
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen = new Request(input, init)
      return Response.json({ access_token: 'at', id_token: 'h.p.s' })
    }) as typeof fetch
    expect(await client.validateAuthorizationCode('the-code', 'the-verifier')).toEqual({
      accessToken: 'at',
      idToken: 'h.p.s',
    })
    expect(seen?.headers.get('authorization')).toBe(
      `Basic ${Buffer.from('glance-client:the-sécret✓').toString('base64')}`,
    )
    const body = new URLSearchParams(await seen?.text())
    expect(Object.fromEntries(body)).toEqual({
      grant_type: 'authorization_code',
      code: 'the-code',
      redirect_uri: 'https://glance.example.com/cb',
      code_verifier: 'the-verifier',
    })
  })

  test('a refused token request throws with the OAuth error code', async () => {
    globalThis.fetch = (async () => Response.json({ error: 'invalid_grant' }, { status: 400 })) as typeof fetch
    await expect(client.validateAuthorizationCode('c', 'v')).rejects.toThrow('token request refused: 400 invalid_grant')
  })
})
