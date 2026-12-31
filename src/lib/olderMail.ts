import type * as OpenPGP from 'openpgp'
import { BCC_COPY_KEYWORD, JmapMethodError, type JmapEmailRecord } from './jmap'
import { parseMime, type MimeBody } from './mime'
import { decryptBytes } from './pgp'
import { COPY_PENDING_KEYWORD, COPY_WAITING_KEYWORD, HELD_PREFIX } from './sentCopies'

export const REPLACES_PREFIX = '$sesame_replaces_'
const LISTED_AT_ONCE = 200
const MOST_WAITING = 1000
const ATTEMPTS = 5
const PLACE_PROPERTIES = ['id', 'mailboxIds', 'keywords']
const COPY_PROPERTIES = ['id', 'blobId', 'subject', 'bodyStructure']
const LIST_PROPERTIES = [...PLACE_PROPERTIES, 'blobId', 'receivedAt', 'subject', 'preview', 'bodyStructure']
const ENGINE_KEYWORDS = ['$hasattachment', '$hasnoattachment']
const ENCRYPTED_TYPES = ['multipart/encrypted', 'application/pgp-encrypted', 'application/pkcs7-mime', 'application/x-pkcs7-mime']

type Responses = Array<[string, Record<string, unknown>, string]>

export interface OlderMailTransport {
  accountId(): Promise<string>
  call(methodCalls: unknown[][]): Promise<Responses>
  isSafeId(id: string): boolean
  read(blobId: string): Promise<Uint8Array | null>
  readArmor(item: JmapEmailRecord): Promise<string | null>
}

export interface OlderMailProgress {
  done: number
  total: number
}

export interface OlderMailRun {
  key: () => OpenPGP.PrivateKey | null
  onprogress: (progress: OlderMailProgress) => void
}

export interface OlderMailResult {
  encrypted: number
  left: number
  stopped: boolean
}

export class MailboxFullError extends Error {}

interface Pair {
  state: string
  original?: JmapEmailRecord
  copy?: JmapEmailRecord
}

function isEncrypted(item: JmapEmailRecord): boolean {
  return ENCRYPTED_TYPES.includes(item.bodyStructure?.type?.toLowerCase() ?? '') || Boolean(item.preview?.trimStart().startsWith('-----BEGIN PGP MESSAGE-----'))
}

function keywordsOf(item: JmapEmailRecord): string[] {
  return Object.keys(item.keywords ?? {}).filter((keyword) => item.keywords?.[keyword])
}

function replacedBy(item: JmapEmailRecord): string {
  return keywordsOf(item).find((keyword) => keyword.startsWith(REPLACES_PREFIX))?.slice(REPLACES_PREFIX.length) ?? ''
}

function isBeingSent(item: JmapEmailRecord): boolean {
  return keywordsOf(item).some((keyword) => [COPY_PENDING_KEYWORD, COPY_WAITING_KEYWORD, BCC_COPY_KEYWORD].includes(keyword) || keyword.startsWith(HELD_PREFIX))
}

function placeOf(item: JmapEmailRecord): { mailboxIds: Record<string, boolean>; keywords: Record<string, boolean> } {
  const mailboxes = Object.keys(item.mailboxIds ?? {}).filter((id) => item.mailboxIds?.[id])
  const keywords = keywordsOf(item).filter((keyword) => !keyword.startsWith(REPLACES_PREFIX) && !ENGINE_KEYWORDS.includes(keyword))
  return { mailboxIds: Object.fromEntries(mailboxes.sort().map((id) => [id, true])), keywords: Object.fromEntries(keywords.sort().map((keyword) => [keyword, true])) }
}

function samePlace(a: JmapEmailRecord, b: JmapEmailRecord): boolean {
  return JSON.stringify(placeOf(a)) === JSON.stringify(placeOf(b))
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && a.every((byte, index) => byte === b[index])
}

function sameText(a: string, b: string): boolean {
  return a.replace(/\r\n?/g, '\n').trim() === b.replace(/\r\n?/g, '\n').trim()
}

