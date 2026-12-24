import { afterEach, describe, expect, it, vi } from 'vitest'
import { MailAccountApi } from '../src/lib/accountApi'
import { JmapClient } from '../src/lib/jmap'
import { LiveTokens, RENEW_EARLY_MS } from '../src/lib/liveTokens'
import { MAIL_OIDC_SCOPE, completeAuthorizationCallback, defaultOidcEndpoints, renewAccess, type AccessGrant } from '../src/lib/oidc'

const ISSUER = 'https://account.example.test'
const CONFIG = { issuer: ISSUER, clientId: 'sesame-mail', redirectUri: 'https://mail.example.test/callback', scope: MAIL_OIDC_SCOPE }
const HOUR = 60 * 60 * 1000

function grant(name: string, expiresAt = HOUR, refreshToken: string | undefined = `refresh-${name}`): AccessGrant {
  return { accessToken: `access-${name}`, expiresAt, refreshToken }
}

function server(accepts: Set<string>) {
  const used: string[] = []
  const fetcher = (async (_url: RequestInfo | URL, init?: RequestInit) => {
    const token = ((init?.headers as Record<string, string>).Authorization ?? '').replace('Bearer ', '')
    used.push(token)
    return new Response(null, { status: accepts.has(token) ? 204 : 401 })
  }) as typeof fetch
  return { fetcher, used }
}

describe('staying signed in', () => {
  it('renews shortly before the access runs out, once for many requests', async () => {
    const { fetcher, used } = server(new Set(['access-b']))
    const renew = vi.fn(async () => grant('b'))
    const tokens = new LiveTokens(grant('a', RENEW_EARLY_MS - 1), renew, () => 0)
    await Promise.all([1, 2, 3].map(() => tokens.send(fetcher, 'https://api.example.test/', {})))
    expect(renew.mock.calls).toEqual([['refresh-a']])
    expect(used).toEqual(['access-b', 'access-b', 'access-b'])
  })

  it('renews once after a refusal and repeats the request with the same body', async () => {
    const { fetcher, used } = server(new Set(['access-b']))
    const seen: unknown[] = []
    const watching = ((url: RequestInfo | URL, init?: RequestInit) => { seen.push(init?.body); return fetcher(url, init) }) as typeof fetch
    const tokens = new LiveTokens(grant('a'), async () => grant('b'), () => 0)
    const response = await tokens.send(watching, 'https://api.example.test/', { method: 'POST', body: 'fictional' })
    expect(response.status).toBe(204)
    expect(used).toEqual(['access-a', 'access-b'])
    expect(seen).toEqual(['fictional', 'fictional'])
  })

  it('gives the refusal back when renewal is refused, and never offers that token again', async () => {
    const { fetcher, used } = server(new Set())
    const renew = vi.fn(async () => null)
    const tokens = new LiveTokens(grant('a'), renew, () => 0)
    expect((await tokens.send(fetcher, 'https://api.example.test/', {})).status).toBe(401)
    expect((await tokens.send(fetcher, 'https://api.example.test/', {})).status).toBe(401)
    expect(renew).toHaveBeenCalledTimes(1)
    expect(used).toEqual(['access-a', 'access-a'])
  })

  it('does not repeat a request a second time when the new access is refused too', async () => {
    const { fetcher, used } = server(new Set())
    const tokens = new LiveTokens(grant('a'), async () => grant('b'), () => 0)
    expect((await tokens.send(fetcher, 'https://api.example.test/', {})).status).toBe(401)
    expect(used).toEqual(['access-a', 'access-b'])
  })

  it('keeps the current access when renewal cannot be reached, and tries again later', async () => {
    const { fetcher } = server(new Set(['access-a', 'access-b']))
    const renew = vi.fn(async () => grant('b')).mockRejectedValueOnce(new Error('offline'))
    const tokens = new LiveTokens(grant('a', RENEW_EARLY_MS - 1), renew, () => 0)
    expect((await tokens.send(fetcher, 'https://api.example.test/', {})).status).toBe(204)
    expect((await tokens.send(fetcher, 'https://api.example.test/', {})).status).toBe(204)
    expect(renew.mock.calls).toEqual([['refresh-a'], ['refresh-a']])
  })

  it('works as before on a server that gives no renewal', async () => {
    const { fetcher } = server(new Set())
    const renew = vi.fn(async () => grant('b'))
    const tokens = new LiveTokens({ accessToken: 'access-a', expiresAt: 0 }, renew, () => 0)
    expect((await tokens.send(fetcher, 'https://api.example.test/', {})).status).toBe(401)
    expect(renew).not.toHaveBeenCalled()
  })

  it('drops a renewal that arrives after sign-out', async () => {
    const { fetcher, used } = server(new Set(['access-b']))
    let release!: (value: AccessGrant) => void
    const tokens = new LiveTokens(grant('a'), () => new Promise((resolve) => { release = resolve }), () => 0)
    const pending = tokens.send(fetcher, 'https://api.example.test/', {})
    await vi.waitFor(() => expect(release).toBeTruthy())
    tokens.close()
    release(grant('b'))
    expect((await pending).status).toBe(401)
    expect(used).toEqual(['access-a'])
  })

  it('drops an early renewal that arrives after sign-out', async () => {
    const { fetcher, used } = server(new Set(['access-b']))
    let release!: (value: AccessGrant) => void
    const tokens = new LiveTokens(grant('a', RENEW_EARLY_MS - 1), () => new Promise((resolve) => { release = resolve }), () => 0)
    const pending = tokens.send(fetcher, 'https://api.example.test/', {})
    await vi.waitFor(() => expect(release).toBeTruthy())
    tokens.close()
    release(grant('b'))
    await pending
    expect(used).not.toContain('access-b')
  })

  it('is what both mail services use', async () => {
    const { fetcher, used } = server(new Set())
    const tokens = new LiveTokens(grant('a'), async () => null, () => 0)
    await expect(new JmapClient('https://engine.example.test', tokens, fetcher).discover()).rejects.toThrow('401')
    await expect(new MailAccountApi('https://api.example.test', tokens, fetcher).getMailbox()).rejects.toThrow('401')
    expect(used).toEqual(['access-a', 'access-a'])
  })
})

