import { vi } from 'vitest'

export const ISSUER = 'https://account.example.test'
export const ACCOUNT_API = 'https://api.example.test'
export const JMAP = 'https://engine.example.test'
export const ADDRESS = 'mira@mail.example.test'

type Handler = (url: URL, init: RequestInit, body: unknown) => Response | Promise<Response>

export function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } })
}

export class FakeServer {
  calls: Array<{ method: string; url: string; body: unknown }> = []
  overrides = new Map<string, Handler>()
  failRefresh = false
  heldEmailSet: Array<() => void> = []
  holdEmailSet = false

  route(key: string, handler: Handler): void {
    this.overrides.set(key, handler)
  }

  fetch = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url)
    const method = (init.method ?? 'GET').toUpperCase()
    let body: unknown = undefined
    if (typeof init.body === 'string') {
      try {
        body = JSON.parse(init.body)
      } catch {
        body = init.body
      }
    }
    this.calls.push({ method, url: url.href, body })
    const key = `${method} ${url.origin}${url.pathname}`
    const override = this.overrides.get(key)
    if (override) return override(url, init, body)
    return this.defaultRoute(key, body)
  }

  private async defaultRoute(key: string, body: unknown): Promise<Response> {
    switch (key) {
      case `GET ${ISSUER}/.well-known/openid-configuration`:
        return json({
          issuer: ISSUER,
          authorization_endpoint: `${ISSUER}/oauth/authorize`,
          token_endpoint: `${ISSUER}/oauth/token`,
          userinfo_endpoint: `${ISSUER}/oauth/userinfo`,
          end_session_endpoint: `${ISSUER}/oauth/end_session`,
        })
      case `POST ${ISSUER}/oauth/token`:
        return json({ access_token: 'fictional-access', token_type: 'Bearer', expires_in: 900, id_token: 'fictional.id.token' })
      case `GET ${ISSUER}/oauth/userinfo`:
        return json({ sub: 'pairwise-subject-1', email: 'mira@example.test' })
      case `GET ${ACCOUNT_API}/v1/mail/mailbox`:
        return json({ primaryAddress: ADDRESS, aliases: [], customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 1e9 })
      case `GET ${ACCOUNT_API}/v1/mail/app-passwords`:
        return json({ appPasswords: [] })
      case `GET ${ACCOUNT_API}/v1/mail/preferences`:
        return json({ remoteImages: 'ask', summaryCards: true, version: 0 })
      case `GET ${JMAP}/jmap/session`:
        return json({ apiUrl: `${JMAP}/jmap/api`, username: ADDRESS, primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' } })
      case `POST ${JMAP}/jmap/api`:
        return this.jmap(body as { methodCalls: Array<[string, Record<string, unknown>, string]> })
      default:
        return json({ error: { code: 'not_found' } }, 404)
    }
  }

  private sentOnce = false

  private async jmap(body: { methodCalls: Array<[string, Record<string, unknown>, string]> }): Promise<Response> {
    const first = body.methodCalls[0]?.[0]
    if (first === 'Mailbox/get') {
      if (this.failRefresh && this.sentOnce) return json({}, 503)
      return json({
        methodResponses: [
          ['Mailbox/get', { list: [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }, { id: 'mb-sent', name: 'Sent', role: 'sent' }] }, 'm0'],
          ['Email/query', { ids: [] }, 'q0'],
          ['Email/get', { list: [] }, 'e0'],
        ],
      })
    }
    if (first === 'Identity/get') {
      return json({ methodResponses: [['Identity/get', { list: [{ id: 'id-1', email: ADDRESS, name: 'Mira Kalne', textSignature: '' }] }, 'i0']] })
    }
    if (first === 'Email/set') {
      if (this.holdEmailSet) await new Promise<void>((resolve) => this.heldEmailSet.push(resolve))
      this.sentOnce = true
      return json({
        methodResponses: [
          ['Email/set', { created: { draft0: { id: 'em-1' } } }, 'c0'],
          ['EmailSubmission/set', { created: { sub0: { id: 'sub-1' } } }, 's0'],
        ],
      })
    }
    return json({}, 500)
  }

  count(predicate: (call: { method: string; url: string; body: unknown }) => boolean): number {
    return this.calls.filter(predicate).length
  }
}

export function startLiveSession(server: FakeServer): void {
  vi.stubEnv('VITE_SESAME_OIDC_ISSUER', ISSUER)
  vi.stubEnv('VITE_SESAME_OIDC_CLIENT_ID', 'sesame-mail')
  vi.stubEnv('VITE_SESAME_JMAP_URL', JMAP)
  vi.stubEnv('VITE_SESAME_ACCOUNT_API_URL', ACCOUNT_API)
  vi.stubEnv('VITE_SESAME_ACCOUNT_ORIGIN', ISSUER)
  vi.stubEnv('VITE_SESAME_MAIL_DOMAIN', 'mail.example.test')
  vi.stubGlobal('fetch', server.fetch)
  window.sessionStorage.setItem('sesame-mail.oidc.state', 'state-fixture')
  window.sessionStorage.setItem('sesame-mail.oidc.nonce', 'nonce-fixture')
  window.sessionStorage.setItem('sesame-mail.oidc.verifier', 'verifier-fixture-verifier-fixture-verifier')
  window.history.replaceState({}, '', '/callback?code=code-fixture&state=state-fixture')
}

export function endLiveSession(): void {
  vi.unstubAllEnvs()
  vi.unstubAllGlobals()
  window.sessionStorage.clear()
  window.history.replaceState({}, '', '/')
}
