import { JmapClient } from '../../src/lib/jmap'

export interface StoredEmail {
  id: string
  threadId: string
  blobId: string
  mailboxIds: Record<string, boolean>
  keywords: Record<string, boolean>
  messageId: string[]
  inReplyTo?: string[]
  references?: string[]
  from: Array<{ name?: string; email: string }>
  to: Array<{ email: string }>
  cc: Array<{ email: string }>
  bcc: Array<{ email: string }>
  subject: string
  sentAt: string
  receivedAt: string
}

export interface StoredSubmission {
  id: string
  emailId: string
  undoStatus: 'pending' | 'final' | 'canceled'
  sendAt: string
  envelope: { mailFrom: unknown; rcptTo: Array<{ email: string }> }
  delivered: string
  refused: string[]
  leaving?: boolean
}

type Args = Record<string, unknown>
type Call = [string, Args, string]
export type Step = 'read' | 'write' | 'commit'
type Fault = 'refuse' | 'full' | 'lose-request' | 'lose-answer'

const BASE = 'https://mail.example.test'

function field(raw: string, name: string): string {
  const head = raw.slice(0, raw.indexOf('\r\n\r\n')).replace(/\r\n[ \t]+/g, ' ')
  return head.match(new RegExp(`^${name}: (.*)$`, 'im'))?.[1] ?? ''
}

function addresses(value: string): Array<{ email: string }> {
  return [...value.matchAll(/[^\s<>,"]+@[^\s<>,"]+/g)].map(([email]) => ({ email }))
}

function ids(value: string): string[] | undefined {
  const found = [...value.matchAll(/<([^>]+)>/g)].map((match) => match[1])
  return found.length ? found : undefined
}

export class SendingModel {
  emails = new Map<string, StoredEmail>()
  submissions = new Map<string, StoredSubmission>()
  blobs = new Map<string, Uint8Array<ArrayBuffer>>()
  calls: Call[] = []
  uploads = 0
  downloads = 0
  failUploads = false
  refusedRecipients: string[] = []
  maxSizeUpload = 50_000_000
  futureRelease = true
  fault: ((name: string, args: Args) => Fault | undefined) | null = null
  gate: ((actor: string, step: Step) => Promise<void>) | null = null
  encryptImport: ((raw: string) => Promise<string>) | null = null
  splitWrites = false
  splitCancels = false
  between: ((name: string) => Promise<void>) | null = null
  fewest = Infinity
  now = (): number => Date.now()
  private serial = 0
  private version = 0

  readonly client = this.clientFor('person')

  clientFor(actor: string): JmapClient {
    return new JmapClient(BASE, 'token', ((input: RequestInfo | URL, init?: RequestInit) => this.fetch(String(input), init, actor)) as typeof fetch)
  }

  get state(): string {
    return `v${this.version}`
  }

  release(): void {
    for (const item of this.submissions.values()) if (item.undoStatus === 'pending') item.undoStatus = 'final'
  }

  remove(id: string): boolean {
    if (!this.emails.delete(id)) return false
    this.version += 1
    this.fewest = Math.min(this.fewest, this.emails.size)
    return true
  }

  place(id: string, mailbox: string, keywords: Record<string, boolean>): void {
    this.patch(id, { mailboxIds: { [mailbox]: true }, keywords })
  }

  stored(mailbox: string): StoredEmail[] {
    return [...this.emails.values()].filter((email) => email.mailboxIds[mailbox])
  }

  raw(email: StoredEmail): string {
    return new TextDecoder().decode(this.blobs.get(email.blobId))
  }

  delivered(): string[] {
    return [...this.submissions.values()].filter((item) => item.undoStatus !== 'canceled').map((item) => item.delivered)
  }

  names(): string[] {
    return this.calls.map(([name]) => name)
  }

  store(raw: string, mailbox: string, keywords: Record<string, boolean>, receivedAt = new Date(this.now()).toISOString()): StoredEmail {
    const blobId = this.addBlob(new TextEncoder().encode(raw))
    return this.add(blobId, { [mailbox]: true }, keywords, receivedAt)
  }