function sameContent(a: MimeBody, b: MimeBody): boolean {
  return (
    sameText(a.text, b.text) &&
    sameText(a.html, b.html) &&
    a.attachments.length === b.attachments.length &&
    a.attachments.every((file, index) => {
      const other = b.attachments[index]
      return file.name === other.name && file.type === other.type && file.contentId === other.contentId && sameBytes(file.bytes, other.bytes)
    })
  )
}

function parseStored(bytes: Uint8Array): MimeBody {
  const start = new TextDecoder('latin1').decode(bytes.subarray(0, 256 * 1024))
  const head = start.slice(0, Math.max(0, start.search(/\r?\n\r?\n/)))
  if (/^content-type:/im.test(head)) return parseMime(bytes)
  const type = new TextEncoder().encode('Content-Type: text/plain\r\n')
  const typed = new Uint8Array(type.byteLength + bytes.byteLength)
  typed.set(type)
  typed.set(bytes, type.byteLength)
  return parseMime(typed)
}

function listOf(responses: Responses, tag: string): JmapEmailRecord[] {
  const list = responses.find((entry) => entry[2] === tag)?.[1]?.list
  return Array.isArray(list) ? (list as JmapEmailRecord[]) : []
}

export class OlderMail {
  private readonly transport: OlderMailTransport

  constructor(transport: OlderMailTransport) {
    this.transport = transport
  }

  async encrypt({ key, onprogress }: OlderMailRun): Promise<OlderMailResult> {
    const { originals, copies } = await this.find()
    const result: OlderMailResult = { encrypted: 0, left: 0, stopped: false }
    for (const [index, original] of originals.entries()) {
      onprogress({ done: index, total: originals.length })
      const ownKey = key()
      if (!ownKey) return { ...result, stopped: true }
      if (await this.replace(original, copies.get(original.id), ownKey)) result.encrypted += 1
      else result.left += 1
    }
    return result
  }