describe('asking the account for renewed access', () => {
  afterEach(() => vi.useRealTimers())
  const endpoints = defaultOidcEndpoints(ISSUER)
  const answer = (body: unknown, status = 200) => vi.fn<(url: string, init: RequestInit) => Promise<Response>>(async () => new Response(JSON.stringify(body), { status }))

  it('trades the renewal token without cookies and returns the next one', async () => {
    vi.useFakeTimers({ now: 1000 })
    const fetcher = answer({ access_token: 'access-b', token_type: 'Bearer', expires_in: 900, refresh_token: 'refresh-b' })
    expect(await renewAccess(CONFIG, endpoints, 'refresh-a', fetcher as unknown as typeof fetch)).toEqual({ accessToken: 'access-b', refreshToken: 'refresh-b', expiresAt: 901_000 })
    const [url, init] = fetcher.mock.calls[0]
    expect(url).toBe(`${ISSUER}/oauth/token`)
    expect(init.credentials).toBe('omit')
    expect(init.redirect).toBe('error')
    expect(Object.fromEntries(new URLSearchParams(init.body as string))).toEqual({ grant_type: 'refresh_token', client_id: 'sesame-mail', refresh_token: 'refresh-a' })
  })

  it.each([400, 401])('treats status %s as the end of the session', async (status) => {
    expect(await renewAccess(CONFIG, endpoints, 'refresh-a', answer({}, status) as unknown as typeof fetch)).toBeNull()
  })

  it.each([
    ['a busy account service', {}, 503],
    ['an answer without access', { token_type: 'Bearer' }, 200],
    ['an answer of the wrong kind', { access_token: 'access-b', token_type: 'mac' }, 200],
  ])('fails without ending the session for %s', async (_name, body, status) => {
    await expect(renewAccess(CONFIG, endpoints, 'refresh-a', answer(body, status) as unknown as typeof fetch)).rejects.toThrow()
  })

  it('keeps the renewal token out of browser storage', async () => {
    window.localStorage.clear()
    window.sessionStorage.clear()
    window.sessionStorage.setItem('sesame-mail.oidc.state', 'state-fixture')
    window.sessionStorage.setItem('sesame-mail.oidc.nonce', 'nonce-fixture')
    window.sessionStorage.setItem('sesame-mail.oidc.verifier', 'verifier-fixture')
    const fetcher = (async (url: string) => new Response(JSON.stringify(url.endsWith('/oauth/userinfo')
      ? { sub: 'pairwise-1' }
      : { access_token: 'access-a', token_type: 'Bearer', refresh_token: 'refresh-a' }))) as unknown as typeof fetch
    const session = await completeAuthorizationCallback(CONFIG, new URLSearchParams('code=fictional&state=state-fixture'), fetcher)
    expect(session.refreshToken).toBe('refresh-a')
    expect(JSON.stringify({ ...window.localStorage, ...window.sessionStorage })).not.toContain('refresh-a')
    expect(MAIL_OIDC_SCOPE.split(' ')).toContain('offline_access')
  })
})