  private addBlob(bytes: Uint8Array<ArrayBuffer>): string {
    const id = `blob${(this.serial += 1)}`
    this.blobs.set(id, bytes)
    return id
  }

  private add(blobId: string, mailboxIds: Record<string, boolean>, keywords: Record<string, boolean>, receivedAt: string): StoredEmail {
    const raw = new TextDecoder().decode(this.blobs.get(blobId))
    const messageId = ids(field(raw, 'Message-ID')) ?? [`made${(this.serial += 1)}@engine.example.test`]
    const references = ids(field(raw, 'References'))
    const inReplyTo = ids(field(raw, 'In-Reply-To'))
    const related = new Set([...messageId, ...(references ?? []), ...(inReplyTo ?? [])])
    const thread = [...this.emails.values()].find((email) => [...email.messageId, ...(email.references ?? [])].some((id) => related.has(id)))
    const id = `em${(this.serial += 1)}`
    const from = field(raw, 'From')
    const email: StoredEmail = {
      id,
      threadId: thread?.threadId ?? `th${id}`,
      blobId,
      mailboxIds: { ...mailboxIds },
      keywords: { ...keywords },
      messageId,
      inReplyTo,
      references,
      from: [{ name: from.match(/^"([^"]*)"/)?.[1], email: addresses(from)[0]?.email ?? '' }],
      to: addresses(field(raw, 'To')),
      cc: addresses(field(raw, 'Cc')),
      bcc: addresses(field(raw, 'Bcc')),
      subject: field(raw, 'Subject'),
      sentAt: new Date(field(raw, 'Date') || this.now()).toISOString(),
      receivedAt,
    }
    this.emails.set(id, email)
    this.version += 1
    return email
  }

  private compose(input: Args): string {
    const list = (name: string, key: string): string[] => {
      const value = input[key] as Array<{ name?: string; email: string }> | undefined
      return value?.length ? [`${name}: ${value.map((item) => (item.name ? `"${item.name}" <${item.email}>` : `<${item.email}>`)).join(', ')}`] : []
    }
    const idList = (name: string, key: string): string[] => {
      const value = input[key] as string[] | undefined
      return value?.length ? [`${name}: ${value.map((id) => `<${id}>`).join(' ')}`] : []
    }
    const values = input.bodyValues as Record<string, { value: string }>
    const parts = [`Content-Type: text/plain; charset=utf-8\r\n\r\n${values.text.value}`]
    if (values.html) parts.push(`Content-Type: text/html; charset=utf-8\r\n\r\n${values.html.value}`)
    const files = ((input.attachments as Array<{ blobId: string; name: string; type: string }> | undefined) ?? []).map(
      (file) => `Content-Type: ${file.type}; name="${file.name}"\r\nContent-Disposition: attachment; filename="${file.name}"\r\nContent-Transfer-Encoding: base64\r\n\r\n${Buffer.from(this.blobs.get(file.blobId) ?? []).toString('base64')}`,
    )
    const alternative = `Content-Type: multipart/alternative; boundary="alt"\r\n\r\n${parts.map((part) => `--alt\r\n${part}\r\n`).join('')}--alt--`
    return [
      ...list('From', 'from'),
      ...list('To', 'to'),
      ...list('Cc', 'cc'),
      ...list('Bcc', 'bcc'),
      `Subject: ${String(input.subject)}`,
      ...idList('Message-ID', 'messageId'),
      ...idList('In-Reply-To', 'inReplyTo'),
      ...idList('References', 'references'),
      `Date: ${new Date((input.sentAt as string | undefined) ?? this.now()).toUTCString()}`,
      'MIME-Version: 1.0',
      `Content-Type: multipart/mixed; boundary="mix"`,
      '',
      `${[alternative, ...files].map((part) => `--mix\r\n${part}\r\n`).join('')}--mix--\r\n`,
    ].join('\r\n')
  }

  private async fetch(url: string, init: RequestInit = {}, actor = 'person'): Promise<Response> {
    if (url.endsWith('/jmap/session')) {
      return Response.json({
        apiUrl: `${BASE}/jmap/api`,
        uploadUrl: `${BASE}/jmap/upload/{accountId}/`,
        downloadUrl: `${BASE}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
        primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' },
        capabilities: { 'urn:ietf:params:jmap:core': { maxSizeUpload: this.maxSizeUpload } },
        accounts: {
          acct1: {
            accountCapabilities: {
              'urn:ietf:params:jmap:submission': this.futureRelease
                ? { maxDelayedSend: 2_592_000, submissionExtensions: { FUTURERELEASE: [] } }
                : { maxDelayedSend: 0, submissionExtensions: {} },
            },
          },
        },
      })
    }
    if (url.includes('/jmap/upload/')) {
      if (this.failUploads) return new Response('', { status: 500 })
      this.uploads += 1
      const bytes = new Uint8Array(await new Response(init.body).arrayBuffer())
      return Response.json({ blobId: this.addBlob(bytes), size: bytes.length })
    }
    if (url.includes('/jmap/download/')) {
      this.downloads += 1
      const bytes = this.blobs.get(url.split('/')[6])
      return bytes ? new Response(bytes) : new Response('', { status: 404 })
    }
    const { methodCalls } = JSON.parse(String(init.body)) as { methodCalls: Call[] }
    const writes = methodCalls.some(([name]) => /\/(set|import)$/.test(name))
    await this.gate?.(actor, writes ? 'write' : 'read')
    const results: Array<[string, Args, string]> = []
    const created = new Map<string, string>()
    let lost = false
    for (const [name, args, tag] of methodCalls) {
      await this.between?.(name)
      this.calls.push([name, args, tag])
      const fault = this.fault?.(name, args)
      if (fault === 'lose-request') throw new TypeError('Network down')
      if (fault === 'refuse' || fault === 'full') {
        const keys = Object.keys((args.create ?? args.emails ?? {}) as Args)
        const destroy = (args.destroy ?? []) as string[]
        results.push([name, { notCreated: Object.fromEntries(keys.map((key) => [key, { type: fault === 'full' ? 'overQuota' : 'forbidden', description: 'Refused.' }])), notUpdated: Object.fromEntries(Object.keys((args.update ?? {}) as Args).map((id) => [id, { type: 'serverFail' }])), notDestroyed: Object.fromEntries(destroy.map((id) => [id, { type: 'serverFail' }])) }, tag])
        continue
      }
      if (args.ifInState && args.ifInState !== this.state) {
        results.push(['error', { type: 'stateMismatch' }, tag])
        continue
      }
      if (args.ifInState && this.splitWrites) await this.gate?.(actor, 'commit')
      const closed = name === 'EmailSubmission/set' && this.splitCancels ? await this.leaveQueue(args, actor) : false
      results.push([name, this.run(name, name === 'Email/import' ? await this.encrypted(args) : this.resolve(args, results), created), tag])
      if (fault === 'lose-answer' || closed) lost = true
    }
    if (lost) throw new TypeError('Network down')
    return Response.json({ methodResponses: results })
  }

  private async encrypted(args: Args): Promise<Args> {
    if (!this.encryptImport) return args
    const emails: Args = {}
    for (const [key, value] of Object.entries(args.emails as Record<string, { blobId: string; keywords: Record<string, boolean> }>)) {
      const raw = await this.encryptImport(new TextDecoder().decode(this.blobs.get(value.blobId)))
      emails[key] = { ...value, blobId: this.addBlob(new TextEncoder().encode(raw)), keywords: { ...value.keywords, $hasattachment: true } }
    }
    return { ...args, emails }
  }

  private structureOf(email: StoredEmail): Args {
    const raw = this.raw(email)
    const type = field(raw, 'Content-Type').split(';')[0] || 'text/plain'
    const armored = raw.match(/-----BEGIN PGP MESSAGE-----[\s\S]*-----END PGP MESSAGE-----/)?.[0]
    if (type !== 'multipart/encrypted' || !armored) return { type }
    return { type, subParts: [{ type: 'application/pgp-encrypted' }, { type: 'application/octet-stream', blobId: this.addBlob(new TextEncoder().encode(armored)) }] }
  }

  private async leaveQueue(args: Args, actor: string): Promise<boolean> {
    const items = Object.keys((args.update ?? {}) as Args).flatMap((id) => this.submissions.get(id) ?? [])
    const leaving = items.filter((item) => item.undoStatus === 'pending' && !item.leaving)
    if (!leaving.length) return false
    for (const item of leaving) item.leaving = true
    const closed = await Promise.resolve(this.gate?.(actor, 'commit')).then(
      () => false,
      () => true,
    )
    for (const item of leaving) item.leaving = false
    return closed
  }

  private statusOf(item: StoredSubmission): StoredSubmission['undoStatus'] {
    return item.leaving ? 'final' : item.undoStatus
  }

  private resolve(args: Args, results: Array<[string, Args, string]>): Args {
    const ref = args['#ids'] as { resultOf: string; path: string } | undefined
    if (!ref) return args
    const source = results.find(([, , tag]) => tag === ref.resultOf)?.[1] ?? {}
    const list = (source.list as Args[] | undefined) ?? []
    const key = ref.path.split('/').at(-1) as string
    return { ...args, ids: ref.path === '/ids' ? source.ids : [...new Set(list.flatMap((item) => item[key] as string | string[]))] }
  }

  private matches(email: StoredEmail, filter: Args): boolean {
    if (filter.operator) {
      const conditions = filter.conditions as Args[]
      return filter.operator === 'AND' ? conditions.every((item) => this.matches(email, item)) : conditions.some((item) => this.matches(email, item))
    }
    if (filter.hasKeyword) return Boolean(email.keywords[filter.hasKeyword as string])
    if (filter.notKeyword) return !email.keywords[filter.notKeyword as string]
    if (filter.inMailbox) return Boolean(email.mailboxIds[filter.inMailbox as string])
    if (filter.before) return Date.parse(email.receivedAt) < Date.parse(filter.before as string)
    throw new Error(`Unknown filter ${JSON.stringify(filter)}`)
  }

  private patch(id: string, patch: Args): void {
    const email = this.emails.get(id)
    if (!email) return
    this.version += 1
    for (const [path, value] of Object.entries(patch)) {
      if (path === 'mailboxIds' || path === 'keywords') {
        email[path] = { ...(value as Record<string, boolean>) }
        continue
      }
      const [group, key] = path.split('/') as ['mailboxIds' | 'keywords', string]
      if (value === null) delete email[group][key]
      else email[group][key] = true
    }
  }

  private run(name: string, args: Args, created: Map<string, string>): Args {
    const wanted = ((args.ids as string[] | undefined) ?? []).map((id) => (id.startsWith('#') ? created.get(id.slice(1)) ?? id : id))
    if (name === 'Identity/get') return { list: [{ id: 'id1', email: 'mira@mail.example.test' }] }
    if (name === 'Email/get') return { state: this.state, list: wanted.flatMap((id) => {
      const email = this.emails.get(id)
      if (!email) return []
      const structure = (args.properties as string[] | undefined)?.includes('bodyStructure') ? { bodyStructure: this.structureOf(email), preview: this.raw(email).split('\r\n\r\n')[1]?.slice(0, 80) } : {}
      return [{ ...structuredClone(email), ...structure }]
    }) }
    if (name === 'Thread/get') {
      return { list: wanted.map((id) => ({ id, emailIds: [...this.emails.values()].filter((email) => email.threadId === id).map((email) => email.id) })) }
    }
    if (name === 'Email/query') {
      const found = [...this.emails.values()].filter((email) => this.matches(email, args.filter as Args)).map((email) => email.id)
      const start = (args.position as number | undefined) ?? 0
      return { ids: found.slice(start, start + ((args.limit as number | undefined) ?? found.length)) }
    }
    if (name === 'Email/import') {
      const made: Args = {}
      for (const [key, value] of Object.entries(args.emails as Record<string, { blobId: string; mailboxIds: Record<string, boolean>; keywords: Record<string, boolean>; receivedAt?: string }>)) {
        const email = this.add(value.blobId, value.mailboxIds, value.keywords, value.receivedAt ?? new Date(this.now()).toISOString())
        created.set(key, email.id)
        made[key] = { id: email.id }
      }
      return { created: made }
    }
    if (name === 'Email/set') {
      const made: Args = {}
      for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, Args>)) {
        const blobId = this.addBlob(new TextEncoder().encode(this.compose(value)))
        const email = this.add(blobId, value.mailboxIds as Record<string, boolean>, value.keywords as Record<string, boolean>, new Date(this.now()).toISOString())
        created.set(key, email.id)
        made[key] = { id: email.id }
      }
      const updated: Args = {}
      const notUpdated: Args = {}
      for (const [id, patch] of Object.entries((args.update ?? {}) as Record<string, Args>)) {
        if (this.emails.has(id)) {
          this.patch(id, patch)
          updated[id] = null
        } else notUpdated[id] = { type: 'notFound' }
      }
      const destroyed: string[] = []
      const notDestroyed: Args = {}
      for (const id of (args.destroy ?? []) as string[]) {
        if (this.remove(id)) destroyed.push(id)
        else notDestroyed[id] = { type: 'notFound' }
      }
      return { created: made, updated, notUpdated, destroyed, notDestroyed }
    }
    if (name === 'EmailSubmission/set') return this.submit(args, created)
    if (name === 'EmailSubmission/query') {
      const { undoStatus, emailIds } = args.filter as { undoStatus?: string; emailIds?: string[] }
      const found = [...this.submissions.values()].filter((item) => (!undoStatus || this.statusOf(item) === undoStatus) && (!emailIds || emailIds.includes(item.emailId)))
      return { ids: found.slice(0, args.limit as number).map((item) => item.id) }
    }
    if (name === 'EmailSubmission/get') {
      return {
        list: wanted.flatMap((id) => {
          const item = this.submissions.get(id)
          if (!item) return []
          const deliveryStatus = Object.fromEntries(item.envelope.rcptTo.map(({ email }) => [email, { delivered: item.refused.includes(email) ? 'no' : 'queued', smtpReply: item.refused.includes(email) ? '550 5.1.1 Unknown' : '250 2.0.0 Queued' }]))
          return [{ id, emailId: item.emailId, sendAt: item.sendAt, undoStatus: this.statusOf(item), envelope: item.envelope, deliveryStatus }]
        }),
      }
    }
    return {}
  }

  private submit(args: Args, created: Map<string, string>): Args {
    const made: Args = {}
    for (const [key, value] of Object.entries((args.create ?? {}) as Record<string, { emailId: string; envelope: StoredSubmission['envelope'] }>)) {
      const emailId = value.emailId.startsWith('#') ? created.get(value.emailId.slice(1)) ?? '' : value.emailId
      const email = this.emails.get(emailId)
      if (!email) continue
      const hold = (value.envelope.mailFrom as { parameters?: { HOLDFOR?: string; HOLDUNTIL?: string } }).parameters
      const wait = Number(hold?.HOLDFOR ?? 0) * 1000
      const until = hold?.HOLDUNTIL ? Date.parse(hold.HOLDUNTIL) : this.now() + wait
      const id = `sub${(this.serial += 1)}`
      this.submissions.set(id, {
        id,
        emailId,
        undoStatus: hold ? 'pending' : 'final',
        sendAt: new Date(until).toISOString(),
        envelope: value.envelope,
        delivered: this.raw(email).replace(/^Bcc: .*\r\n/im, ''),
        refused: this.refusedRecipients,
      })
      created.set(key, id)
      made[key] = { id }
      const after = (args.onSuccessUpdateEmail as Record<string, Args> | undefined)?.[`#${key}`]
      if (after) this.patch(emailId, after)
    }
    const updated: Args = {}
    const notUpdated: Args = {}
    for (const id of Object.keys((args.update ?? {}) as Args)) {
      const item = this.submissions.get(id)
      if (item && this.statusOf(item) === 'pending') {
        item.undoStatus = 'canceled'
        updated[id] = null
      } else notUpdated[id] = { type: 'cannotUnsend' }
    }
    return { created: made, updated, notUpdated }
  }
}
