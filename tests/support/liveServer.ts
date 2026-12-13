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
  futureRelease = true
  maxDelayedSend = 2592000
  cannotUnsend = false
  failDraftMove = false
  holdQuery = false
  heldQueries: Array<() => void> = []
  submissions: Array<{ envelope: Record<string, unknown>; onSuccessUpdateEmail: unknown }> = []
  canceled: string[] = []
  scheduled: Array<{ id: string; emailId: string; sendAt: string; subject: string; to: string }> = []
  holdCancel = false
  messages: Array<Record<string, unknown>> = []
  mailboxes: Array<Record<string, unknown>> | null = null
  failSeen = false
  jmapStatus: number | null = null
  heldCancels: Array<() => void> = []
  private nextId = 1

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
        return json({ remoteImages: 'ask', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version: 0 })
      case `GET ${JMAP}/jmap/session`:
        return json({
          apiUrl: `${JMAP}/jmap/api`,
          username: ADDRESS,
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' },
          accounts: {
            acct1: {
              accountCapabilities: {
                'urn:ietf:params:jmap:submission': this.futureRelease
                  ? { maxDelayedSend: this.maxDelayedSend, submissionExtensions: { FUTURERELEASE: [] } }
                  : { maxDelayedSend: 0, submissionExtensions: {} },
              },
            },
          },
        })
      case `POST ${JMAP}/jmap/api`:
        return this.jmap(body as { methodCalls: Array<[string, Record<string, unknown>, string]> })
      default:
        return json({ error: { code: 'not_found' } }, 404)
    }
  }

  private sentOnce = false

  emailState(): string {
    const text = JSON.stringify(this.messages)
    let hash = 0
    for (let i = 0; i < text.length; i += 1) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
    return `s${(hash >>> 0).toString(36)}`
  }

  private records(ids: string[]): Array<Record<string, unknown>> {
    return ids.flatMap((id) => this.messages.filter((item) => item.id === id))
  }

  private async jmap(body: { methodCalls: Array<[string, Record<string, unknown>, string]> }): Promise<Response> {
    if (this.jmapStatus) return json({}, this.jmapStatus)
    const first = body.methodCalls[0]?.[0]
    const refreshing = first === 'Mailbox/get' || first === 'Mailbox/changes' || first === 'Email/changes' || first === 'Email/query'
    if (refreshing && this.failRefresh && this.sentOnce) return json({}, 503)
    if (first === 'Mailbox/changes') {
      const [, args, callId] = body.methodCalls[0]
      if (args.sinceState !== 'mb1') return json({ methodResponses: [['error', { type: 'cannotCalculateChanges' }, callId]] })
      return json({ methodResponses: [['Mailbox/changes', { oldState: 'mb1', newState: 'mb1', hasMoreChanges: false, created: [], updated: [], destroyed: [] }, callId]] })
    }
    if (first === 'Email/changes') {
      const [, args, callId] = body.methodCalls[0]
      const state = this.emailState()
      if (args.sinceState !== state) return json({ methodResponses: [['error', { type: 'cannotCalculateChanges' }, callId]] })
      return json({ methodResponses: [['Email/changes', { oldState: state, newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] }, callId]] })
    }
    if (first === 'Email/query') {
      const [, args, callId] = body.methodCalls[0]
      const folder = (args.filter as { inMailbox?: string } | undefined)?.inMailbox ?? ''
      const inFolder = this.messages.filter((item) => (item.mailboxIds as Record<string, boolean> | undefined)?.[folder])
      const ids = inFolder.map((item) => String(item.id))
      const start = typeof args.anchor === 'string' ? ids.indexOf(args.anchor) + 1 : 0
      const page = ids.slice(start, start + Number(args.limit ?? 100))
      return json({
        methodResponses: [
          ['Email/query', { ids: page, position: start, total: ids.length }, callId],
          ['Email/get', { state: this.emailState(), list: this.records(page) }, body.methodCalls[1]?.[2] ?? 'g0'],
        ],
      })
    }
    if (first === 'Email/get') {
      const [, args, callId] = body.methodCalls[0]
      const ids = Array.isArray(args.ids) ? (args.ids as string[]) : []
      return json({ methodResponses: [['Email/get', { state: this.emailState(), list: this.records(ids), notFound: ids.filter((id) => !this.messages.some((item) => item.id === id)) }, callId]] })
    }
    if (first === 'Mailbox/get') {
      return json({
        methodResponses: [
          [
            'Mailbox/get',
            {
              list: this.mailboxes ?? [
                { id: 'mb-in', name: 'Inbox', role: 'inbox' },
                { id: 'mb-sent', name: 'Sent', role: 'sent' },
                { id: 'mb-drafts', name: 'Drafts', role: 'drafts' },
                { id: 'mb-trash', name: 'Trash', role: 'trash' },
              ],
              state: 'mb1',
            },
            'm0',
          ],
          ['Email/query', { ids: this.messages.map((item) => item.id) }, 'q0'],
          ['Email/get', { list: this.messages }, 'e0'],
        ],
      })
    }
    if (first === 'Identity/get') {
      return json({ methodResponses: [['Identity/get', { list: [{ id: 'id-1', email: ADDRESS, name: 'Mira Kalne', textSignature: '' }] }, 'i0']] })
    }
    if (first === 'Email/set') {
      if (this.failDraftMove && body.methodCalls[0][2] === 'm0') return json({}, 500)
      const [, args, callId] = body.methodCalls[0]
      const submission = body.methodCalls.find((call) => call[0] === 'EmailSubmission/set')
      if (submission && this.holdEmailSet) await new Promise<void>((resolve) => this.heldEmailSet.push(resolve))
      const created: Record<string, { id: string }> = {}
      for (const key of Object.keys((args.create as Record<string, unknown> | undefined) ?? {})) created[key] = { id: `em-${this.nextId++}` }
      const updated: Record<string, null> = {}
      const notUpdated: Record<string, unknown> = {}
      for (const [key, patch] of Object.entries((args.update as Record<string, Record<string, unknown>> | undefined) ?? {})) {
        if (this.failSeen && 'keywords/$seen' in patch) {
          notUpdated[key] = { type: 'forbidden' }
          continue
        }
        updated[key] = null
        const message = this.messages.find((item) => item.id === key)
        if (message && 'keywords/$seen' in patch) {
          const keywords = { ...((message.keywords as Record<string, boolean> | undefined) ?? {}) }
          if (patch['keywords/$seen']) keywords.$seen = true
          else delete keywords.$seen
          message.keywords = keywords
        }
      }
      const responses: unknown[] = [['Email/set', { created, updated, notUpdated, destroyed: args.destroy ?? [] }, callId]]
      if (submission) {
        this.sentOnce = true
        const subArgs = submission[1] as { create: Record<string, { envelope: Record<string, unknown> }>; onSuccessUpdateEmail: unknown }
        const subCreated: Record<string, { id: string }> = {}
        for (const [key, value] of Object.entries(subArgs.create)) {
          this.submissions.push({ envelope: value.envelope, onSuccessUpdateEmail: subArgs.onSuccessUpdateEmail })
          subCreated[key] = { id: `sub-${this.nextId++}` }
        }
        responses.push(['EmailSubmission/set', { created: subCreated }, submission[2]])
      }
      return json({ methodResponses: responses })
    }
    if (first === 'EmailSubmission/query') {
      const scheduled = [...this.scheduled]
      if (this.holdQuery) await new Promise<void>((resolve) => this.heldQueries.push(resolve))
      return json({
        methodResponses: [
          ['EmailSubmission/query', { ids: scheduled.map((item) => item.id) }, 'q0'],
          ['EmailSubmission/get', { list: scheduled.map((item) => ({ id: item.id, emailId: item.emailId, sendAt: item.sendAt, undoStatus: 'pending' })) }, 's0'],
          ['Email/get', { list: scheduled.map((item) => ({ id: item.emailId, subject: item.subject, to: [{ name: null, email: item.to }] })) }, 'e0'],
        ],
      })
    }
    if (first === 'EmailSubmission/set') {
      const [, args, callId] = body.methodCalls[0]
      const ids = Object.keys((args.update as Record<string, unknown> | undefined) ?? {})
      if (this.holdCancel) await new Promise<void>((resolve) => this.heldCancels.push(resolve))
      if (this.cannotUnsend) {
        return json({ methodResponses: [['EmailSubmission/set', { notUpdated: Object.fromEntries(ids.map((id) => [id, { type: 'cannotUnsend' }])) }, callId]] })
      }
      this.canceled.push(...ids)
      return json({ methodResponses: [['EmailSubmission/set', { updated: Object.fromEntries(ids.map((id) => [id, null])) }, callId]] })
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
