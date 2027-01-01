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
  failUpdates = new Set<string>()
  mailboxState = 1
  jmapStatus: number | null = null
  heldCancels: Array<() => void> = []
  identities: Array<Record<string, unknown>> = [{ id: 'id-1', email: ADDRESS, name: 'Mira Kalne', textSignature: '' }]
  vacation: Record<string, unknown> = { id: 'singleton', isEnabled: false, subject: null, textBody: null, fromDate: null, toDate: null }
  rules: Array<Record<string, unknown>> = []
  blocked: Array<{ id: string; address: string }> = []
  scripts: Array<{ id: string; name: string; isActive: boolean }> = []
  settingsUsing: string[][] = []
  keyBackup: { version: number; fingerprint: string | null; sealed: string | null } = { version: 0, fingerprint: null, sealed: null }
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
      case `GET ${ACCOUNT_API}/v1/mail/key-backup`:
        return json(this.keyBackup)
      case `PUT ${ACCOUNT_API}/v1/mail/key-backup`:
      case `DELETE ${ACCOUNT_API}/v1/mail/key-backup`: {
        const input = body as { version: number; fingerprint?: string; sealed?: string }
        if (input.version !== this.keyBackup.version) return json({ error: { code: 'mail_key_backup_changed' } }, 409)
        this.keyBackup = { version: input.version + 1, fingerprint: input.fingerprint ?? null, sealed: input.sealed ?? null }
        return json(this.keyBackup)
      }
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

  private activateManaged(): void {
    if (!this.scripts.some((item) => item.name === 'managed')) this.scripts.push({ id: 'sc-managed', name: 'managed', isActive: false })
    for (const script of this.scripts) script.isActive = script.name === 'managed'
  }

  private settingsCall([name, args, callId]: [string, Record<string, unknown>, string]): [string, Record<string, unknown>, string] {
    if (name === 'VacationResponse/get') return [name, { list: [{ ...this.vacation }] }, callId]
    if (name === 'x:MailRule/get') return [name, { list: this.rules.map((rule) => structuredClone(rule)) }, callId]
    if (name === 'x:BlockedSender/get') return [name, { list: this.blocked.map((item) => ({ ...item })) }, callId]
    if (name === 'SieveScript/get') return [name, { list: this.scripts.map((item) => ({ ...item })) }, callId]
    if (name === 'VacationResponse/set') {
      Object.assign(this.vacation, (args.update as Record<string, Record<string, unknown>>).singleton)
      this.activateManaged()
      return [name, { updated: { singleton: null } }, callId]
    }
    const list = name === 'x:MailRule/set' ? this.rules : this.blocked
    const created: Record<string, { id: string }> = {}
    for (const [key, value] of Object.entries((args.create as Record<string, Record<string, unknown>> | undefined) ?? {})) {
      const id = `${name === 'x:MailRule/set' ? 'ru' : 'bl'}-${this.nextId++}`
      ;(list as Array<Record<string, unknown>>).push({ ...value, id })
      created[key] = { id }
    }
    const updated: Record<string, null> = {}
    for (const [id, patch] of Object.entries((args.update as Record<string, Record<string, unknown>> | undefined) ?? {})) {
      const item = (list as Array<Record<string, unknown>>).find((entry) => entry.id === id)
      if (!item) continue
      Object.assign(item, patch)
      updated[id] = null
    }
    const destroy = (args.destroy as string[] | undefined) ?? []
    if (name === 'x:MailRule/set') this.rules = this.rules.filter((rule) => !destroy.includes(String(rule.id)))
    else this.blocked = this.blocked.filter((item) => !destroy.includes(item.id))
    this.activateManaged()
    return [name, { created, updated, destroyed: destroy }, callId]
  }

  emailState(): string {
    const text = JSON.stringify(this.messages)
    let hash = 0
    for (let i = 0; i < text.length; i += 1) hash = (Math.imul(hash, 31) + text.charCodeAt(i)) | 0
    return `s${(hash >>> 0).toString(36)}`
  }

  private records(ids: string[]): Array<Record<string, unknown>> {
    return ids.flatMap((id) => this.messages.filter((item) => item.id === id))
  }

  handleJmap(body: unknown): Promise<Response> {
    return this.jmap(body as { methodCalls: Array<[string, Record<string, unknown>, string]> })
  }

  private async jmap(body: { methodCalls: Array<[string, Record<string, unknown>, string]> }): Promise<Response> {
    if (this.jmapStatus) return json({}, this.jmapStatus)
    const first = body.methodCalls[0]?.[0]
    if (first === 'VacationResponse/get' || first === 'VacationResponse/set' || first === 'x:MailRule/set' || first === 'x:BlockedSender/set') {
      this.settingsUsing.push((body as { using?: string[] }).using ?? [])
      return json({ methodResponses: body.methodCalls.map((call) => this.settingsCall(call)) })
    }
    const refreshing = first === 'Mailbox/get' || first === 'Mailbox/changes' || first === 'Email/changes' || first === 'Email/query'
    if (refreshing && this.failRefresh && this.sentOnce) return json({}, 503)
    if (first === 'Mailbox/changes') {
      const [, args, callId] = body.methodCalls[0]
      const state = `mb${this.mailboxState}`
      if (args.sinceState !== state) return json({ methodResponses: [['error', { type: 'cannotCalculateChanges' }, callId]] })
      return json({ methodResponses: [['Mailbox/changes', { oldState: state, newState: state, hasMoreChanges: false, created: [], updated: [], destroyed: [] }, callId]] })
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
      const inFolder = this.messages.filter((item) => !args.filter || (item.mailboxIds as Record<string, boolean> | undefined)?.[folder])
      const ids = inFolder.map((item) => String(item.id))
      const start = typeof args.anchor === 'string' ? ids.indexOf(args.anchor) + 1 : typeof args.position === 'number' ? args.position : 0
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
              state: `mb${this.mailboxState}`,
            },
            'm0',
          ],
          ['Email/query', { ids: this.messages.map((item) => item.id) }, 'q0'],
          ['Email/get', { list: this.messages }, 'e0'],
        ],
      })
    }
    if (first === 'Identity/get') {
      return json({ methodResponses: [['Identity/get', { list: this.identities.map((item) => ({ ...item })) }, 'i0']] })
    }
    if (first === 'Identity/set') {
      const [, args, callId] = body.methodCalls[0]
      const updated: Record<string, null> = {}
      for (const [id, patch] of Object.entries((args.update as Record<string, Record<string, unknown>> | undefined) ?? {})) {
        const identity = this.identities.find((item) => item.id === id)
        if (!identity) continue
        Object.assign(identity, patch)
        updated[id] = null
      }
      return json({ methodResponses: [['Identity/set', { updated }, callId]] })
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
        const message = this.messages.find((item) => item.id === key)
        if (this.failUpdates.has(key)) {
          notUpdated[key] = { type: 'forbidden' }
          continue
        }
        updated[key] = null
        if (message) applyEmailPatch(message, patch)
      }
      const destroyIds = (args.destroy as string[] | undefined) ?? []
      this.messages = this.messages.filter((item) => !destroyIds.includes(String(item.id)) || this.failUpdates.has(String(item.id)))
      const destroyed = destroyIds.filter((id) => !this.failUpdates.has(id))
      for (const id of destroyIds) if (this.failUpdates.has(id)) notUpdated[id] = { type: 'forbidden' }
      const responses: unknown[] = [['Email/set', { created, updated, notUpdated, destroyed, notDestroyed: Object.fromEntries(destroyIds.filter((id) => this.failUpdates.has(id)).map((id) => [id, { type: 'forbidden' }])) }, callId]]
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
    if (first === 'Mailbox/set') {
      const [, args, callId] = body.methodCalls[0]
      const boxes = this.mailboxes ?? []
      this.mailboxes = boxes
      const created: Record<string, { id: string }> = {}
      for (const [key, value] of Object.entries((args.create as Record<string, Record<string, unknown>> | undefined) ?? {})) {
        const id = `mb-new-${this.nextId++}`
        boxes.push({ id, name: value.name, role: value.role ?? null, parentId: value.parentId ?? null })
        created[key] = { id }
      }
      const updated: Record<string, null> = {}
      for (const [id, patch] of Object.entries((args.update as Record<string, Record<string, unknown>> | undefined) ?? {})) {
        const box = boxes.find((item) => item.id === id)
        if (box) {
          Object.assign(box, patch)
          updated[id] = null
        }
      }
      const destroyed = ((args.destroy as string[] | undefined) ?? []).filter((id) => boxes.some((item) => item.id === id))
      this.mailboxes = boxes.filter((item) => !destroyed.includes(String(item.id)))
      this.mailboxState += 1
      return json({ methodResponses: [['Mailbox/set', { created, updated, destroyed }, callId]] })
    }
    if (first === 'Thread/get') {
      const [, args, callId] = body.methodCalls[0]
      const ids = (args.ids as string[] | undefined) ?? []
      return json({
        methodResponses: [['Thread/get', { list: ids.map((id) => ({ id, emailIds: this.messages.filter((item) => item.threadId === id).map((item) => item.id) })), notFound: [] }, callId]],
      })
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

function applyEmailPatch(message: Record<string, unknown>, patch: Record<string, unknown>): void {
  const boxes = { ...((message.mailboxIds as Record<string, boolean> | undefined) ?? {}) }
  const keywords = { ...((message.keywords as Record<string, boolean> | undefined) ?? {}) }
  for (const [path, value] of Object.entries(patch)) {
    if (path === 'mailboxIds') {
      for (const key of Object.keys(boxes)) delete boxes[key]
      Object.assign(boxes, value as Record<string, boolean>)
    } else if (path === 'keywords') {
      for (const key of Object.keys(keywords)) delete keywords[key]
      Object.assign(keywords, value as Record<string, boolean>)
    } else if (path.startsWith('mailboxIds/')) {
      if (value) boxes[path.slice(11)] = true
      else delete boxes[path.slice(11)]
    } else if (path.startsWith('keywords/')) {
      if (value) keywords[path.slice(9)] = true
      else delete keywords[path.slice(9)]
    }
  }
  message.mailboxIds = boxes
  message.keywords = keywords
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
