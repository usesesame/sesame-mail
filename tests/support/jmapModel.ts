export interface ModelEmail {
  id: string
  mailboxIds: Record<string, boolean>
  keywords: Record<string, boolean>
  receivedAt: string
  subject: string
  from: string
  text: string
  blobId: string
  threadId?: string
}

export interface ModelMailbox {
  id: string
  name: string
  role: string | null
  parentId: string | null
  sortOrder: number
}

type Kind = 'created' | 'updated' | 'destroyed'
type Call = [string, Record<string, unknown>, string]
type Hook = (method: string, args: Record<string, unknown>) => Promise<void> | void

export class JmapModel {
  mailboxes = new Map<string, ModelMailbox>()
  emails = new Map<string, ModelEmail>()
  emailState = 1
  mailboxState = 1
  emailLog: Array<{ state: number; id: string; kind: Kind }> = []
  mailboxLog: Array<{ state: number; id: string; kind: Kind }> = []
  oldestEmailState = 0
  httpStatus: number | null = null
  pushStatus = 404
  failKeywordIds = new Set<string>()
  maxObjectsInSet = 500
  methods: string[] = []
  hook: Hook | null = null
  private nextId = 1

  constructor() {
    for (const [id, name, role] of [
      ['in', 'Inbox', 'inbox'],
      ['se', 'Sent Items', 'sent'],
      ['dr', 'Drafts', 'drafts'],
      ['ju', 'Junk Mail', 'junk'],
      ['tr', 'Deleted Items', 'trash'],
    ] as const) {
      this.mailboxes.set(id, { id, name, role, parentId: null, sortOrder: 0 })
    }
  }

  addMailbox(name: string, role: string | null = null, parentId: string | null = null): string {
    const id = `mb${this.nextId++}`
    this.mailboxes.set(id, { id, name, role, parentId, sortOrder: 10 })
    this.mailboxState += 1
    this.mailboxLog.push({ state: this.mailboxState, id, kind: 'created' })
    return id
  }

  private touchMailboxes(ids: string[]): void {
    if (!ids.length) return
    this.mailboxState += 1
    for (const id of ids) this.mailboxLog.push({ state: this.mailboxState, id, kind: 'updated' })
  }

  deliver(input: Partial<ModelEmail> & { mailbox?: string; minutes?: number } = {}): string {
    const id = input.id ?? `e${this.nextId++}`
    const mailbox = input.mailbox ?? 'in'
    const email: ModelEmail = {
      id,
      mailboxIds: input.mailboxIds ?? { [mailbox]: true },
      keywords: input.keywords ?? {},
      receivedAt: input.receivedAt ?? new Date(Date.UTC(2026, 10, 1) + (input.minutes ?? this.nextId) * 60_000).toISOString(),
      subject: input.subject ?? `Subject ${id}`,
      from: input.from ?? 'grace@mail.example.test',
      text: input.text ?? `Body of ${id}`,
      blobId: input.blobId ?? `blob${id}`,
      threadId: input.threadId,
    }
    this.emails.set(id, email)
    this.emailState += 1
    this.emailLog.push({ state: this.emailState, id, kind: 'created' })
    this.touchMailboxes(Object.keys(email.mailboxIds))
    return id
  }

  update(id: string, change: (email: ModelEmail) => void): void {
    const email = this.emails.get(id)
    if (!email) throw new Error(`no ${id}`)
    const before = Object.keys(email.mailboxIds)
    change(email)
    this.emailState += 1
    this.emailLog.push({ state: this.emailState, id, kind: 'updated' })
    this.touchMailboxes([...new Set([...before, ...Object.keys(email.mailboxIds)])])
  }

  destroy(id: string): void {
    const email = this.emails.get(id)
    if (!email) return
    this.emails.delete(id)
    this.emailState += 1
    this.emailLog.push({ state: this.emailState, id, kind: 'destroyed' })
    this.touchMailboxes(Object.keys(email.mailboxIds))
  }

  record(email: ModelEmail, withBody: boolean): Record<string, unknown> {
    const base: Record<string, unknown> = {
      id: email.id,
      threadId: email.threadId ?? `t${email.id}`,
      blobId: email.blobId,
      mailboxIds: { ...email.mailboxIds },
      keywords: { ...email.keywords },
      from: [{ name: 'Sender', email: email.from }],
      to: [{ name: 'Ada', email: 'ada@mail.example.test' }],
      receivedAt: email.receivedAt,
      subject: email.subject,
      preview: email.text.slice(0, 40),
      size: 100,
      hasAttachment: false,
    }
    if (withBody) {
      base.textBody = [{ partId: '1' }]
      base.htmlBody = [{ partId: '1' }]
      base.bodyValues = { '1': { value: email.text } }
    }
    return base
  }

