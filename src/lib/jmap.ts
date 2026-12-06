import { assertSafeEndpoint } from './oidc'
import type { MailAddress, MailMessage, MailboxRole } from './types'

export interface JmapSession {
  apiUrl: string
  accountId: string
  username: string
}

interface JmapMailboxRecord {
  id: string
  name: string
  role?: string | null
}

interface JmapEmailRecord {
  id: string
  mailboxIds?: Record<string, boolean>
  keywords?: Record<string, boolean>
  from?: Array<{ name?: string | null; email?: string | null }>
  to?: Array<{ name?: string | null; email?: string | null }>
  receivedAt?: string
  subject?: string
  preview?: string
  textBody?: Array<{ partId: string }>
  htmlBody?: Array<{ partId: string }>
  bodyValues?: Record<string, { value: string }>
}

const SINGLE_EMAIL_PATTERN = /^[^\s<>,"'\\@;:]+@[^\s<>,"'\\@;:]+\.[^\s<>,"'\\@;:]+$/

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

function assertValidAddress(raw: string): string {
  const clean = raw.trim()
  if (hasControlChars(clean) || !SINGLE_EMAIL_PATTERN.test(clean)) {
    throw new Error('Email address is invalid.')
  }
  return clean
}

function mapRole(role: string | null | undefined, name: string): MailboxRole {
  const normalized = (role ?? name).toLowerCase()
  if (normalized === 'inbox') return 'inbox'
  if (normalized === 'sent') return 'sent'
  if (normalized === 'drafts') return 'drafts'
  if (normalized === 'trash') return 'trash'
  return 'archive'
}

function mapAddresses(list?: Array<{ name?: string | null; email?: string | null }>): MailAddress[] {
  if (!Array.isArray(list)) return []
  return list
    .filter((entry): entry is { name?: string | null; email: string } => typeof entry?.email === 'string')
    .map((entry) => ({
      name: (entry.name ?? '').trim() || entry.email,
      email: entry.email.trim(),
    }))
}

function assertJmapResponsesOk(responses: Array<[string, Record<string, unknown>, string]>): void {
  for (const [name, payload] of responses) {
    if (name === 'error') {
      const errType = typeof payload?.type === 'string' ? payload.type : 'unknown'
      throw new Error(`JMAP method error: ${errType}.`)
    }
    const notCreated = payload?.notCreated
    if (notCreated && typeof notCreated === 'object' && Object.keys(notCreated as object).length > 0) {
      throw new Error(`JMAP ${name} failed to create items.`)
    }
    const notUpdated = payload?.notUpdated
    if (notUpdated && typeof notUpdated === 'object' && Object.keys(notUpdated as object).length > 0) {
      throw new Error(`JMAP ${name} failed to update items.`)
    }
    const notDestroyed = payload?.notDestroyed
    if (notDestroyed && typeof notDestroyed === 'object' && Object.keys(notDestroyed as object).length > 0) {
      throw new Error(`JMAP ${name} failed to destroy items.`)
    }
  }
}

export class JmapClient {
  private readonly baseUrl: URL
  private readonly accessToken: string
  private readonly fetchImpl: typeof fetch
  private session: JmapSession | null = null

  constructor(baseUrl: string, accessToken: string, fetchImpl: typeof fetch = fetch) {
    this.baseUrl = assertSafeEndpoint(baseUrl)
    this.accessToken = accessToken
    this.fetchImpl = fetchImpl
  }