  private async find(): Promise<{ originals: JmapEmailRecord[]; copies: Map<string, string> }> {
    const accountId = await this.transport.accountId()
    const found = new Map<string, JmapEmailRecord>()
    for (let position = 0; ; position += LISTED_AT_ONCE) {
      const responses = await this.transport.call([
        ['Email/query', { accountId, filter: { notKeyword: '$draft' }, sort: [{ property: 'receivedAt', isAscending: true }], position, limit: LISTED_AT_ONCE }, 'q0'],
        ['Email/get', { accountId, '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' }, properties: LIST_PROPERTIES, bodyProperties: ['type'] }, 'g0'],
      ])
      const page = listOf(responses, 'g0')
      for (const item of page) if (this.transport.isSafeId(item.id)) found.set(item.id, item)
      if (page.length < LISTED_AT_ONCE) break
    }
    const waiting = await this.waitingToBeSent()
    const copies = new Map<string, string>()
    for (const item of found.values()) {
      const original = replacedBy(item)
      if (!original) continue
      if (found.has(original)) copies.set(original, item.id)
      else await this.finish(item.id, original)
    }
    const originals = [...found.values()].filter((item) => item.blobId && !isEncrypted(item) && !isBeingSent(item) && !waiting.has(item.id) && !replacedBy(item))
    return { originals, copies }
  }

  private async waitingToBeSent(): Promise<Set<string>> {
    const accountId = await this.transport.accountId()
    const responses = await this.transport.call([
      ['EmailSubmission/query', { accountId, filter: { undoStatus: 'pending' }, limit: MOST_WAITING }, 'q1'],
      ['EmailSubmission/get', { accountId, '#ids': { resultOf: 'q1', name: 'EmailSubmission/query', path: '/ids' }, properties: ['id', 'emailId'] }, 'g1'],
    ])
    const list = listOf(responses, 'g1') as unknown as Array<{ emailId: string }>
    if (list.length >= MOST_WAITING) throw new Error('Too much mail is waiting to be sent.')
    return new Set(list.map((item) => item.emailId))
  }

  private async replace(original: JmapEmailRecord, earlierCopy: string | undefined, key: OpenPGP.PrivateKey): Promise<boolean> {
    const before = await this.transport.read(original.blobId as string)
    if (!before) return false
    const copy = earlierCopy ?? (await this.import(original))
    if (!copy) return false
    const matches = await this.holds(copy, before, original.subject ?? '', key)
    if (matches && (await this.settle(original.id, copy))) return true
    await this.discard(original.id, copy)
    return false
  }

  private async import(original: JmapEmailRecord): Promise<string | null> {
    const accountId = await this.transport.accountId()
    const { mailboxIds, keywords } = placeOf(original)
    const email = { blobId: original.blobId, mailboxIds, keywords: { ...keywords, [`${REPLACES_PREFIX}${original.id}`]: true }, receivedAt: original.receivedAt }
    const [, result] = (await this.transport.call([['Email/import', { accountId, emails: { o0: email } }, 'i0']]))[0]
    const id = (result.created as Record<string, { id?: unknown }> | null)?.o0?.id
    if (typeof id === 'string' && this.transport.isSafeId(id)) return id
    if ((result.notCreated as Record<string, { type?: unknown }> | null)?.o0?.type === 'overQuota') throw new MailboxFullError('The mailbox is full.')
    return null
  }

  private async holds(copy: string, before: Uint8Array, subject: string, key: OpenPGP.PrivateKey): Promise<boolean> {
    const accountId = await this.transport.accountId()
    const [item] = listOf(await this.transport.call([['Email/get', { accountId, ids: [copy], properties: COPY_PROPERTIES, bodyProperties: ['type', 'blobId', 'size', 'subParts'] }, 'c0']]), 'c0')
    const armored = item && (await this.transport.readArmor(item))
    if (!armored) return false
    try {
      const inside = parseMime((await decryptBytes(armored, key)).data)
      return sameText(inside.protectedSubject ?? item.subject ?? '', subject) && sameContent(parseStored(before), inside)
    } catch {
      return false
    }
  }

  private async pair(original: string, copy: string): Promise<Pair> {
    const accountId = await this.transport.accountId()
    const responses = await this.transport.call([['Email/get', { accountId, ids: [original, copy], properties: PLACE_PROPERTIES }, 'p0']])
    const state = responses[0]?.[1]?.state
    if (typeof state !== 'string') throw new Error('The mail server gave no state.')
    const list = listOf(responses, 'p0')
    return { state, original: list.find((item) => item.id === original), copy: list.find((item) => item.id === copy) }
  }

  private async settle(original: string, copy: string): Promise<boolean> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const now = await this.pair(original, copy)
      if (!now.copy) return false
      if (!now.original) {
        await this.finish(copy, original)
        return true
      }
      if (!samePlace(now.original, now.copy)) {
        const { mailboxIds, keywords } = placeOf(now.original)
        await this.set({ ifInState: now.state, update: { [copy]: { mailboxIds, keywords: { ...keywords, [`${REPLACES_PREFIX}${original}`]: true } } } })
        continue
      }
      await this.set({ ifInState: now.state, destroy: [original] })
    }
    return false
  }

  private async discard(original: string, copy: string): Promise<void> {
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const now = await this.pair(original, copy)
      if (!now.copy) return
      if (!now.original) return this.finish(copy, original)
      await this.set({ ifInState: now.state, destroy: [copy] })
    }
  }

  private async finish(copy: string, original: string): Promise<void> {
    await this.set({ update: { [copy]: { [`keywords/${REPLACES_PREFIX}${original}`]: null } } })
  }

  private async set(change: Record<string, unknown>): Promise<void> {
    const accountId = await this.transport.accountId()
    await this.transport.call([['Email/set', { accountId, ...change }, 'x0']]).catch((err: unknown) => {
      if (!(err instanceof JmapMethodError && err.type === 'stateMismatch')) throw err
    })
  }
}
