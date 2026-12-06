import { assertSafeEndpoint } from './oidc'
import type { MailAddress, MailMessage, MailboxRole } from './types'

export interface JmapSession {
  apiUrl: string
  downloadUrl?: string
  accountId: string
  username: string
}

interface JmapBodyPart {
  partId?: string
  blobId?: string
  type?: string
  name?: string | null
  size?: number
  subParts?: JmapBodyPart[]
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
  attachments?: JmapBodyPart[]
  bodyStructure?: JmapBodyPart
  bodyValues?: Record<string, { value: string }>
}

const SAFE_BLOB_ID_PATTERN = /^[A-Za-z0-9._-]{1,256}$/
const MAX_PGP_BLOB_BYTES = 2 * 1024 * 1024
const MAX_BODY_STRUCTURE_NODES = 256

function isSafePathToken(value: string): boolean {
  return SAFE_BLOB_ID_PATTERN.test(value) && value !== '.' && value !== '..' && !value.includes('..')
}

async function readBoundedBytes(response: Response, maxBytes: number): Promise<Uint8Array | null> {
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.byteLength <= maxBytes ? bytes : null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (!value) continue
      total += value.byteLength
      if (total > maxBytes) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  const merged = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    merged.set(chunk, offset)
    offset += chunk.byteLength
  }
  return merged
}

function findPgpMimeBlobId(structure?: JmapBodyPart, attachments?: JmapBodyPart[]): string | null {
  const queue: JmapBodyPart[] = []
  if (structure) queue.push(structure)
  let visited = 0
  while (queue.length > 0 && visited < MAX_BODY_STRUCTURE_NODES) {
    const part = queue.shift()
    if (!part) continue
    visited += 1
    if (part.type?.toLowerCase() === 'multipart/encrypted' && Array.isArray(part.subParts)) {
      const hasPgpVersion = part.subParts.some(
        (sub) => sub.type?.toLowerCase() === 'application/pgp-encrypted',
      )
      const cipherPart = part.subParts.find(
        (sub) =>
          sub.type?.toLowerCase() === 'application/octet-stream' &&
          typeof sub.blobId === 'string' &&
          (typeof sub.size !== 'number' || sub.size <= MAX_PGP_BLOB_BYTES),
      )
      if (hasPgpVersion && cipherPart?.blobId && isSafePathToken(cipherPart.blobId)) {
        return cipherPart.blobId
      }
    }
    if (Array.isArray(part.subParts)) {
      for (const child of part.subParts) {
        if (queue.length + visited >= MAX_BODY_STRUCTURE_NODES) break
        queue.push(child)
      }
    }
  }
  if (Array.isArray(attachments)) {
    const pgpAtt = attachments.find(
      (att) =>
        typeof att.blobId === 'string' &&
        isSafePathToken(att.blobId) &&
        (typeof att.size !== 'number' || att.size <= MAX_PGP_BLOB_BYTES) &&
        (att.name?.toLowerCase().endsWith('.asc') || att.type?.toLowerCase() === 'application/pgp-encrypted'),
    )
    if (pgpAtt?.blobId) return pgpAtt.blobId
  }
  return null
}

const SINGLE_EMAIL_PATTERN = /^[^\s<>,"'\\@;:]+@[^\s<>,"'\\@;:]+\.[^\s<>,"'\\@;:]+$/

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export const MAX_DISPLAY_NAME_LENGTH = 64
export const MAX_SIGNATURE_LENGTH = 2000

export interface MailIdentity {
  id: string
  email: string
  name: string
  textSignature: string
}

const UNSAFE_TEXT_PATTERN = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u

export function hasUnsafeTextChars(value: string): boolean {
  return UNSAFE_TEXT_PATTERN.test(value)
}