  async discover(): Promise<JmapSession> {
    if (this.session) return this.session
    const discoveryUrl = new URL('/.well-known/jmap', this.baseUrl)
    const response = await this.fetchImpl(discoveryUrl.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.accessToken}` },
      credentials: 'omit',
      redirect: 'error',
    })
    if (!response.ok) {
      throw new Error(`JMAP session discovery failed with status ${response.status}.`)
    }
    const data = (await response.json()) as {
      apiUrl?: unknown
      username?: unknown
      primaryAccounts?: Record<string, unknown>
    }
    if (typeof data.apiUrl !== 'string') {
      throw new Error('JMAP session is missing apiUrl.')
    }
    const apiParsed = assertSafeEndpoint(data.apiUrl)
    if (apiParsed.origin !== this.baseUrl.origin) {
      throw new Error('JMAP apiUrl origin does not match mail server origin.')
    }
    const accountId = data.primaryAccounts?.['urn:ietf:params:jmap:mail']
    if (typeof accountId !== 'string' || !accountId) {
      throw new Error('JMAP session has no primary mail account.')
    }
    this.session = {
      apiUrl: apiParsed.toString(),
      accountId,
      username: typeof data.username === 'string' ? data.username : '',
    }
    return this.session
  }

  private async call(methodCalls: unknown[][]): Promise<Array<[string, Record<string, unknown>, string]>> {
    const session = await this.discover()
    const response = await this.fetchImpl(session.apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        using: ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'],
        methodCalls,
      }),
      credentials: 'omit',
      redirect: 'error',
    })
    if (!response.ok) {
      throw new Error(`JMAP request failed with status ${response.status}.`)
    }
    const data = (await response.json()) as { methodResponses?: unknown }
    if (!Array.isArray(data.methodResponses)) {
      throw new Error('JMAP response is malformed.')
    }
    const responses = data.methodResponses as Array<[string, Record<string, unknown>, string]>
    assertJmapResponsesOk(responses)
    if (responses.length < methodCalls.length) {
      throw new Error('JMAP response returned fewer results than requested.')
    }
    return responses
  }

  async fetchMessages(limit = 50): Promise<{
    mailboxIds: Record<MailboxRole, string>
    messages: MailMessage[]
  }> {
    const session = await this.discover()
    const responses = await this.call([
      ['Mailbox/get', { accountId: session.accountId, properties: ['id', 'name', 'role'] }, 'm0'],
      [
        'Email/query',
        {
          accountId: session.accountId,
          sort: [{ property: 'receivedAt', isAscending: false }],
          limit,
        },
        'q0',
      ],
      [
        'Email/get',
        {
          accountId: session.accountId,
          '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' },
          properties: [
            'id',
            'mailboxIds',
            'keywords',
            'from',
            'to',
            'receivedAt',
            'subject',
            'preview',
            'textBody',
            'htmlBody',
            'bodyValues',
          ],
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
        },
        'e0',
      ],
    ])

    const mailboxResponse = responses.find((entry) => entry[0] === 'Mailbox/get')
    const emailResponse = responses.find((entry) => entry[0] === 'Email/get')

    const mailboxes = (mailboxResponse?.[1]?.list as JmapMailboxRecord[] | undefined) ?? []
    const roleById = new Map<string, MailboxRole>()
    const mailboxIds: Record<MailboxRole, string> = {
      inbox: '',
      sent: '',
      drafts: '',
      archive: '',
      trash: '',
    }
    for (const box of mailboxes) {
      const role = mapRole(box.role, box.name)
      roleById.set(box.id, role)
      if (!mailboxIds[role]) mailboxIds[role] = box.id
    }

    const rawEmails = (emailResponse?.[1]?.list as JmapEmailRecord[] | undefined) ?? []
    const messages: MailMessage[] = rawEmails.map((item) => {
      const boxId = Object.keys(item.mailboxIds ?? {})[0]
      const mailbox = (boxId && roleById.get(boxId)) || 'inbox'
      const fromList = mapAddresses(item.from)
      const textPartId = item.textBody?.[0]?.partId
      const htmlPartId = item.htmlBody?.[0]?.partId
      const textBody = (textPartId && item.bodyValues?.[textPartId]?.value) || item.preview || ''
      const rawHtml = htmlPartId ? item.bodyValues?.[htmlPartId]?.value : undefined
      const trimmedText = textBody.trim()
      const hasPgpArmor =
        trimmedText.startsWith('-----BEGIN PGP MESSAGE-----') &&
        trimmedText.endsWith('-----END PGP MESSAGE-----')
      return {
        id: item.id,
        mailbox,
        unread: !item.keywords?.$seen,
        from: fromList[0] ?? { name: 'Unknown sender', email: 'unknown@invalid' },
        to: mapAddresses(item.to),
        receivedAt: item.receivedAt ?? new Date().toISOString(),
        subject: item.subject ?? '(No subject)',
        preview: hasPgpArmor ? 'Encrypted message' : item.preview ?? textBody.slice(0, 120),
        textBody: hasPgpArmor ? '' : textBody,
        htmlBody: hasPgpArmor ? undefined : rawHtml,
        pgpArmor: hasPgpArmor ? trimmedText : undefined,
        security: {
          encrypted: false,
          decrypted: !hasPgpArmor,
          signed: false,
          verified: false,
        },
      }
    })

    return { mailboxIds, messages }
  }

  async moveToMailbox(messageId: string, targetMailboxId: string): Promise<void> {
    if (!messageId.trim() || !targetMailboxId.trim()) {
      throw new Error('Message ID and target mailbox ID are required.')
    }
    const session = await this.discover()
    await this.call([
      [
        'Email/set',
        {
          accountId: session.accountId,
          update: {
            [messageId]: {
              mailboxIds: { [targetMailboxId]: true },
            },
          },
        },
        'u0',
      ],
    ])
  }

  async sendMessage(input: {
    from: MailAddress
    to: string
    subject: string
    body: string
    sentMailboxId: string
  }): Promise<void> {
    if (!input.sentMailboxId.trim()) {
      throw new Error('Sent mailbox ID is required.')
    }
    const cleanFrom = assertValidAddress(input.from.email)
    const cleanTo = assertValidAddress(input.to)
    if (hasControlChars(input.subject) || hasControlChars(input.from.name)) {
      throw new Error('Message headers must not contain control characters.')
    }
    const session = await this.discover()
    await this.call([
      [
        'Email/set',
        {
          accountId: session.accountId,
          create: {
            draft0: {
              mailboxIds: { [input.sentMailboxId]: true },
              from: [{ name: input.from.name, email: cleanFrom }],
              to: [{ email: cleanTo }],
              subject: input.subject.trim(),
              textBody: [{ partId: 'body', type: 'text/plain' }],
              bodyValues: { body: { value: input.body } },
            },
          },
        },
        'c0',
      ],
      [
        'EmailSubmission/set',
        {
          accountId: session.accountId,
          create: {
            sub0: {
              emailId: '#draft0',
              envelope: {
                mailFrom: { email: cleanFrom },
                rcptTo: [{ email: cleanTo }],
              },
            },
          },
        },
        's0',
      ],
    ])
  }
}