  private changes(log: Array<{ state: number; id: string; kind: Kind }>, current: number, args: Record<string, unknown>, oldest: number): Record<string, unknown> | 'cannotCalculateChanges' {
    const since = Number(String(args.sinceState).slice(1))
    if (!Number.isFinite(since) || since < oldest || since > current) return 'cannotCalculateChanges'
    const max = typeof args.maxChanges === 'number' ? args.maxChanges : 1000
    const pending = log.filter((entry) => entry.state > since)
    const taken: typeof pending = []
    for (const entry of pending) {
      if (taken.length >= max && entry.state !== taken.at(-1)?.state) break
      taken.push(entry)
    }
    const kinds = new Map<string, Kind>()
    for (const entry of taken) {
      const previous = kinds.get(entry.id)
      if (entry.kind === 'destroyed') kinds.set(entry.id, previous === 'created' ? ('gone' as Kind) : 'destroyed')
      else if (!previous) kinds.set(entry.id, entry.kind)
    }
    const pick = (kind: Kind) => [...kinds].filter(([, value]) => value === kind).map(([id]) => id)
    const newState = taken.length ? taken.at(-1)!.state : since
    return {
      oldState: `s${since}`,
      newState: `s${newState}`,
      hasMoreChanges: taken.length < pending.length,
      created: pick('created'),
      updated: pick('updated'),
      destroyed: pick('destroyed'),
    }
  }

  private mailboxList(): Record<string, unknown>[] {
    return [...this.mailboxes.values()].map((box) => {
      const inBox = [...this.emails.values()].filter((email) => email.mailboxIds[box.id])
      return { ...box, totalEmails: inBox.length, unreadEmails: inBox.filter((email) => !email.keywords.$seen).length }
    })
  }