export function cleanIdentityInput(input: { name: string; textSignature: string }): {
  name: string
  textSignature: string
} {
  const name = input.name.trim()
  if (name.length > MAX_DISPLAY_NAME_LENGTH || hasUnsafeTextChars(name)) {
    throw new Error(`Use up to ${MAX_DISPLAY_NAME_LENGTH} characters on one line for your name.`)
  }
  const textSignature = input.textSignature.replace(/\r\n?/g, '\n').replace(/\s+$/, '')
  if (textSignature.length > MAX_SIGNATURE_LENGTH) {
    throw new Error(`Use up to ${MAX_SIGNATURE_LENGTH} characters for the signature.`)
  }
  for (const line of textSignature.split('\n')) {
    if (hasUnsafeTextChars(line.replace(/\t/g, ' '))) {
      throw new Error('The signature contains characters that cannot be sent.')
    }
  }
  return { name, textSignature }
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

  constructor(baseUrl: string, accessToken: string, fetchImpl?: typeof fetch) {
    this.baseUrl = assertSafeEndpoint(baseUrl)
    this.accessToken = accessToken
    this.fetchImpl = fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
  }

  async discover(): Promise<JmapSession> {
    if (this.session) return this.session
    const fetcher = this.fetchImpl
    const sessionUrl = new URL('/jmap/session', this.baseUrl)
    let response = await fetcher(sessionUrl.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.accessToken}` },
      credentials: 'omit',
      redirect: 'error',
    })
    if (response.status === 404) {
      const discoveryUrl = new URL('/.well-known/jmap', this.baseUrl)
      response = await fetcher(discoveryUrl.toString(), {
        method: 'GET',
        headers: { Authorization: `Bearer ${this.accessToken}` },
        credentials: 'omit',
        redirect: 'error',
      })
    }
    if (!response.ok) {
      throw new Error(`JMAP session discovery failed with status ${response.status}.`)
    }
    const data = (await response.json()) as {
      apiUrl?: unknown
      downloadUrl?: unknown
      username?: unknown
      primaryAccounts?: Record<string, unknown>
    }
    if (typeof data.apiUrl !== 'string' || !data.apiUrl.trim()) {
      throw new Error('JMAP session is missing apiUrl.')
    }
    const resolvedApi = new URL(data.apiUrl, this.baseUrl)
    const apiParsed = assertSafeEndpoint(resolvedApi.toString())
    if (apiParsed.origin !== this.baseUrl.origin) {
      throw new Error('JMAP apiUrl origin does not match mail server origin.')
    }
    let downloadUrl: string | undefined
    if (typeof data.downloadUrl === 'string' && data.downloadUrl.trim()) {
      try {
        const candidate = data.downloadUrl
          .replaceAll('{accountId}', 'a')
          .replaceAll('{blobId}', 'b')
          .replaceAll('{name}', 'n')
          .replaceAll('{type}', 't')
        const resolvedDownload = assertSafeEndpoint(new URL(candidate, this.baseUrl).toString())
        if (resolvedDownload.origin === this.baseUrl.origin) {
          downloadUrl = data.downloadUrl
        }
      } catch {
        downloadUrl = undefined
      }
    }
    const accountId = data.primaryAccounts?.['urn:ietf:params:jmap:mail']
    if (typeof accountId !== 'string' || !accountId) {
      throw new Error('JMAP session has no primary mail account.')
    }
    this.session = {
      apiUrl: apiParsed.toString(),
      downloadUrl,
      accountId,
      username: typeof data.username === 'string' ? data.username : '',
    }
    return this.session
  }

  private async downloadPgpBlob(session: JmapSession, blobId: string): Promise<string | null> {
    if (!session.downloadUrl || !isSafePathToken(blobId) || !isSafePathToken(session.accountId)) {
      return null
    }
    const relative = session.downloadUrl
      .replaceAll('{accountId}', encodeURIComponent(session.accountId))
      .replaceAll('{blobId}', encodeURIComponent(blobId))
      .replaceAll('{name}', 'encrypted.asc')
      .replaceAll('{type}', encodeURIComponent('application/octet-stream'))
    const target = assertSafeEndpoint(new URL(relative, this.baseUrl).toString())
    if (target.origin !== this.baseUrl.origin) return null
    const fetcher = this.fetchImpl
    const res = await fetcher(target.toString(), {
      method: 'GET',
      headers: { Authorization: `Bearer ${this.accessToken}` },
      credentials: 'omit',
      redirect: 'error',
    })
    if (!res.ok) return null
    const contentLength = Number(res.headers.get('content-length') ?? '')
    if (Number.isFinite(contentLength) && contentLength > MAX_PGP_BLOB_BYTES) {
      return null
    }
    const buffer = await readBoundedBytes(res, MAX_PGP_BLOB_BYTES)
    if (!buffer) return null
    const text = new TextDecoder().decode(buffer).trim()
    if (
      text.startsWith('-----BEGIN PGP MESSAGE-----') &&
      text.endsWith('-----END PGP MESSAGE-----')
    ) {
      return text
    }
    return null
  }

  private async call(methodCalls: unknown[][]): Promise<Array<[string, Record<string, unknown>, string]>> {
    const session = await this.discover()
    const fetcher = this.fetchImpl
    const response = await fetcher(session.apiUrl, {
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
            'attachments',
            'bodyStructure',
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
    const messages: MailMessage[] = await Promise.all(
      rawEmails.map(async (item) => {
        const boxId = Object.keys(item.mailboxIds ?? {})[0]
        const mailbox = (boxId && roleById.get(boxId)) || 'inbox'
        const fromList = mapAddresses(item.from)
        const textPartId = item.textBody?.[0]?.partId
        const htmlPartId = item.htmlBody?.[0]?.partId
        const textBody = (textPartId && item.bodyValues?.[textPartId]?.value) || item.preview || ''
        const rawHtml = htmlPartId ? item.bodyValues?.[htmlPartId]?.value : undefined
        const trimmedText = textBody.trim()
        let pgpArmor: string | undefined =
          trimmedText.startsWith('-----BEGIN PGP MESSAGE-----') &&
          trimmedText.endsWith('-----END PGP MESSAGE-----')
            ? trimmedText
            : undefined
        if (!pgpArmor) {
          const pgpBlobId = findPgpMimeBlobId(item.bodyStructure, item.attachments)
          if (pgpBlobId) {
            try {
              pgpArmor = (await this.downloadPgpBlob(session, pgpBlobId)) ?? undefined
            } catch {
              pgpArmor = undefined
            }
          }
        }
        const hasPgpArmor = Boolean(pgpArmor)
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
          pgpArmor,
          security: {
            encrypted: false,
            decrypted: !hasPgpArmor,
            signed: false,
            verified: false,
          },
        }
      }),
    )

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

  async getIdentities(): Promise<MailIdentity[]> {
    const session = await this.discover()
    const responses = await this.call([['Identity/get', { accountId: session.accountId }, 'i0']])
    const list = responses.find((entry) => entry[0] === 'Identity/get')?.[1]?.list
    if (!Array.isArray(list)) return []
    return list
      .filter(
        (item): item is { id: string; email: string; name?: unknown; textSignature?: unknown } =>
          typeof item?.id === 'string' && item.id.length > 0 && typeof item?.email === 'string',
      )
      .map((item) => ({
        id: item.id,
        email: item.email,
        name: typeof item.name === 'string' ? item.name : '',
        textSignature: typeof item.textSignature === 'string' ? item.textSignature : '',
      }))
  }

  async updateIdentity(identityId: string, input: { name: string; textSignature: string }): Promise<void> {
    if (!identityId.trim()) {
      throw new Error('Identity ID is required.')
    }
    const clean = cleanIdentityInput(input)
    const session = await this.discover()
    await this.call([
      [
        'Identity/set',
        {
          accountId: session.accountId,
          update: { [identityId]: { name: clean.name, textSignature: clean.textSignature } },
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
    if (hasUnsafeTextChars(input.subject) || hasUnsafeTextChars(input.from.name)) {
      throw new Error('Message headers must not contain control characters.')
    }
    const session = await this.discover()
    const identityRes = await this.call([
      ['Identity/get', { accountId: session.accountId }, 'i0'],
    ])
    const identities = (identityRes[0]?.[1]?.list as Array<{ id?: string; email?: string }> | undefined) ?? []
    const matchedIdentity =
      identities.find((item) => typeof item.email === 'string' && item.email.toLowerCase() === cleanFrom.toLowerCase()) ??
      identities[0]
    const identityId = matchedIdentity?.id
    if (typeof identityId !== 'string' || !identityId) {
      throw new Error('No JMAP sending identity is available for this mailbox.')
    }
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
              identityId,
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