  private async method(name: string, args: Record<string, unknown>, results: Map<string, Record<string, unknown>>): Promise<[string, Record<string, unknown>]> {
    this.methods.push(name)
    if (this.hook) await this.hook(name, args)
    switch (name) {
      case 'Mailbox/get':
        return [name, { accountId: 'b', state: `s${this.mailboxState}`, list: this.mailboxList(), notFound: [] }]
      case 'Mailbox/changes': {
        const result = this.changes(this.mailboxLog, this.mailboxState, args, 0)
        return result === 'cannotCalculateChanges' ? ['error', { type: result }] : [name, result]
      }
      case 'Email/changes': {
        const result = this.changes(this.emailLog, this.emailState, args, this.oldestEmailState)
        return result === 'cannotCalculateChanges' ? ['error', { type: result }] : [name, result]
      }
      case 'Email/query': {
        const filter = args.filter as { inMailbox: string }
        const ids = [...this.emails.values()]
          .filter((email) => email.mailboxIds[filter.inMailbox])
          .sort((a, b) => Date.parse(b.receivedAt) - Date.parse(a.receivedAt) || (a.id < b.id ? -1 : 1))
          .map((email) => email.id)
        let start = typeof args.position === 'number' ? args.position : 0
        if (typeof args.anchor === 'string') {
          const index = ids.indexOf(args.anchor)
          if (index === -1) return ['error', { type: 'anchorNotFound' }]
          start = index + Number(args.anchorOffset ?? 0)
        }
        const limit = Number(args.limit ?? 100)
        const result = { accountId: 'b', queryState: 'q', position: start, total: ids.length, ids: ids.slice(start, start + limit) }
        results.set('Email/query', result)
        return [name, result]
      }
      case 'Email/get': {
        const ref = args['#ids'] as { resultOf: string } | undefined
        const ids = ref ? ((results.get('Email/query')?.ids as string[]) ?? []) : ((args.ids as string[]) ?? [])
        const withBody = args.fetchTextBodyValues === true
        const list = ids.flatMap((id) => {
          const email = this.emails.get(id)
          return email ? [this.record(email, withBody)] : []
        })
        return [name, { accountId: 'b', state: `s${this.emailState}`, list, notFound: ids.filter((id) => !this.emails.has(id)) }]
      }
      case 'Email/set': {
        if (args.ifInState !== undefined && args.ifInState !== `s${this.emailState}`) return ['error', { type: 'stateMismatch' }]
        const update = (args.update ?? {}) as Record<string, Record<string, unknown>>
        const updated: Record<string, null> = {}
        const notUpdated: Record<string, unknown> = {}
        for (const [id, patch] of Object.entries(update)) {
          if (!this.emails.has(id) || this.failKeywordIds.has(id)) {
            notUpdated[id] = { type: 'notFound' }
            continue
          }
          if (Object.values(patch).includes(false)) {
            notUpdated[id] = { type: 'invalidProperties' }
            continue
          }
          this.update(id, (email) => {
            for (const [path, value] of Object.entries(patch)) {
              if (path === 'mailboxIds') email.mailboxIds = { ...(value as Record<string, boolean>) }
              if (path.startsWith('mailboxIds/')) {
                const box = path.slice('mailboxIds/'.length)
                if (value) email.mailboxIds[box] = true
                else delete email.mailboxIds[box]
              }
              if (path.startsWith('keywords/')) {
                const keyword = path.slice('keywords/'.length)
                if (value) email.keywords[keyword] = true
                else delete email.keywords[keyword]
              }
            }
          })
          updated[id] = null
        }
        const destroyed: string[] = []
        const notDestroyed: Record<string, unknown> = {}
        for (const id of (args.destroy ?? []) as string[]) {
          if (!this.emails.has(id) || this.failKeywordIds.has(id)) {
            notDestroyed[id] = { type: 'notFound' }
            continue
          }
          this.destroy(id)
          destroyed.push(id)
        }
        return [name, { accountId: 'b', updated, notUpdated, destroyed, notDestroyed, newState: `s${this.emailState}` }]
      }
      case 'Mailbox/set': {
        const created: Record<string, unknown> = {}
        for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, { name: string; role?: string; parentId?: string | null }>)) {
          created[key] = { id: this.addMailbox(value.name, value.role ?? null, value.parentId ?? null) }
        }
        const updated: Record<string, null> = {}
        for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, { name?: string }>)) {
          const box = this.mailboxes.get(id)
          if (!box) continue
          if (patch.name) box.name = patch.name
          this.touchMailboxes([id])
          updated[id] = null
        }
        const destroyed: string[] = []
        const notDestroyed: Record<string, unknown> = {}
        for (const id of (args.destroy ?? []) as string[]) {
          if ([...this.emails.values()].some((email) => email.mailboxIds[id])) {
            notDestroyed[id] = { type: 'mailboxHasEmail' }
            continue
          }
          this.mailboxes.delete(id)
          this.mailboxState += 1
          this.mailboxLog.push({ state: this.mailboxState, id, kind: 'destroyed' })
          destroyed.push(id)
        }
        return [name, { accountId: 'b', created, updated, destroyed, notDestroyed, newState: `s${this.mailboxState}` }]
      }
      case 'Thread/get': {
        const ids = (args.ids ?? []) as string[]
        const list = ids.map((threadId) => ({
          id: threadId,
          emailIds: [...this.emails.values()].filter((email) => (email.threadId ?? `t${email.id}`) === threadId).map((email) => email.id),
        }))
        return [name, { accountId: 'b', list, notFound: [] }]
      }
      default:
        return ['error', { type: 'unknownMethod' }]
    }
  }

  fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input)
    if (this.httpStatus) return new Response('', { status: this.httpStatus })
    if (url.endsWith('/jmap/session')) {
      return Response.json({
        apiUrl: '/jmap/',
        eventSourceUrl: '/jmap/eventsource/?types={types}&closeafter={closeafter}&ping={ping}',
        primaryAccounts: { 'urn:ietf:params:jmap:mail': 'b' },
        capabilities: { 'urn:ietf:params:jmap:core': { maxObjectsInGet: 500, maxObjectsInSet: this.maxObjectsInSet } },
      })
    }
    if (url.includes('/jmap/eventsource/')) return new Response('', { status: this.pushStatus })
    const body = JSON.parse(String(init?.body ?? '{}')) as { methodCalls: Call[] }
    const results = new Map<string, Record<string, unknown>>()
    const methodResponses: Call[] = []
    for (const [name, args, tag] of body.methodCalls) {
      const [responseName, payload] = await this.method(name, args, results)
      methodResponses.push([responseName, payload, tag])
    }
    return Response.json({ methodResponses, sessionState: 'x' })
  }
}
