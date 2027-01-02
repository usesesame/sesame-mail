import { contentId } from './contentId'
import { MAILBOX_PROPERTIES, assignMailboxRoles, baseRole, cleanMailboxRecords, placeOf, type JmapMailboxRecord } from './mailboxes'
import { MAX_BLOCKED_SENDERS, MAX_RULES, cleanBlockEntry, foreignActiveScript, ruleFromServer, type MailRuleJson, type ServerRule, type VacationPatch, type VacationState } from './serverSettings'
import type { SentCopy, StoredMessage } from './e2ee'
import { OlderMail, type OlderMailResult, type OlderMailRun } from './olderMail'
import { COPY_PENDING_KEYWORD, SENT_COPY_KEYWORD, SentCopies, type CopyRecord, type FinishRequest, type Reclaimed } from './sentCopies'
import { fixedToken, type Credentials } from './liveTokens'
import { assertSafeEndpoint } from './oidc'
import { HEADER_PROPERTIES, readHeaderInfo } from './mailHeaders'
import type { FolderRole, MailAddress, MailMessage, MailboxRole, SystemRole } from './types'
import { LOCKED_PREVIEW } from './types'

export interface JmapSession {
  apiUrl: string
  downloadUrl?: string
  uploadUrl?: string
  accountId: string
  username: string
  futureRelease: boolean
  maxDelayedSendSeconds: number
  maxSizeUpload: number
  eventSourceUrl?: string
  maxObjectsInGet: number
  maxObjectsInSet: number
}

export class JmapMethodError extends Error {
  readonly type: string

  constructor(type: string) {
    super(`JMAP method error: ${type}.`)
    this.name = 'JmapMethodError'
    this.type = type
  }
}

export class JmapHttpError extends Error {
  readonly status: number

  constructor(message: string, status: number) {
    super(message)
    this.name = 'JmapHttpError'
    this.status = status
  }
}

export function isAuthFailure(err: unknown): boolean {
  return err instanceof JmapHttpError && (err.status === 401 || err.status === 403)
}

export interface TrashDeletion {
  destroyed: string[]
  kept: string[]
  failed: string[]
}

export interface ChangesResult {
  oldState: string
  newState: string
  hasMoreChanges: boolean
  created: string[]
  updated: string[]
  destroyed: string[]
}

export interface MailboxSnapshot {
  state: string
  list: JmapMailboxRecord[]
}

export interface EmailBatch {
  state: string
  records: JmapEmailRecord[]
  notFound: string[]
}

export interface QueryPage extends EmailBatch {
  ids: string[]
  limit: number
  position: number
  total: number | null
}

export const MAX_RECIPIENTS = 50
export const MAX_ATTACHMENT_TOTAL_BYTES = 25 * 1024 * 1024
export const MAX_ATTACHMENT_NAME_LENGTH = 200
export const SEND_LATER_LIMIT_SECONDS = 7 * 24 * 60 * 60
export const MAX_ENCRYPTED_MESSAGE_BYTES = 50 * 1024 * 1024
export const BCC_COPY_KEYWORD = '$sesame_bcc_copy'
export const GROUP_MIN_HOLD_SECONDS = 5
export const ATTACHMENT_SIZE_MESSAGE = 'Attachments can add up to 25 MB.'
export const GROUP_NEEDS_HOLD_MESSAGE = 'Encrypted mail with Bcc needs a server that can hold mail. Remove Bcc and try again.'
export const COPY_NOT_SAVED_MESSAGE = "Your encrypted copy couldn't be saved, so the message wasn't sent. Try again."
export const GROUP_MAYBE_SENT_MESSAGE = 'Some recipients may have the message. Check Sent before you send it again.'

export interface OutgoingAttachment {
  blobId: string
  name: string
  type: string
  size: number
}

export interface EmailPatch {
  mailboxIds?: string[]
  addMailboxes?: string[]
  removeMailboxes?: string[]
  keywords?: Record<string, boolean>
}

export interface EmailPlace {
  mailboxIds: string[]
  keywords: string[]
}

export interface OutgoingMessage {
  from: MailAddress
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  html: string
  text: string
  attachments: OutgoingAttachment[]
  inReplyTo?: string[]
  references?: string[]
}

export interface StorageMessage {
  id: string
  subject: string
  from: string
  receivedAt: string
  size: number
  mailbox: MailboxRole
}

export type SubmissionCancelResult = 'canceled' | 'canceled-in-sent' | 'already-sent'

export interface SubmissionCancelOutcome {
  status: SubmissionCancelResult
  emailId: string | null
  copyLeft: boolean
}

export interface ScheduledSend {
  submissionId: string
  mainSubmissionId: string | null
  submissionIds: string[]
  submissionRecipients: string[][]
  copyEmailIds: string[]
  emailId: string
  sendAt: string
  subject: string
  to: string[]
  copyOf?: string
}

function envelopeRecipients(value: unknown): string[] {
  const rcpt = (value as { rcptTo?: unknown } | null)?.rcptTo
  if (!Array.isArray(rcpt)) return []
  return rcpt.flatMap((entry) => {
    const email = (entry as { email?: unknown } | null)?.email
    return typeof email === 'string' && email.length <= 254 ? [email] : []
  })
}

const SCHEDULED_MIN_LEAD_MS = 60_000

function submissionAdvice(type: string, description: unknown): string | null {
  if (typeof description !== 'string' || description.length > 300) return null
  const paused = 'Outbound mail is temporarily paused for this mailbox'
  const review = 'Sending paused. Ask for a review in Help.'
  if (type === 'forbiddenMailFrom' && description === `Server rejected MAIL-FROM: 550 5.7.1 ${paused}`) return review
  if (type === 'forbiddenToSend' && description === 'Server rejected DATA: 451 4.7.1 Sending outside Sesame is paused for everyone. Try again later.') {
    return 'Sending outside Sesame is paused for everyone right now. Your message is not sent. Try again later.'
  }
  const prefix = 'Server rejected DATA: 550 5.7.1 '
  if (type !== 'forbiddenToSend' || !description.startsWith(prefix)) return null
  const reason = description.slice(prefix.length)
  if (reason === paused) return review
  if (reason === 'Verify your email address in Account before sending outside Sesame.') {
    return 'Verify your email in Account security to send outside Sesame.'
  }
  const limit = /^Limit of ([1-9]\d{0,9}) external recipients in (60 minutes|24 hours)\. Try later or ask Support for a higher limit\.$/.exec(reason)
  if (limit) return `Your limit is ${limit[1]} external ${limit[1] === '1' ? 'recipient' : 'recipients'} in ${limit[2]}. Try later or ask for more in Help.`
  const burst = /^Sending paused\. This message exceeds the limit of ([1-9]\d{0,9}) external recipients in 60 minutes\. Contact Support for review\.$/.exec(reason)
  if (burst) return `Sending paused. This message exceeded ${burst[1]} external recipients in 60 minutes. Ask for a review in Help.`
  const large = /^Sending paused\. A message to more than ([1-9]\d{0,9}) external recipients pauses sending\. Contact Support for review\.$/.exec(reason)
  if (large) return `Sending paused. A message to more than ${large[1]} external recipients pauses sending. Ask for a review in Help.`
  return null
}

export interface RefusedRecipient {
  email: string
  retry: boolean
}

export function refusedMessage(refused: RefusedRecipient[], othersQueued: boolean): string {
  const names = [...new Set(refused.map(({ email }) => email))]
  const shown = names.slice(0, 3).join(', ')
  const list = names.length > 3 ? `${shown} and ${names.length - 3} more` : shown
  const advice = refused.every(({ retry }) => retry) ? 'Try again later.' : `Check the ${names.length === 1 ? 'address' : 'addresses'}.`
  return `${othersQueued ? "This won't reach" : 'Not sent to'} ${list}. ${advice}`
}

function refusedIn(deliveryStatus: unknown): RefusedRecipient[] {
  if (!deliveryStatus || typeof deliveryStatus !== 'object') return []
  return Object.entries(deliveryStatus as Record<string, { delivered?: unknown; smtpReply?: unknown } | null>)
    .filter(([, status]) => status?.delivered === 'no')
    .map(([email, status]) => ({ email: comparableAddress(email), retry: typeof status?.smtpReply === 'string' && status.smtpReply.startsWith('4') }))
}

function comparableAddress(email: string): string {
  const at = email.lastIndexOf('@')
  const domain = email.slice(at + 1)
  try {
    return `${email.slice(0, at)}@${new URL(`http://${domain}`).hostname}`.toLowerCase()
  } catch {
    return email.toLowerCase()
  }
}

function refusedAmong(recipients: string[], refused: RefusedRecipient[]): RefusedRecipient[] {
  return recipients.flatMap((email) => refused.filter((item) => item.email === comparableAddress(email)).map(({ retry }) => ({ email, retry })))
}

function refusalCheck(accountId: string, keys: string[]): unknown[] {
  return ['EmailSubmission/get', { accountId, ids: keys.map((key) => `#${key}`), properties: ['id', 'deliveryStatus'] }, REFUSAL_TAG]
}

const REFUSAL_TAG = 'r0'

export class SendFailedError extends Error {
  readonly draftId: string | null
  readonly stillInSent: boolean

  constructor(message: string, draftId: string | null, stillInSent = false) {
    super(message)
    this.name = 'SendFailedError'
    this.draftId = draftId
    this.stillInSent = stillInSent
  }
}

interface JmapBodyPart {
  partId?: string
  blobId?: string
  type?: string
  name?: string | null
  cid?: string | null
  size?: number
  subParts?: JmapBodyPart[]
}

export interface JmapEmailRecord {
  id: string
  threadId?: string
  blobId?: string
  hasAttachment?: boolean
  mailboxIds?: Record<string, boolean>
  keywords?: Record<string, boolean>
  from?: Array<{ name?: string | null; email?: string | null }>
  to?: Array<{ name?: string | null; email?: string | null }>
  cc?: Array<{ name?: string | null; email?: string | null }>
  bcc?: Array<{ name?: string | null; email?: string | null }>
  messageId?: string[] | null
  inReplyTo?: string[] | null
  references?: string[] | null
  size?: number
  receivedAt?: string
  subject?: string
  preview?: string
  textBody?: Array<{ partId: string }>
  htmlBody?: Array<{ partId: string; type?: string }>
  attachments?: JmapBodyPart[]
  bodyStructure?: JmapBodyPart
  bodyValues?: Record<string, { value: string }>
  [header: `header:${string}`]: unknown
}

const SAFE_BLOB_ID_PATTERN = /^[A-Za-z0-9._-]{1,256}$/
const KEYWORD_PATTERN = /^\$?[A-Za-z0-9_]{1,64}$/
const MAX_CHANGE_IDS = 10_000
const MAX_STATE_LENGTH = 256
const MOVE_ATTEMPTS = 10
const MAY_HAVE_MOVED = 'Some mail may have moved. Check the folder.'
const DELETE_ATTEMPTS = 10
export const PUSH_PING_SECONDS = 30

export const META_PROPERTIES = [
  'id',
  'threadId',
  'blobId',
  'mailboxIds',
  'keywords',
  'from',
  'to',
  'cc',
  'bcc',
  'messageId',
  'inReplyTo',
  'references',
  'size',
  'receivedAt',
  'subject',
  'preview',
  'hasAttachment',
  'attachments',
  'bodyStructure',
  ...HEADER_PROPERTIES,
]
const BODY_PROPERTIES = [...META_PROPERTIES, 'textBody', 'htmlBody', 'bodyValues']
const BODY_PART_PROPERTIES = ['partId', 'blobId', 'type', 'name', 'size', 'disposition', 'cid', 'subParts']

function cleanState(value: unknown): string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_STATE_LENGTH && !hasUnsafeTextChars(value) ? value : ''
}

function readTrash(payload: Record<string, unknown> | undefined, asked: string[], trashId: string): { state: string; onlyInTrash: string[]; kept: string[]; gone: string[] } {
  const state = cleanState(payload?.state)
  const { list, notFound: gone = [] } = (payload ?? {}) as { list?: JmapEmailRecord[]; notFound?: string[] }
  if (!state || !Array.isArray(list) || !Array.isArray(gone)) throw new Error('JMAP response is malformed.')
  const unanswered = new Set<unknown>(asked)
  const answeredOnce = [...list.map((item) => item?.id), ...gone].every((id) => unanswered.delete(id)) && !unanswered.size
  if (!answeredOnce) throw new Error('JMAP response is malformed.')
  const onlyInTrash: string[] = []
  const kept: string[] = []
  for (const { id, mailboxIds } of list) {
    const boxes = Object.entries(mailboxIds ?? {})
    if (!boxes.length || Array.isArray(mailboxIds) || !boxes.every(([box, on]) => isSafePathToken(box) && on === true)) throw new Error('JMAP response is malformed.')
    ;(boxes.length === 1 && boxes[0][0] === trashId ? onlyInTrash : kept).push(id)
  }
  return { state, onlyInTrash, kept, gone }
}

function cleanRecords(value: unknown): JmapEmailRecord[] {
  if (!Array.isArray(value)) return []
  return value.filter((item): item is JmapEmailRecord => {
    const id = (item as { id?: unknown } | null)?.id
    return typeof id === 'string' && SAFE_BLOB_ID_PATTERN.test(id) && id !== '.' && id !== '..' && !id.includes('..')
  })
}
const MAX_PGP_BLOB_BYTES = MAX_ENCRYPTED_MESSAGE_BYTES + 1024 * 1024
const MAX_PGP_ATTACHMENT_BYTES = 2 * 1024 * 1024
const MAX_BODY_STRUCTURE_NODES = 256

function trueKeys(value: unknown): string[] {
  const usable = value !== null && typeof value === 'object' && !Array.isArray(value) && Object.values(value).every((on) => on === true)
  if (!usable) throw new Error('JMAP response is malformed.')
  return Object.keys(value)
}

function emailUpdates(patches: Map<string, EmailPatch>): Array<[string, Record<string, unknown>]> {
  const entries: Array<[string, Record<string, unknown>]> = []
  for (const [id, patch] of patches) {
    if (!isSafePathToken(id)) continue
    const update: Record<string, unknown> = {}
    if (patch.mailboxIds) {
      const boxes = patch.mailboxIds.filter((box) => isSafePathToken(box))
      if (!boxes.length) continue
      update.mailboxIds = Object.fromEntries(boxes.map((box) => [box, true]))
    }
    for (const box of patch.removeMailboxes ?? []) if (isSafePathToken(box)) update[`mailboxIds/${box}`] = null
    for (const box of patch.addMailboxes ?? []) if (isSafePathToken(box)) update[`mailboxIds/${box}`] = true
    for (const [keyword, on] of Object.entries(patch.keywords ?? {})) {
      if (!KEYWORD_PATTERN.test(keyword)) throw new Error('This change cannot be saved.')
      update[`keywords/${keyword}`] = on ? true : null
    }
    if (Object.keys(update).length) entries.push([id, update])
  }
  return entries
}

function readPlaces(payload: Record<string, unknown> | undefined, asked: string[]): { state: string; places: Map<string, EmailPlace> } {
  const state = cleanState(payload?.state)
  const places = new Map<string, EmailPlace>()
  const list = Array.isArray(payload?.list) ? (payload.list as JmapEmailRecord[]) : []
  const notFound: unknown[] = Array.isArray(payload?.notFound) ? payload.notFound : []
  const unanswered = new Set<unknown>(asked)
  if (!state || ![...list.map((item) => item?.id), ...notFound].every((id) => unanswered.delete(id)) || unanswered.size) throw new Error('JMAP response is malformed.')
  for (const item of list) {
    const mailboxIds = trueKeys(item?.mailboxIds)
    if (!mailboxIds.length || !mailboxIds.every(isSafePathToken)) throw new Error('JMAP response is malformed.')
    places.set(item.id, { mailboxIds, keywords: trueKeys(item.keywords) })
  }
  return { state, places }
}

function isSafePathToken(value: string): boolean {
  return SAFE_BLOB_ID_PATTERN.test(value) && value !== '.' && value !== '..' && !value.includes('..')
}

async function readFirstBytes(response: Response, bytes: number): Promise<Uint8Array> {
  const reader = response.body?.getReader()
  if (!reader) return new Uint8Array(await response.arrayBuffer()).subarray(0, bytes)
  const first = new Uint8Array(bytes)
  let filled = 0
  while (filled < bytes) {
    const { done, value } = await reader.read()
    if (done) break
    first.set(value.subarray(0, bytes - filled), filled)
    filled += Math.min(value.byteLength, bytes - filled)
  }
  await reader.cancel().catch(() => {})
  return first.subarray(0, filled)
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

function findPgpMimeBlobId(structure?: JmapBodyPart): string | null {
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
  return null
}

const NOT_PGP_MESSAGE_TYPES = new Set(['application/pgp-signature', 'application/pgp-keys'])

function findPgpAttachmentBlobId(attachments?: JmapBodyPart[]): string | null {
  if (!Array.isArray(attachments)) return null
  const pgpAtt = attachments.find(
    (att) =>
      typeof att.blobId === 'string' &&
      isSafePathToken(att.blobId) &&
      (typeof att.size !== 'number' || att.size <= MAX_PGP_ATTACHMENT_BYTES) &&
      !NOT_PGP_MESSAGE_TYPES.has(att.type?.toLowerCase() ?? '') &&
      (att.name?.toLowerCase().endsWith('.asc') || att.type?.toLowerCase() === 'application/pgp-encrypted'),
  )
  return pgpAtt?.blobId ?? null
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

const MIME_TYPE_PATTERN = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,63}$/
const MESSAGE_ID_PATTERN = /^[^\s<>"]{1,250}@[^\s<>"]{1,250}$/

export function cleanAttachmentName(raw: string): string {
  const base = raw.split(/[\\/]/).pop() ?? ''
  const clean = Array.from(base)
    .filter((ch) => !UNSAFE_TEXT_PATTERN.test(ch) && ch !== '"')
    .join('')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, MAX_ATTACHMENT_NAME_LENGTH)
  return clean || 'attachment'
}

export function cleanMimeType(raw: string): string {
  const lower = raw.trim().toLowerCase()
  return MIME_TYPE_PATTERN.test(lower) ? lower : 'application/octet-stream'
}

function isSafeSize(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function cleanMessageIds(ids: string[] | undefined): string[] | undefined {
  if (!Array.isArray(ids)) return undefined
  const clean = ids.filter((id) => typeof id === 'string' && MESSAGE_ID_PATTERN.test(id)).slice(0, 20)
  return clean.length > 0 ? clean : undefined
}

export function validateOutgoing(message: OutgoingMessage, options: { requireRecipient: boolean }): OutgoingMessage {
  const from = assertValidAddress(message.from.email)
  if (hasUnsafeTextChars(message.subject) || hasUnsafeTextChars(message.from.name)) {
    throw new Error('The subject or name has characters that cannot be sent.')
  }
  const lists = [message.to, message.cc, message.bcc].map((list) =>
    list.map((raw) => raw.trim()).filter(Boolean).map(assertValidAddress),
  )
  const total = lists.reduce((sum, list) => sum + list.length, 0)
  if (options.requireRecipient && total === 0) throw new Error('Add at least one recipient.')
  if (total > MAX_RECIPIENTS) throw new Error(`Send to ${MAX_RECIPIENTS} people or fewer.`)
  let bytes = 0
  const attachments = message.attachments.map((att) => {
    if (!isSafePathToken(att.blobId)) throw new Error('An attachment could not be read.')
    if (!isSafeSize(att.size)) throw new Error('An attachment could not be read.')
    bytes += att.size
    return { blobId: att.blobId, name: cleanAttachmentName(att.name), type: cleanMimeType(att.type), size: att.size }
  })
  if (bytes > MAX_ATTACHMENT_TOTAL_BYTES) throw new Error('Attachments can add up to 25 MB.')
  return {
    from: { name: message.from.name.trim(), email: from },
    to: lists[0],
    cc: lists[1],
    bcc: lists[2],
    subject: message.subject.trim(),
    html: message.html,
    text: message.text,
    attachments,
    inReplyTo: cleanMessageIds(message.inReplyTo),
    references: cleanMessageIds(message.references),
  }
}

export function buildEmailCreate(
  message: OutgoingMessage,
  mailboxId: string,
  keywords: Record<string, boolean>,
): Record<string, unknown> {
  const email: Record<string, unknown> = {
    mailboxIds: { [mailboxId]: true },
    keywords,
    from: [message.from.name ? { name: message.from.name, email: message.from.email } : { email: message.from.email }],
    subject: message.subject,
    bodyValues: { text: { value: message.text } },
    textBody: [{ partId: 'text', type: 'text/plain' }],
  }
  if (message.to.length) email.to = message.to.map((email) => ({ email }))
  if (message.cc.length) email.cc = message.cc.map((email) => ({ email }))
  if (message.bcc.length) email.bcc = message.bcc.map((email) => ({ email }))
  if (message.html) {
    email.bodyValues = { text: { value: message.text }, html: { value: message.html } }
    email.htmlBody = [{ partId: 'html', type: 'text/html' }]
  }
  if (message.attachments.length) {
    email.attachments = message.attachments.map((att) => ({
      blobId: att.blobId,
      type: att.type,
      name: att.name,
      disposition: 'attachment',
    }))
  }
  if (message.inReplyTo) email.inReplyTo = message.inReplyTo
  if (message.references) email.references = message.references
  return email
}

function sameOriginTemplate(template: unknown, base: URL, fills: Record<string, string>): string | undefined {
  if (typeof template !== 'string' || !template.trim()) return undefined
  try {
    let candidate = template
    for (const [key, value] of Object.entries(fills)) candidate = candidate.replaceAll(`{${key}}`, value)
    const resolved = assertSafeEndpoint(new URL(candidate, base).toString())
    return resolved.origin === base.origin ? template : undefined
  } catch {
    return undefined
  }
}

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

export function assertValidAddress(raw: string): string {
  const clean = raw.trim()
  if (hasControlChars(clean) || !SINGLE_EMAIL_PATTERN.test(clean)) {
    throw new Error('Email address is invalid.')
  }
  return clean
}

function describeLimit(seconds: number): string {
  if (seconds >= 86_400) {
    const days = Math.floor(seconds / 86_400)
    return days === 1 ? '1 day' : `${days} days`
  }
  if (seconds >= 3_600) {
    const hours = Math.floor(seconds / 3_600)
    return hours === 1 ? '1 hour' : `${hours} hours`
  }
  const minutes = Math.max(1, Math.floor(seconds / 60))
  return minutes === 1 ? '1 minute' : `${minutes} minutes`
}

function draftAttachments(parts: JmapBodyPart[] | undefined): MailMessage['attachments'] {
  if (!Array.isArray(parts)) return undefined
  const list = parts
    .filter((part) => typeof part.blobId === 'string' && isSafePathToken(part.blobId) && isSafeSize(part.size))
    .slice(0, 50)
    .map((part) => ({
      blobId: part.blobId as string,
      name: cleanAttachmentName(part.name ?? ''),
      type: cleanMimeType(part.type ?? ''),
      size: part.size as number,
      ...(contentId(part.cid) ? { contentId: contentId(part.cid) } : {}),
    }))
  return list.length ? list : undefined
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

const MAIL_USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:submission'] as const
const SETTINGS_USING = ['urn:ietf:params:jmap:core', 'urn:ietf:params:jmap:mail', 'urn:ietf:params:jmap:sieve', 'urn:ietf:params:jmap:vacationresponse', 'urn:stalwart:jmap'] as const

export interface ServerSettingsSnapshot {
  vacation: VacationState | null
  rules: ServerRule[]
  blocked: Array<{ id: string; address: string }>
  foreignScript: string | null
}

function assertJmapResponsesOk(responses: Array<[string, Record<string, unknown>, string]>): void {
  for (const [name, payload] of responses) {
    if (name === 'error') {
      throw new JmapMethodError(typeof payload?.type === 'string' ? payload.type : 'unknown')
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

function holdParameters(
  session: JmapSession,
  input: { holdForSeconds?: number; holdUntil?: Date; now?: Date },
): { parameters: Record<string, string>; sendAt?: string } {
  const parameters: Record<string, string> = {}
  let sendAt: string | undefined
  if (input.holdUntil || input.holdForSeconds) {
    if (!session.futureRelease) throw new Error('This mail server cannot hold messages.')
    const limit = Math.min(SEND_LATER_LIMIT_SECONDS, session.maxDelayedSendSeconds)
    if (input.holdUntil) {
      const now = (input.now ?? new Date()).getTime()
      const at = input.holdUntil.getTime()
      if (!Number.isFinite(at) || at < now + 60_000 || at > now + limit * 1000) {
        throw new Error(`Pick a time between one minute and ${describeLimit(limit)} from now.`)
      }
      sendAt = new Date(Math.floor(at / 1000) * 1000).toISOString().replace('.000Z', 'Z')
      parameters.HOLDUNTIL = sendAt
    } else {
      const seconds = input.holdForSeconds ?? 0
      if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 60 || seconds > limit) {
        throw new Error('The undo delay is invalid.')
      }
      parameters.HOLDFOR = String(seconds)
    }
  }
  return { parameters, sendAt }
}

export class SendCanceledError extends Error {
  constructor() {
    super('Sending stopped because your key was locked.')
    this.name = 'SendCanceledError'
  }
}

export interface EncryptedGroupInput {
  from: string
  main: { raw: string; rcptTo: string[] }
  copies: Array<{ raw: string; rcptTo: string }>
  groupKeyword?: string
  draftsMailboxId: string
  sentMailboxId: string
  replaceId?: string
  holdForSeconds?: number
  holdUntil?: Date
  now?: Date
  stillCurrent?: () => boolean
}

export interface EncryptedGroupResult {
  emailId: string
  mainSubmissionId: string | null
  submissionIds: string[]
  submissionRecipients: string[][]
  copyEmailIds: string[]
  refused: RefusedRecipient[]
  sendAt?: string
}

export type GroupCancelResult = SubmissionCancelResult | 'partly-sent'

export interface GroupCancelOutcome {
  status: GroupCancelResult
  notCanceled: string[]
  mainCanceled: boolean
  emailId?: string | null
  copyLeft?: boolean
}

const GROUP_KEYWORD_PATTERN = /^\$sesame_group_[0-9a-f]{32}$/
const ORPHAN_COPY_AGE_MS = 60 * 60 * 1000

export interface SentDraft {
  emailId: string
  submissionId: string
  refused: RefusedRecipient[]
  submittedAt?: number
  sendAt?: string
  copyOf?: string
  copyUnfinished?: boolean
}

function storedHeaders(item: CopyRecord): StoredMessage['headers'] | null {
  const from = item.from?.[0]
  const messageId = cleanMessageIds(item.messageId ?? undefined)?.[0]
  const date = new Date(item.sentAt ?? item.receivedAt ?? '')
  if (!from?.email || !messageId || Number.isNaN(date.getTime())) return null
  const emails = (list: JmapEmailRecord['to']): string[] => mapAddresses(list).map((entry) => entry.email)
  return {
    from: { name: from.name?.trim() ?? '', email: from.email },
    to: emails(item.to),
    cc: emails(item.cc),
    bcc: emails(item.bcc),
    subject: item.subject ?? '',
    messageId,
    date,
    inReplyTo: cleanMessageIds(item.inReplyTo ?? undefined),
    references: cleanMessageIds(item.references ?? undefined),
  }
}

export function newGroupKeyword(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  return `$sesame_group_${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`
}

export class JmapClient {
  private readonly baseUrl: URL
  private readonly fetchImpl: typeof fetch
  private readonly fetchWhile: (wanted: () => boolean) => typeof fetch
  private session: JmapSession | null = null
  private discovery: Promise<JmapSession> | null = null
  private readonly copies = new SentCopies({
    accountId: async () => (await this.discover()).accountId,
    call: (methodCalls) => this.callUnchecked(methodCalls),
    isSafeId: isSafePathToken,
    read: (item) => this.readStored(item),
    upload: async (raw) => this.uploadRaw(new Blob([raw], { type: 'message/rfc822' }), await this.encryptedMessageLimit()),
  })
  private readonly older = new OlderMail({
    accountId: async () => (await this.discover()).accountId,
    call: (methodCalls) => this.callUnchecked(methodCalls),
    isSafeId: isSafePathToken,
    read: async (blobId) => this.downloadBlob(blobId, await this.encryptedMessageLimit(), 'message.eml', 'message/rfc822'),
    readArmor: async (item) => {
      const blobId = findPgpMimeBlobId(item.bodyStructure)
      return blobId ? this.downloadEncrypted(blobId) : null
    },
  })

  constructor(baseUrl: string, credentials: string | Credentials, fetchImpl?: typeof fetch) {
    this.baseUrl = assertSafeEndpoint(baseUrl)
    const signed = typeof credentials === 'string' ? fixedToken(credentials) : credentials
    const plain: typeof fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.fetchWhile = (wanted) => (input, init) =>
      signed.send(
        async (url, signedInit) => {
          if (!wanted()) throw new Error('Mail is not connected.')
          return plain(url, signedInit)
        },
        String(input),
        init ?? {},
      )
    this.fetchImpl = this.fetchWhile(() => true)
  }

  get accountId(): string | null {
    return this.session?.accountId ?? null
  }

  async discover(): Promise<JmapSession> {
    if (this.session) return this.session
    this.discovery ??= this.fetchSession().finally(() => {
      this.discovery = null
    })
    return this.discovery
  }

  private async fetchSession(): Promise<JmapSession> {
    const fetcher = this.fetchImpl
    const sessionUrl = new URL('/jmap/session', this.baseUrl)
    let response = await fetcher(sessionUrl.toString(), {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
    })
    if (response.status === 404) {
      const discoveryUrl = new URL('/.well-known/jmap', this.baseUrl)
      response = await fetcher(discoveryUrl.toString(), {
        method: 'GET',
        credentials: 'omit',
        redirect: 'error',
      })
    }
    if (!response.ok) {
      throw new JmapHttpError(`JMAP session discovery failed with status ${response.status}.`, response.status)
    }
    const data = (await response.json()) as {
      apiUrl?: unknown
      eventSourceUrl?: unknown
      downloadUrl?: unknown
      uploadUrl?: unknown
      username?: unknown
      primaryAccounts?: Record<string, unknown>
      accounts?: Record<string, { accountCapabilities?: Record<string, unknown> }>
      capabilities?: Record<string, unknown>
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
    const uploadUrl = sameOriginTemplate(data.uploadUrl, this.baseUrl, { accountId: 'a' })
    const submission = data.accounts?.[accountId]?.accountCapabilities?.['urn:ietf:params:jmap:submission'] as
      | { maxDelayedSend?: unknown; submissionExtensions?: unknown }
      | undefined
    const extensions =
      submission?.submissionExtensions && typeof submission.submissionExtensions === 'object'
        ? Object.keys(submission.submissionExtensions as object).map((key) => key.toUpperCase())
        : []
    const maxDelayed = isSafeSize(submission?.maxDelayedSend) ? submission.maxDelayedSend : 0
    const core = data.capabilities?.['urn:ietf:params:jmap:core'] as
      | { maxSizeUpload?: unknown; maxObjectsInGet?: unknown; maxObjectsInSet?: unknown }
      | undefined
    const maxSizeUpload = isSafeSize(core?.maxSizeUpload) && core.maxSizeUpload > 0 ? core.maxSizeUpload : MAX_ENCRYPTED_MESSAGE_BYTES
    const objectLimit = (value: unknown): number => (isSafeSize(value) && value > 0 ? Math.min(value, 500) : 100)
    const eventSourceUrl = sameOriginTemplate(data.eventSourceUrl, this.baseUrl, { types: 'Email', closeafter: 'no', ping: '60' })
    this.session = {
      apiUrl: apiParsed.toString(),
      downloadUrl,
      uploadUrl,
      accountId,
      username: typeof data.username === 'string' ? data.username : '',
      futureRelease: extensions.includes('FUTURERELEASE') && maxDelayed > 0,
      maxDelayedSendSeconds: maxDelayed,
      maxSizeUpload,
      eventSourceUrl,
      maxObjectsInGet: objectLimit(core?.maxObjectsInGet),
      maxObjectsInSet: objectLimit(core?.maxObjectsInSet),
    }
    return this.session
  }

  async openEventStream(signal: AbortSignal): Promise<Response | null> {
    const session = await this.discover()
    if (!session.eventSourceUrl) return null
    const relative = session.eventSourceUrl
      .replaceAll('{types}', 'Email,Mailbox')
      .replaceAll('{closeafter}', 'no')
      .replaceAll('{ping}', String(PUSH_PING_SECONDS))
    let target: URL
    try {
      target = assertSafeEndpoint(new URL(relative, this.baseUrl).toString())
    } catch {
      return null
    }
    if (target.origin !== this.baseUrl.origin) return null
    return this.fetchImpl(target.toString(), {
      method: 'GET',
      headers: { Accept: 'text/event-stream' },
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal,
    })
  }

  private async requestBlob(blobId: string, name: string, type: string): Promise<Response | null> {
    const session = await this.discover()
    if (!session.downloadUrl || !isSafePathToken(blobId) || !isSafePathToken(session.accountId)) {
      return null
    }
    const relative = session.downloadUrl
      .replaceAll('{accountId}', encodeURIComponent(session.accountId))
      .replaceAll('{blobId}', encodeURIComponent(blobId))
      .replaceAll('{name}', encodeURIComponent(name))
      .replaceAll('{type}', encodeURIComponent(type))
    const target = assertSafeEndpoint(new URL(relative, this.baseUrl).toString())
    if (target.origin !== this.baseUrl.origin) return null
    return this.fetchImpl(target.toString(), {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
    })
  }

  async downloadBlob(blobId: string, limit: number, name = 'blob', type = 'application/octet-stream'): Promise<Uint8Array | null> {
    const res = await this.requestBlob(blobId, name, type)
    return res?.ok ? this.blobBytes(res, limit) : null
  }

  private async blobBytes(res: Response, limit: number): Promise<Uint8Array | null> {
    const contentLength = Number(res.headers.get('content-length') ?? '')
    if (Number.isFinite(contentLength) && contentLength > limit) return null
    return readBoundedBytes(res, limit)
  }

  async downloadEncrypted(blobId: string, limit = MAX_PGP_BLOB_BYTES): Promise<string | null> {
    return this.encryptedText(await this.requestBlob(blobId, 'encrypted.asc', 'application/octet-stream'), limit)
  }

  async downloadPreview(blobId: string, limit: number): Promise<string | null> {
    return this.encryptedText(await this.requestPreview(blobId), limit)
  }

  async downloadStart(blobId: string, bytes: number): Promise<string | null> {
    const res = await this.requestPreview(blobId)
    if (!res?.ok) return null
    const text = new TextDecoder().decode(await readFirstBytes(res, bytes)).trimStart()
    return text.startsWith('-----BEGIN PGP MESSAGE-----') ? text : null
  }

  private async requestPreview(blobId: string): Promise<Response | null> {
    const res = await this.requestBlob(blobId, 'encrypted.asc', 'application/octet-stream')
    if (res && ([401, 408, 429].includes(res.status) || res.status >= 500)) {
      throw new JmapHttpError(`Download failed with status ${res.status}.`, res.status)
    }
    return res
  }

  private async encryptedText(res: Response | null, limit: number): Promise<string | null> {
    if (!res?.ok) return null
    const buffer = await this.blobBytes(res, limit)
    if (!buffer) return null
    const text = new TextDecoder().decode(buffer).trim()
    if (text.startsWith('-----BEGIN PGP MESSAGE-----') && text.endsWith('-----END PGP MESSAGE-----')) {
      return text
    }
    return null
  }

  private async call(methodCalls: unknown[][], using: readonly string[] = MAIL_USING): Promise<Array<[string, Record<string, unknown>, string]>> {
    const responses = await this.callUnchecked(methodCalls, using)
    assertJmapResponsesOk(responses)
    return responses
  }

  private async callUnchecked(methodCalls: unknown[][], using: readonly string[] = MAIL_USING, optionalTag?: string, fetcher = this.fetchImpl): Promise<Array<[string, Record<string, unknown>, string]>> {
    const session = await this.discover()
    const response = await fetcher(session.apiUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        using,
        methodCalls,
      }),
      credentials: 'omit',
      redirect: 'error',
    })
    if (!response.ok) {
      throw new JmapHttpError(`JMAP request failed with status ${response.status}.`, response.status)
    }
    const data = (await response.json()) as { methodResponses?: unknown }
    if (!Array.isArray(data.methodResponses)) {
      throw new Error('JMAP response is malformed.')
    }
    const responses = (data.methodResponses as Array<[string, Record<string, unknown>, string]>).filter(([name, , id]) => name !== 'error' || id !== optionalTag)
    for (const [name, payload] of responses) {
      if (name === 'error') {
        throw new JmapMethodError(typeof payload?.type === 'string' ? payload.type : 'unknown')
      }
    }
    const required = methodCalls.filter(([, , id]) => id !== optionalTag).length
    if (responses.filter(([, , id]) => id !== optionalTag).length < required) {
      throw new Error('JMAP response returned fewer results than requested.')
    }
    return responses
  }

  async fetchMessages(limit = 50): Promise<{
    mailboxIds: Record<SystemRole, string>
    messages: MailMessage[]
  }> {
    const session = await this.discover()
    const responses = await this.call([
      ['Mailbox/get', { accountId: session.accountId, properties: MAILBOX_PROPERTIES }, 'm0'],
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
          properties: BODY_PROPERTIES,
          bodyProperties: BODY_PART_PROPERTIES,
          fetchTextBodyValues: true,
          fetchHTMLBodyValues: true,
        },
        'e0',
      ],
    ])
    const mailboxResponse = responses.find((entry) => entry[0] === 'Mailbox/get')
    const emailResponse = responses.find((entry) => entry[0] === 'Email/get')
    const { placeById, ids } = assignMailboxRoles(cleanMailboxRecords(mailboxResponse?.[1]?.list))
    const messages = await this.mapRecords((emailResponse?.[1]?.list as JmapEmailRecord[] | undefined) ?? [], placeById, true)
    return { mailboxIds: ids, messages }
  }

  async mapRecords(records: JmapEmailRecord[], placeById: Map<string, FolderRole>, withBody: boolean): Promise<MailMessage[]> {
    const usable = records.filter((item) => isSafePathToken(String(item?.id ?? '')) && !item.keywords?.[BCC_COPY_KEYWORD])
    return Promise.all(usable.map((item) => this.mapEmail(item, placeById, withBody)))
  }

  private async mapEmail(item: JmapEmailRecord, placeById: Map<string, FolderRole>, withBody: boolean): Promise<MailMessage> {
    const mailboxIds = Object.keys(item.mailboxIds ?? {}).filter((key) => item.mailboxIds?.[key] === true && isSafePathToken(key))
    const mailbox = placeOf(mailboxIds, placeById)
    const fromList = mapAddresses(item.from)
    const isDraft = Boolean(item.keywords?.$draft)
    const serverPreview = typeof item.preview === 'string' ? item.preview : ''
    let textBody = ''
    let rawHtml: string | undefined
    let pgpArmor: string | undefined
    if (withBody) {
      const textPartId = item.textBody?.[0]?.partId
      const htmlPart = item.htmlBody?.[0]
      const htmlPartId = htmlPart?.type?.toLowerCase() === 'text/plain' ? undefined : htmlPart?.partId
      textBody = (textPartId && item.bodyValues?.[textPartId]?.value) || serverPreview
      rawHtml = htmlPartId ? item.bodyValues?.[htmlPartId]?.value : undefined
      const trimmedText = textBody.trim()
      pgpArmor =
        trimmedText.startsWith('-----BEGIN PGP MESSAGE-----') && trimmedText.endsWith('-----END PGP MESSAGE-----') ? trimmedText : undefined
    }
    const pgpBlobId = pgpArmor ? undefined : findPgpMimeBlobId(item.bodyStructure) ?? undefined
    if (withBody) {
      const attachedBlobId = pgpArmor || pgpBlobId || isDraft ? null : findPgpAttachmentBlobId(item.attachments)
      if (attachedBlobId) pgpArmor = (await this.downloadEncrypted(attachedBlobId, MAX_PGP_ATTACHMENT_BYTES).catch(() => null)) ?? undefined
    }
    const looksArmored = !withBody && serverPreview.trim().startsWith('-----BEGIN PGP MESSAGE-----')
    const hasPgpArmor = Boolean(pgpArmor || pgpBlobId || looksArmored)
    const receivedAt = typeof item.receivedAt === 'string' && Number.isFinite(Date.parse(item.receivedAt)) ? item.receivedAt : new Date().toISOString()
    const headers = readHeaderInfo(item as unknown as Record<string, unknown>)
    return {
      id: item.id,
      ...(headers ? { headers } : {}),
      mailbox,
      mailboxIds,
      threadId: isSafePathToken(String(item.threadId ?? '')) ? item.threadId : undefined,
      blobId: isSafePathToken(String(item.blobId ?? '')) ? item.blobId : undefined,
      hasAttachment: item.hasAttachment === true,
      bodyLoaded: withBody,
      unread: !item.keywords?.$seen,
      draft: isDraft,
      keywords: Object.keys(item.keywords ?? {}).filter((key) => item.keywords?.[key] === true).slice(0, 64),
      from: fromList[0] ?? { name: 'Unknown sender', email: 'unknown@invalid' },
      to: mapAddresses(item.to),
      cc: mapAddresses(item.cc),
      bcc: mapAddresses(item.bcc),
      messageId: cleanMessageIds(item.messageId ?? undefined),
      inReplyTo: cleanMessageIds(item.inReplyTo ?? undefined),
      references: cleanMessageIds(item.references ?? undefined),
      attachments: isDraft || !(hasPgpArmor || findPgpAttachmentBlobId(item.attachments)) ? draftAttachments(item.attachments) : undefined,
      sizeBytes: isSafeSize(item.size) ? item.size : undefined,
      receivedAt,
      subject: typeof item.subject === 'string' ? item.subject : '(No subject)',
      preview: hasPgpArmor ? LOCKED_PREVIEW : serverPreview || textBody.slice(0, 120),
      textBody: hasPgpArmor ? '' : textBody,
      htmlBody: hasPgpArmor ? undefined : rawHtml,
      pgpArmor,
      pgpBlobId,
      security: {
        encrypted: false,
        decrypted: !hasPgpArmor,
        signed: false,
        verified: false,
      },
    }
  }

  async getMailboxes(): Promise<MailboxSnapshot> {
    const session = await this.discover()
    const responses = await this.call([['Mailbox/get', { accountId: session.accountId, properties: MAILBOX_PROPERTIES }, 'm0']])
    const payload = responses[0]?.[1] ?? {}
    return { state: cleanState(payload.state), list: cleanMailboxRecords(payload.list) }
  }

  async mailboxChanges(sinceState: string, maxChanges = 256): Promise<ChangesResult> {
    return this.changes('Mailbox/changes', sinceState, maxChanges)
  }

  async emailChanges(sinceState: string, maxChanges = 256): Promise<ChangesResult> {
    return this.changes('Email/changes', sinceState, maxChanges)
  }

  private async changes(method: 'Mailbox/changes' | 'Email/changes', sinceState: string, maxChanges: number): Promise<ChangesResult> {
    if (!cleanState(sinceState)) throw new JmapMethodError('cannotCalculateChanges')
    const session = await this.discover()
    const responses = await this.call([[method, { accountId: session.accountId, sinceState, maxChanges }, 'c0']])
    const payload = responses[0]?.[1] ?? {}
    const newState = cleanState(payload.newState)
    if (!newState) throw new Error('JMAP response is malformed.')
    const idList = (value: unknown): string[] =>
      Array.isArray(value) ? value.filter((id): id is string => typeof id === 'string' && isSafePathToken(id)).slice(0, MAX_CHANGE_IDS) : []
    return {
      oldState: sinceState,
      newState,
      hasMoreChanges: payload.hasMoreChanges === true,
      created: idList(payload.created),
      updated: idList(payload.updated),
      destroyed: idList(payload.destroyed),
    }
  }

  async queryMailbox(mailboxId: string, options: { anchor?: string; limit: number }): Promise<QueryPage> {
    if (!isSafePathToken(mailboxId)) throw new Error('Folder is unavailable.')
    const session = await this.discover()
    const limit = Math.max(1, Math.min(options.limit, session.maxObjectsInGet))
    const query: Record<string, unknown> = {
      accountId: session.accountId,
      filter: { inMailbox: mailboxId },
      sort: [{ property: 'receivedAt', isAscending: false }],
      limit,
    }
    if (options.anchor) {
      if (!isSafePathToken(options.anchor)) throw new Error('Folder is unavailable.')
      query.anchor = options.anchor
      query.anchorOffset = 1
    }
    const responses = await this.call([
      ['Email/query', query, 'q0'],
      [
        'Email/get',
        {
          accountId: session.accountId,
          '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' },
          properties: META_PROPERTIES,
          bodyProperties: BODY_PART_PROPERTIES,
        },
        'g0',
      ],
    ])
    const queried = responses.find((entry) => entry[0] === 'Email/query')?.[1] ?? {}
    const got = responses.find((entry) => entry[0] === 'Email/get')?.[1] ?? {}
    const ids = (Array.isArray(queried.ids) ? queried.ids : []).filter((id): id is string => typeof id === 'string' && isSafePathToken(id)).slice(0, limit)
    const wanted = new Set(ids)
    return {
      ids,
      limit,
      position: isSafeSize(queried.position) ? queried.position : 0,
      total: isSafeSize(queried.total) ? queried.total : null,
      state: cleanState(got.state),
      records: cleanRecords(got.list).filter((item) => wanted.has(item.id)),
      notFound: [],
    }
  }

  async emailState(): Promise<string> {
    const session = await this.discover()
    const responses = await this.call([['Email/get', { accountId: session.accountId, ids: [], properties: ['id'] }, 'g0']])
    const state = cleanState(responses[0]?.[1]?.state)
    if (!state) throw new Error('JMAP response is malformed.')
    return state
  }

  async getEmails(ids: string[], withBody = false): Promise<EmailBatch> {
    const session = await this.discover()
    const clean = [...new Set(ids.filter((id) => isSafePathToken(id)))]
    const batch: EmailBatch = { state: '', records: [], notFound: [] }
    for (let start = 0; start < clean.length; start += session.maxObjectsInGet) {
      const chunk = clean.slice(start, start + session.maxObjectsInGet)
      const args: Record<string, unknown> = {
        accountId: session.accountId,
        ids: chunk,
        properties: withBody ? BODY_PROPERTIES : META_PROPERTIES,
        bodyProperties: BODY_PART_PROPERTIES,
      }
      if (withBody) {
        args.fetchTextBodyValues = true
        args.fetchHTMLBodyValues = true
      }
      const responses = await this.call([['Email/get', args, 'g0']])
      const payload = responses[0]?.[1] ?? {}
      const wanted = new Set(chunk)
      if (!batch.state) batch.state = cleanState(payload.state)
      batch.records.push(...cleanRecords(payload.list).filter((item) => wanted.has(item.id)))
      if (Array.isArray(payload.notFound)) {
        batch.notFound.push(...payload.notFound.filter((id): id is string => typeof id === 'string' && wanted.has(id)))
      }
    }
    return batch
  }

  async setKeyword(ids: string[], keyword: string, on: boolean): Promise<{ updated: string[]; failed: string[] }> {
    if (!KEYWORD_PATTERN.test(keyword)) throw new Error('This change cannot be saved.')
    const session = await this.discover()
    const clean = [...new Set(ids.filter((id) => isSafePathToken(id)))]
    const updated: string[] = []
    const failed: string[] = []
    for (let start = 0; start < clean.length; start += session.maxObjectsInSet) {
      const chunk = clean.slice(start, start + session.maxObjectsInSet)
      const responses = await this.callUnchecked([
        [
          'Email/set',
          { accountId: session.accountId, update: Object.fromEntries(chunk.map((id) => [id, { [`keywords/${keyword}`]: on ? true : null }])) },
          'k0',
        ],
      ])
      const done = (responses[0]?.[1]?.updated as Record<string, unknown> | undefined) ?? {}
      for (const id of chunk) (Object.hasOwn(done, id) ? updated : failed).push(id)
    }
    return { updated, failed }
  }

  async changePlaces(
    ids: string[],
    plan: (id: string, now: EmailPlace) => EmailPatch | null,
    stillWanted: () => boolean,
  ): Promise<{ updated: string[]; failed: string[] }> {
    const session = await this.discover()
    const clean = [...new Set(ids.filter((id) => isSafePathToken(id)))]
    const size = Math.min(session.maxObjectsInGet, session.maxObjectsInSet)
    const updated: string[] = []
    const failed: string[] = []
    for (let start = 0; start < clean.length; start += size) {
      const result = await this.changeUnmoved(session.accountId, clean.slice(start, start + size), plan, stillWanted).catch((err: unknown) => {
        throw updated.length ? new Error(MAY_HAVE_MOVED, { cause: err }) : err
      })
      updated.push(...result.updated)
      failed.push(...result.failed)
    }
    return { updated, failed }
  }

  private async changeUnmoved(
    accountId: string,
    ids: string[],
    plan: (id: string, now: EmailPlace) => EmailPatch | null,
    stillWanted: () => boolean,
  ): Promise<{ updated: string[]; failed: string[] }> {
    const ask = async (method: string, args: Record<string, unknown>) =>
      (await this.callUnchecked([[method, { accountId, ...args }, 'c0']], MAIL_USING, undefined, this.fetchWhile(stillWanted)))[0]?.[1]
    let planned: string[] = []
    for (let attempt = 0; attempt < MOVE_ATTEMPTS; attempt += 1) {
      const { state, places } = readPlaces(await ask('Email/get', { ids, properties: ['id', 'mailboxIds', 'keywords'] }), ids)
      const patches = new Map<string, EmailPatch>()
      for (const [id, place] of places) {
        const patch = plan(id, place)
        if (patch) patches.set(id, patch)
      }
      planned = [...patches.keys()]
      if (!planned.length) break
      try {
        const answer = await ask('Email/set', { ifInState: state, update: Object.fromEntries(emailUpdates(patches)) })
        const done = answer?.updated ?? {}
        const refused = answer?.notUpdated ?? {}
        if (!planned.every((id) => Object.hasOwn(done, id) || Object.hasOwn(refused, id))) throw new Error('JMAP response is malformed.')
        return { updated: planned.filter((id) => Object.hasOwn(done, id)), failed: planned.filter((id) => !Object.hasOwn(done, id)) }
      } catch (err) {
        if (!(err instanceof JmapMethodError) || err.type === 'serverPartialFail') throw new Error(MAY_HAVE_MOVED, { cause: err })
        if (err.type !== 'stateMismatch') throw err
      }
    }
    return { updated: [], failed: planned }
  }

  async patchEmails(patches: Map<string, EmailPatch>): Promise<{ updated: string[]; failed: string[] }> {
    const session = await this.discover()
    const entries = emailUpdates(patches)
    const updated: string[] = []
    const failed: string[] = []
    for (let start = 0; start < entries.length; start += session.maxObjectsInSet) {
      const chunk = entries.slice(start, start + session.maxObjectsInSet)
      const responses = await this.callUnchecked([['Email/set', { accountId: session.accountId, update: Object.fromEntries(chunk) }, 'p0']])
      const done = (responses[0]?.[1]?.updated as Record<string, unknown> | undefined) ?? {}
      for (const [id] of chunk) (Object.hasOwn(done, id) ? updated : failed).push(id)
    }
    return { updated, failed }
  }

  async deleteFromTrash(ids: string[], trashId: string): Promise<TrashDeletion> {
    const session = await this.discover()
    const clean = [...new Set(ids.filter((id) => isSafePathToken(id)))]
    const size = Math.min(session.maxObjectsInGet, session.maxObjectsInSet)
    const total: TrashDeletion = { destroyed: [], kept: [], failed: [] }
    for (let start = 0; start < clean.length; start += size) {
      const part = await this.deletePartFromTrash(session.accountId, clean.slice(start, start + size), trashId)
      total.destroyed.push(...part.destroyed)
      total.kept.push(...part.kept)
      total.failed.push(...part.failed)
    }
    return total
  }

  private async deletePartFromTrash(accountId: string, ids: string[], trashId: string): Promise<TrashDeletion> {
    for (let attempt = 1; ; attempt += 1) {
      const looked = (await this.callUnchecked([['Email/get', { accountId, ids, properties: ['id', 'mailboxIds'] }, 'g0']]))[0]?.[1]
      const { state, onlyInTrash, kept, gone } = readTrash(looked, ids, trashId)
      let deleted: unknown[] = []
      if (onlyInTrash.length) {
        try {
          const answer = (await this.callUnchecked([['Email/set', { accountId, ifInState: state, destroy: onlyInTrash }, 'd0']]))[0]?.[1]
          if (Array.isArray(answer?.destroyed)) deleted = answer.destroyed
        } catch (err) {
          if (!(err instanceof JmapMethodError && err.type === 'stateMismatch')) throw err
          if (attempt < DELETE_ATTEMPTS) continue
        }
      }
      const destroyed = ids.filter((id) => gone.includes(id) || deleted.includes(id))
      return { destroyed, kept, failed: ids.filter((id) => !destroyed.includes(id) && !kept.includes(id)) }
    }
  }

  async createMailbox(input: { name: string; parentId?: string | null; role?: 'archive' | 'snoozed' }): Promise<string> {
    const session = await this.discover()
    const name = input.name.trim()
    if (!name || hasUnsafeTextChars(name)) throw new Error('That folder name cannot be used.')
    const create: Record<string, unknown> = { name, parentId: input.parentId && isSafePathToken(input.parentId) ? input.parentId : null }
    if (input.role) create.role = input.role
    const responses = await this.callUnchecked([['Mailbox/set', { accountId: session.accountId, create: { f0: create } }, 'b0']])
    const created = (responses[0]?.[1]?.created as Record<string, { id?: unknown }> | undefined)?.f0?.id
    if (typeof created !== 'string' || !isSafePathToken(created)) throw new Error('The folder could not be created.')
    return created
  }

  async renameMailbox(id: string, name: string): Promise<void> {
    const session = await this.discover()
    const clean = name.trim()
    if (!isSafePathToken(id) || !clean || hasUnsafeTextChars(clean)) throw new Error('That folder name cannot be used.')
    const responses = await this.callUnchecked([['Mailbox/set', { accountId: session.accountId, update: { [id]: { name: clean } } }, 'b0']])
    if (!Object.hasOwn((responses[0]?.[1]?.updated as Record<string, unknown> | undefined) ?? {}, id)) throw new Error('The folder could not be renamed.')
  }

  async destroyMailbox(id: string): Promise<void> {
    const session = await this.discover()
    if (!isSafePathToken(id)) throw new Error('The folder could not be deleted.')
    const responses = await this.callUnchecked([['Mailbox/set', { accountId: session.accountId, destroy: [id], onDestroyRemoveEmails: false }, 'b0']])
    const destroyed = (responses[0]?.[1]?.destroyed as unknown[] | undefined) ?? []
    if (!destroyed.includes(id)) throw new Error('The folder could not be deleted.')
  }

  async emailIdsIn(mailboxId: string, max = 10_000): Promise<{ ids: string[]; complete: boolean }> {
    if (!isSafePathToken(mailboxId)) return { ids: [], complete: true }
    const session = await this.discover()
    const ids: string[] = []
    const page = Math.min(500, session.maxObjectsInGet)
    for (;;) {
      const responses = await this.call([['Email/query', { accountId: session.accountId, filter: { inMailbox: mailboxId }, position: ids.length, limit: page }, 'q0']])
      const found = ((responses[0]?.[1]?.ids as unknown[] | undefined) ?? []).filter((id): id is string => typeof id === 'string' && isSafePathToken(id))
      ids.push(...found)
      if (found.length < page) return { ids: [...new Set(ids)], complete: true }
      if (ids.length >= max) return { ids: [...new Set(ids)].slice(0, max), complete: false }
    }
  }

  async threadEmailIds(threadId: string): Promise<string[]> {
    if (!isSafePathToken(threadId)) return []
    const session = await this.discover()
    const responses = await this.call([['Thread/get', { accountId: session.accountId, ids: [threadId] }, 't0']])
    const list = (responses[0]?.[1]?.list as Array<{ id?: unknown; emailIds?: unknown }> | undefined) ?? []
    const thread = list.find((item) => item?.id === threadId)
    const ids = Array.isArray(thread?.emailIds) ? thread.emailIds : []
    return ids.filter((id): id is string => typeof id === 'string' && isSafePathToken(id)).slice(0, session.maxObjectsInGet)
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

  private async identityFor(fromEmail: string): Promise<string> {
    const session = await this.discover()
    const responses = await this.call([['Identity/get', { accountId: session.accountId }, 'i0']])
    const identities = (responses[0]?.[1]?.list as Array<{ id?: string; email?: string }> | undefined) ?? []
    const matched = identities.find((item) => typeof item.email === 'string' && item.email.toLowerCase() === fromEmail.toLowerCase())
    if (typeof matched?.id !== 'string' || !matched.id) {
      throw new Error('This address cannot send mail. Choose another From address.')
    }
    return matched.id
  }

  async getServerSettings(): Promise<ServerSettingsSnapshot> {
    const session = await this.discover()
    const accountId = session.accountId
    const responses = await this.call(
      [
        ['VacationResponse/get', { accountId }, 'v0'],
        ['x:MailRule/get', { accountId }, 'r0'],
        ['x:BlockedSender/get', { accountId }, 'b0'],
        ['SieveScript/get', { accountId, properties: ['name', 'isActive'] }, 's0'],
      ],
      SETTINGS_USING,
    )
    const list = (tag: string): unknown[] => {
      const found = responses.find((entry) => entry[2] === tag)?.[1]?.list
      return Array.isArray(found) ? found : []
    }
    const vacation = list('v0')[0]
    return {
      vacation: vacation && typeof vacation === 'object' ? (vacation as VacationState) : null,
      rules: list('r0')
        .slice(0, MAX_RULES * 2)
        .map(ruleFromServer)
        .filter((rule): rule is ServerRule => rule !== null),
      blocked: list('b0')
        .slice(0, MAX_BLOCKED_SENDERS)
        .flatMap((item) => {
          const entry = item as { id?: unknown; address?: unknown }
          return typeof entry?.id === 'string' && typeof entry.address === 'string' && !hasUnsafeTextChars(entry.address) ? [{ id: entry.id, address: entry.address.slice(0, 254) }] : []
        }),
      foreignScript: foreignActiveScript(list('s0')),
    }
  }

  async setVacation(patch: VacationPatch): Promise<void> {
    const session = await this.discover()
    await this.call([['VacationResponse/set', { accountId: session.accountId, update: { singleton: patch } }, 'v0']], SETTINGS_USING)
  }

  async createRule(rule: MailRuleJson): Promise<string> {
    const session = await this.discover()
    const responses = await this.call([['x:MailRule/set', { accountId: session.accountId, create: { rule } }, 'r0']], SETTINGS_USING)
    const id = (responses[0]?.[1]?.created as Record<string, { id?: unknown }> | undefined)?.rule?.id
    if (typeof id !== 'string' || !id) throw new Error('The rule was not saved.')
    return id
  }

  async setRuleEnabled(id: string, enabled: boolean): Promise<void> {
    const session = await this.discover()
    await this.call([['x:MailRule/set', { accountId: session.accountId, update: { [id]: { isEnabled: enabled } } }, 'r0']], SETTINGS_USING)
  }

  async destroyRule(id: string): Promise<void> {
    const session = await this.discover()
    await this.call([['x:MailRule/set', { accountId: session.accountId, destroy: [id] }, 'r0']], SETTINGS_USING)
  }

  async blockSender(entry: string): Promise<string> {
    const address = cleanBlockEntry(entry)
    const session = await this.discover()
    const responses = await this.call([['x:BlockedSender/set', { accountId: session.accountId, create: { block: { address } } }, 'b0']], SETTINGS_USING)
    const id = (responses[0]?.[1]?.created as Record<string, { id?: unknown }> | undefined)?.block?.id
    if (typeof id !== 'string' || !id) throw new Error('The sender was not blocked.')
    return id
  }

  async unblockSender(id: string): Promise<void> {
    const session = await this.discover()
    await this.call([['x:BlockedSender/set', { accountId: session.accountId, destroy: [id] }, 'b0']], SETTINGS_USING)
  }

  async capabilities(): Promise<{ futureRelease: boolean; sendLaterLimitSeconds: number; uploads: boolean }> {
    const session = await this.discover()
    return {
      futureRelease: session.futureRelease,
      sendLaterLimitSeconds: Math.min(SEND_LATER_LIMIT_SECONDS, session.maxDelayedSendSeconds),
      uploads: Boolean(session.uploadUrl),
    }
  }

  async uploadBlob(data: Blob, type: string, limit = MAX_ATTACHMENT_TOTAL_BYTES): Promise<{ blobId: string; type: string; size: number }> {
    const session = await this.discover()
    if (!session.uploadUrl || !isSafePathToken(session.accountId)) {
      throw new Error('Attachments are not available on this mail server.')
    }
    if (data.size > limit) throw new Error(ATTACHMENT_SIZE_MESSAGE)
    const target = assertSafeEndpoint(
      new URL(session.uploadUrl.replaceAll('{accountId}', encodeURIComponent(session.accountId)), this.baseUrl).toString(),
    )
    if (target.origin !== this.baseUrl.origin) throw new Error('Attachments are not available on this mail server.')
    const cleanType = cleanMimeType(type)
    const response = await this.fetchImpl(target.toString(), {
      method: 'POST',
      headers: { 'Content-Type': cleanType },
      body: data,
      credentials: 'omit',
      redirect: 'error',
    })
    if (!response.ok) throw new Error(`Upload failed with status ${response.status}.`)
    const payload = (await response.json()) as { blobId?: unknown; size?: unknown }
    if (typeof payload.blobId !== 'string' || !isSafePathToken(payload.blobId)) {
      throw new Error('The mail server returned an unreadable upload.')
    }
    return { blobId: payload.blobId, type: cleanType, size: isSafeSize(payload.size) ? payload.size : data.size }
  }

  async saveDraft(message: OutgoingMessage, draftsMailboxId: string, replaceId?: string): Promise<string> {
    if (!draftsMailboxId.trim()) throw new Error('Drafts folder is unavailable.')
    const clean = validateOutgoing(message, { requireRecipient: false })
    const session = await this.discover()
    const setArgs: Record<string, unknown> = {
      accountId: session.accountId,
      create: { d0: buildEmailCreate(clean, draftsMailboxId, { $draft: true, $seen: true }) },
    }
    const responses = await this.call([['Email/set', setArgs, 's0']])
    const created = (responses[0]?.[1]?.created as Record<string, { id?: unknown }> | undefined)?.d0
    if (typeof created?.id !== 'string' || !created.id) throw new Error('The draft could not be saved.')
    if (replaceId && replaceId !== created.id) await this.destroyEmails([replaceId]).catch(() => undefined)
    return created.id
  }

  async destroyEmails(ids: string[]): Promise<void> {
    const clean = ids.filter((id) => typeof id === 'string' && id.trim())
    if (clean.length === 0) return
    const session = await this.discover()
    const responses = await this.callUnchecked([['Email/set', { accountId: session.accountId, destroy: clean }, 'x0']])
    const notDestroyed = (responses[0]?.[1]?.notDestroyed as Record<string, { type?: unknown }> | undefined) ?? {}
    if (Object.values(notDestroyed).some((entry) => entry?.type !== 'notFound')) {
      throw new Error('The message could not be deleted.')
    }
  }

  private async submit(calls: unknown[][], replaceId?: string) {
    const uncertain = new SendFailedError(GROUP_MAYBE_SENT_MESSAGE, replaceId ?? null)
    const responses = await this.callUnchecked(calls, MAIL_USING, REFUSAL_TAG).catch(() => { throw uncertain })
    let advice: string | null = null
    const createdId = (method: string, tag: string, key: string): string | null => {
      const results = responses.filter(([name, , id]) => name === method && id === tag)
      if (results.length !== 1) throw uncertain
      const result = results[0][1]
      const created = (result?.created as Record<string, { id?: unknown }> | undefined)?.[key]
      const refused = (result?.notCreated as Record<string, { type?: unknown; description?: unknown }> | undefined)?.[key]
      if (created === undefined && typeof refused?.type === 'string' && refused.type) {
        if (method === 'EmailSubmission/set') advice ??= submissionAdvice(refused.type, refused.description)
        return null
      }
      if (refused !== undefined || typeof created?.id !== 'string' || !isSafePathToken(created.id)) throw uncertain
      return created.id
    }
    const refusedFor = (submissionId: string): RefusedRecipient[] => {
      const list = responses.find(([name, , id]) => name === 'EmailSubmission/get' && id === REFUSAL_TAG)?.[1]?.list
      const items = Array.isArray(list) ? (list as Array<{ id?: unknown; deliveryStatus?: unknown } | null>) : []
      return refusedIn(items.find((item) => item?.id === submissionId)?.deliveryStatus)
    }
    return { createdId, refusal: () => advice, refusedFor }
  }

  private async returnToDrafts(accountId: string, emailId: string, draftsMailboxId: string, sentMailboxId: string): Promise<boolean> {
    const responses = await this.callUnchecked([
      [
        'Email/set',
        {
          accountId,
          update: {
            [emailId]: {
              [`mailboxIds/${sentMailboxId}`]: null,
              [`mailboxIds/${draftsMailboxId}`]: true,
              'keywords/$draft': true,
            },
          },
        },
        'm0',
      ],
    ]).catch(() => [])
    const updated = responses.find(([name]) => name === 'Email/set')?.[1]?.updated
    return typeof updated === 'object' && updated !== null && Object.hasOwn(updated, emailId)
  }

  async sendDraft(input: {
    message: OutgoingMessage
    draftsMailboxId: string
    sentMailboxId: string
    trashMailboxId?: string
    replaceId?: string
    holdForSeconds?: number
    holdUntil?: Date
    now?: Date
    copy?: SentCopy
  }): Promise<SentDraft> {
    if (!input.draftsMailboxId.trim() || !input.sentMailboxId.trim()) {
      throw new Error('Drafts or Sent folder is unavailable.')
    }
    const clean = validateOutgoing(input.message, { requireRecipient: true })
    const session = await this.discover()
    const { parameters, sendAt } = holdParameters(session, input)
    const identityId = await this.identityFor(clean.from.email)
    const rcptTo = [...clean.to, ...clean.cc, ...clean.bcc].map((email) => ({ email }))
    const copy = input.copy
    let copyBlobId = ''
    if (copy) {
      const limit = await this.encryptedMessageLimit()
      try {
        copyBlobId = await this.uploadRaw(new Blob([copy.raw], { type: 'message/rfc822' }), limit)
      } catch {
        throw new SendFailedError(COPY_NOT_SAVED_MESSAGE, input.replaceId ?? null)
      }
    }
    const email = buildEmailCreate(clean, input.draftsMailboxId, { $draft: true, $seen: true, ...(copy ? { [COPY_PENDING_KEYWORD]: true } : {}) })
    if (copy) Object.assign(email, { messageId: [copy.messageId], sentAt: copy.date.toISOString().replace('.000Z', 'Z') })
    const setArgs: Record<string, unknown> = { accountId: session.accountId, create: { d0: email } }
    const submittedAt = Date.now()
    const { createdId, refusal, refusedFor } = await this.submit([
      ['Email/set', setArgs, 's0'],
      [
        'EmailSubmission/set',
        {
          accountId: session.accountId,
          create: {
            sub0: {
              identityId,
              emailId: '#d0',
              envelope: {
                mailFrom: Object.keys(parameters).length
                  ? { email: clean.from.email, parameters }
                  : { email: clean.from.email },
                rcptTo,
              },
            },
          },
          onSuccessUpdateEmail: {
            '#sub0': {
              [`mailboxIds/${input.draftsMailboxId}`]: null,
              [`mailboxIds/${input.sentMailboxId}`]: true,
              'keywords/$draft': null,
            },
          },
        },
        'u0',
      ],
      refusalCheck(session.accountId, ['sub0']),
    ], input.replaceId)
    const draftId = createdId('Email/set', 's0', 'd0')
    const submissionId = createdId('EmailSubmission/set', 'u0', 'sub0')
    if (!draftId && submissionId) throw new SendFailedError(GROUP_MAYBE_SENT_MESSAGE, input.replaceId ?? null)
    if (!draftId) throw new SendFailedError('The message was not sent.', input.replaceId ?? null)
    if (input.replaceId && input.replaceId !== draftId) await this.destroyEmails([input.replaceId]).catch(() => undefined)
    const mailboxes = { drafts: input.draftsMailboxId, sent: input.sentMailboxId, trash: input.trashMailboxId }
    const savedDraft = async (): Promise<string> => {
      if (!copyBlobId) return draftId
      const placed = { mailboxIds: { [input.draftsMailboxId]: true }, keywords: { $draft: true, $seen: true } }
      return (await this.copies.place({ original: draftId, blobId: copyBlobId, fingerprint: copy?.fingerprint ?? '', placed, held: false, mailboxes })).id ?? draftId
    }
    if (!submissionId) {
      throw new SendFailedError(refusal() ?? 'The message was not sent. It is saved in Drafts.', await savedDraft())
    }
    const refused = refusedAmong(rcptTo.map(({ email }) => email), refusedFor(submissionId))
    if (refused.length === rcptTo.length) {
      const moved = await this.returnToDrafts(session.accountId, draftId, input.draftsMailboxId, input.sentMailboxId)
      throw new SendFailedError(refusedMessage(refused, false), moved ? await savedDraft() : draftId, !moved)
    }
    const sent: SentDraft = { emailId: draftId, submissionId, refused, sendAt, submittedAt }
    if (!copyBlobId) return sent
    const { id, finished } = await this.copies.place({
      original: draftId,
      blobId: copyBlobId,
      fingerprint: copy?.fingerprint ?? '',
      placed: { mailboxIds: { [input.sentMailboxId]: true }, keywords: { $seen: true } },
      held: Boolean(input.holdForSeconds || input.holdUntil),
      mailboxes,
    })
    return { ...sent, emailId: id ?? draftId, copyOf: draftId, copyUnfinished: !finished }
  }

  finishSentCopies(input: FinishRequest): Promise<number> {
    return this.copies.finish(input)
  }

  encryptOlderMail(run: OlderMailRun): Promise<OlderMailResult> {
    return this.older.encrypt(run)
  }

  private async readStored(item: CopyRecord): Promise<StoredMessage | null> {
    const headers = storedHeaders(item)
    const raw = headers && item.blobId ? await this.downloadBlob(item.blobId, await this.encryptedMessageLimit(), 'message.eml', 'message/rfc822') : null
    return headers && raw ? { headers, raw } : null
  }

  async encryptedMessageLimit(): Promise<number> {
    const session = await this.discover()
    return Math.min(session.maxSizeUpload, MAX_ENCRYPTED_MESSAGE_BYTES)
  }

  private async uploadRaw(raw: Blob, limit: number): Promise<string> {
    if (raw.size > limit) throw new Error(ATTACHMENT_SIZE_MESSAGE)
    const uploaded = await this.uploadBlob(raw, 'message/rfc822', limit)
    return uploaded.blobId
  }

  async saveSealedDraft(raw: string, draftsMailboxId: string, replaceId?: string): Promise<string> {
    if (!draftsMailboxId.trim()) throw new Error('Drafts folder is unavailable.')
    const session = await this.discover()
    const limit = Math.min(session.maxSizeUpload, MAX_ENCRYPTED_MESSAGE_BYTES)
    const blobId = await this.uploadRaw(new Blob([raw], { type: 'message/rfc822' }), limit)
    const responses = await this.call([
      [
        'Email/import',
        {
          accountId: session.accountId,
          emails: { d0: { blobId, mailboxIds: { [draftsMailboxId]: true }, keywords: { $draft: true, $seen: true } } },
        },
        'i0',
      ],
    ])
    const created = (responses[0]?.[1]?.created as Record<string, { id?: unknown }> | undefined)?.d0
    if (typeof created?.id !== 'string' || !created.id) throw new Error('The draft could not be saved.')
    if (replaceId && replaceId !== created.id) await this.destroyEmails([replaceId]).catch(() => undefined)
    return created.id
  }

  async sendEncryptedGroup(input: EncryptedGroupInput): Promise<EncryptedGroupResult> {
    if (!input.draftsMailboxId.trim() || !input.sentMailboxId.trim()) {
      throw new Error('Drafts or Sent folder is unavailable.')
    }
    const from = assertValidAddress(input.from)
    const mainRcpt = input.main.rcptTo.map(assertValidAddress)
    const copies = input.copies.map((copy) => ({ raw: copy.raw, rcptTo: assertValidAddress(copy.rcptTo) }))
    if (mainRcpt.length + copies.length === 0) throw new Error('Add at least one recipient.')
    if (copies.length && (!input.groupKeyword || !GROUP_KEYWORD_PATTERN.test(input.groupKeyword))) {
      throw new Error('The message could not be sent.')
    }
    const session = await this.discover()
    const limit = Math.min(session.maxSizeUpload, MAX_ENCRYPTED_MESSAGE_BYTES)
    const blobs = [input.main.raw, ...copies.map((copy) => copy.raw)].map((raw) => new Blob([raw], { type: 'message/rfc822' }))
    if (blobs.some((blob) => blob.size > limit)) throw new Error(ATTACHMENT_SIZE_MESSAGE)
    const grouped = copies.length > 0
    const holdInput =
      grouped && !input.holdForSeconds && !input.holdUntil && session.futureRelease
        ? { ...input, holdForSeconds: Math.min(GROUP_MIN_HOLD_SECONDS, session.maxDelayedSendSeconds) }
        : input
    const { parameters, sendAt } = holdParameters(session, holdInput)
    const held = Object.keys(parameters).length > 0
    if (grouped && !held) throw new Error(GROUP_NEEDS_HOLD_MESSAGE)
    const identityId = await this.identityFor(from)
    const stillCurrent = input.stillCurrent ?? (() => true)
    const blobIds: string[] = []
    for (const blob of blobs) {
      if (!stillCurrent()) throw new SendCanceledError()
      blobIds.push(await this.uploadRaw(blob, limit))
    }
    if (!stillCurrent()) throw new SendCanceledError()
    const groupKeywords: Record<string, boolean> = grouped && input.groupKeyword ? { [input.groupKeyword]: true } : {}
    const emails: Record<string, unknown> = {
      m0: { blobId: blobIds[0], mailboxIds: { [input.draftsMailboxId]: true }, keywords: { $draft: true, $seen: true, ...groupKeywords } },
    }
    copies.forEach((_copy, index) => {
      emails[`c${index}`] = {
        blobId: blobIds[index + 1],
        mailboxIds: { [input.draftsMailboxId]: true },
        keywords: { $draft: true, $seen: true, [BCC_COPY_KEYWORD]: true, ...groupKeywords },
      }
    })
    const mailFrom = held ? { email: from, parameters } : { email: from }
    const create: Record<string, unknown> = {}
    const onSuccess: Record<string, unknown> = {}
    const moveToSent = {
      [`mailboxIds/${input.draftsMailboxId}`]: null,
      [`mailboxIds/${input.sentMailboxId}`]: true,
      'keywords/$draft': null,
    }
    if (mainRcpt.length) {
      create.sm = { identityId, emailId: '#m0', envelope: { mailFrom, rcptTo: mainRcpt.map((email) => ({ email })) } }
      onSuccess['#sm'] = moveToSent
    }
    copies.forEach((copy, index) => {
      create[`sc${index}`] = { identityId, emailId: `#c${index}`, envelope: { mailFrom, rcptTo: [{ email: copy.rcptTo }] } }
      onSuccess[`#sc${index}`] = moveToSent
    })
    const calls: unknown[][] = [
      ['Email/import', { accountId: session.accountId, emails }, 'i0'],
      ['EmailSubmission/set', { accountId: session.accountId, create, onSuccessUpdateEmail: onSuccess }, 'u0'],
    ]
    if (!mainRcpt.length) {
      calls.push(['Email/set', { accountId: session.accountId, update: { '#m0': moveToSent } }, 'm1'])
    }
    calls.push(refusalCheck(session.accountId, Object.keys(create)))
    const { createdId, refusal, refusedFor } = await this.submit(calls, input.replaceId)
    const emailId = createdId('Email/import', 'i0', 'm0')
    const copyEmailIds = copies.map((_copy, index) => createdId('Email/import', 'i0', `c${index}`))
    const submissionIds = Object.keys(create).map((key) => createdId('EmailSubmission/set', 'u0', key))
    const createdEmails = [emailId, ...copyEmailIds].filter((id): id is string => Boolean(id))
    const createdSubmissions = submissionIds.filter((id): id is string => Boolean(id))
    const complete = Boolean(emailId) && copyEmailIds.every(Boolean) && submissionIds.every(Boolean)
    if (!complete) {
      if (createdSubmissions.length) {
        const canceled = await this.callUnchecked([
          [
            'EmailSubmission/set',
            { accountId: session.accountId, update: Object.fromEntries(createdSubmissions.map((id) => [id, { undoStatus: 'canceled' }])) },
            'c0',
          ],
        ]).catch(() => null)
        const updated = (canceled?.find((r) => r[0] === 'EmailSubmission/set')?.[1]?.updated as Record<string, unknown> | undefined) ?? {}
        if (!createdSubmissions.every((id) => Object.hasOwn(updated, id))) throw new SendFailedError(GROUP_MAYBE_SENT_MESSAGE, null)
      }
      if (createdEmails.length) await this.destroyEmails(createdEmails).catch(() => undefined)
      throw new SendFailedError(refusal() ?? 'The message was not sent.', input.replaceId ?? null)
    }
    const groups = [...(mainRcpt.length ? [mainRcpt] : []), ...copies.map((copy) => [copy.rcptTo])].map((recipients, index) => {
      const refused = refusedAmong(recipients, refusedFor(createdSubmissions[index]))
      const waiting = recipients.filter((email) => !refused.some((item) => item.email === email))
      return { id: createdSubmissions[index], waiting, refused }
    })
    const refused = groups.flatMap((group) => group.refused)
    const queued = groups.filter((group) => group.waiting.length > 0)
    if (!queued.length) {
      await this.destroyEmails(createdEmails).catch(() => undefined)
      throw new SendFailedError(refusedMessage(refused, false), input.replaceId ?? null)
    }
    if (input.replaceId && input.replaceId !== emailId) await this.destroyEmails([input.replaceId]).catch(() => undefined)
    return {
      emailId: emailId as string,
      mainSubmissionId: mainRcpt.length && queued[0].id === createdSubmissions[0] ? createdSubmissions[0] : null,
      submissionIds: queued.map((group) => group.id),
      submissionRecipients: queued.map((group) => group.waiting),
      copyEmailIds: copyEmailIds as string[],
      refused,
      sendAt,
    }
  }

  async cancelGroup(input: {
    submissionIds: string[]
    mainSubmissionId: string | null
    emailId: string
    copyEmailIds: string[]
    copyOf?: string
    draftsMailboxId: string
    sentMailboxId: string
    trashMailboxId?: string
  }): Promise<GroupCancelOutcome> {
    const session = await this.discover()
    const ids = input.submissionIds.filter((id) => isSafePathToken(id))
    let canceled = 0
    let sent = 0
    let mainCanceled = input.mainSubmissionId === null
    const notCanceled: string[] = []
    if (ids.length) {
      const responses = await this.callUnchecked([
        [
          'EmailSubmission/set',
          { accountId: session.accountId, update: Object.fromEntries(ids.map((id) => [id, { undoStatus: 'canceled' }])) },
          'c0',
        ],
      ])
      const payload = responses[0]?.[1] ?? {}
      const notUpdated = (payload.notUpdated as Record<string, { type?: unknown }> | undefined) ?? {}
      const updated = (payload.updated as Record<string, unknown> | undefined) ?? {}
      for (const id of ids) {
        if (Object.hasOwn(updated, id)) {
          canceled += 1
          if (id === input.mainSubmissionId) mainCanceled = true
          continue
        }
        notCanceled.push(id)
        if (notUpdated[id]?.type === 'cannotUnsend') sent += 1
      }
    }
    if (notCanceled.length && canceled === 0) {
      if (sent === notCanceled.length) return { status: 'already-sent', notCanceled, mainCanceled: false }
      throw new Error('The message could not be held back.')
    }
    if (notCanceled.length && !mainCanceled) return { status: 'partly-sent', notCanceled, mainCanceled }
    const copies = input.copyEmailIds.filter((id) => isSafePathToken(id))
    if (copies.length && !notCanceled.length) await this.destroyEmails(copies).catch(() => undefined)
    const { emailId, placed, copyLeft } = await this.backToDrafts(input)
    const status = notCanceled.length ? 'partly-sent' : placed ? 'canceled' : 'canceled-in-sent'
    return { status, notCanceled, mainCanceled, ...(input.copyOf ? { emailId, copyLeft } : {}) }
  }

  private async backToDrafts(input: { emailId: string; copyOf?: string; draftsMailboxId: string; sentMailboxId: string; trashMailboxId?: string }): Promise<Reclaimed> {
    const { emailId, copyOf } = input
    if (copyOf) {
      return this.copies.reclaim({ original: copyOf, emailId, mailboxes: { drafts: input.draftsMailboxId, sent: input.sentMailboxId, trash: input.trashMailboxId } })
    }
    const { accountId } = await this.discover()
    const placed = await this.returnToDrafts(accountId, emailId, input.draftsMailboxId, input.sentMailboxId)
    return { emailId, placed, copyLeft: false }
  }

  async cleanupBccCopies(now = new Date()): Promise<void> {
    const session = await this.discover()
    const orphanBefore = new Date(now.getTime() - ORPHAN_COPY_AGE_MS).toISOString()
    const responses = await this.call([
      [
        'Email/query',
        {
          accountId: session.accountId,
          filter: { operator: 'AND', conditions: [{ hasKeyword: BCC_COPY_KEYWORD }, { notKeyword: '$draft' }] },
          limit: 100,
        },
        'q0',
      ],
      [
        'Email/query',
        {
          accountId: session.accountId,
          filter: { operator: 'AND', conditions: [{ hasKeyword: BCC_COPY_KEYWORD }, { hasKeyword: '$draft' }, { before: orphanBefore }] },
          limit: 100,
        },
        'o0',
      ],
      [
        'EmailSubmission/query',
        {
          accountId: session.accountId,
          filter: { undoStatus: 'pending' },
          limit: 100,
        },
        'p0',
      ],
      [
        'EmailSubmission/get',
        {
          accountId: session.accountId,
          '#ids': { resultOf: 'p0', name: 'EmailSubmission/query', path: '/ids' },
          properties: ['id', 'emailId', 'undoStatus'],
        },
        'g0',
      ],
    ])
    const idsOf = (callId: string): string[] =>
      ((responses.find((r) => r[0] === 'Email/query' && r[2] === callId)?.[1]?.ids as unknown[] | undefined) ?? []).filter(
        (id): id is string => typeof id === 'string' && isSafePathToken(id),
      )
    const copies = [...idsOf('q0'), ...idsOf('o0')]
    if (!copies.length) return
    const pending = new Set(
      ((responses.find((r) => r[0] === 'EmailSubmission/get')?.[1]?.list as Array<{ emailId?: unknown }> | undefined) ?? [])
        .map((item) => item.emailId)
        .filter((id): id is string => typeof id === 'string'),
    )
    const pendingTotal = (responses.find((r) => r[0] === 'EmailSubmission/query')?.[1]?.ids as unknown[] | undefined)?.length ?? 0
    if (pendingTotal >= 100) return
    const done = copies.filter((id) => !pending.has(id))
    if (done.length) await this.destroyEmails(done)
  }

  async scheduledSends(now = new Date()): Promise<ScheduledSend[]> {
    const session = await this.discover()
    const responses = await this.call([
      ['EmailSubmission/query', { accountId: session.accountId, filter: { undoStatus: 'pending' }, limit: 100 }, 'q0'],
      [
        'EmailSubmission/get',
        {
          accountId: session.accountId,
          '#ids': { resultOf: 'q0', name: 'EmailSubmission/query', path: '/ids' },
          properties: ['id', 'emailId', 'sendAt', 'undoStatus', 'envelope', 'deliveryStatus'],
        },
        's0',
      ],
      [
        'Email/get',
        {
          accountId: session.accountId,
          '#ids': { resultOf: 's0', name: 'EmailSubmission/get', path: '/list/*/emailId' },
          properties: ['id', 'subject', 'to', 'keywords'],
        },
        'e0',
      ],
    ])
    const submissions = (responses.find((r) => r[0] === 'EmailSubmission/get')?.[1]?.list as Array<Record<string, unknown>> | undefined) ?? []
    const emails = (responses.find((r) => r[0] === 'Email/get')?.[1]?.list as JmapEmailRecord[] | undefined) ?? []
    const byId = new Map(emails.filter((item) => typeof item.id === 'string').map((item) => [item.id, item]))
    const copies = await this.copies.heldCopies((Array.isArray(submissions) ? submissions : []).map((item) => item.emailId).filter((id): id is string => typeof id === 'string' && !byId.has(id)))
    const earliest = now.getTime() + SCHEDULED_MIN_LEAD_MS
    const groups = new Map<
      string,
      { main?: { submissionId: string; emailId: string; original?: string; email?: JmapEmailRecord }; subs: string[]; recipients: string[][]; copies: string[]; time: number }
    >()
    for (const item of Array.isArray(submissions) ? submissions : []) {
      const { id, emailId, sendAt, undoStatus } = item
      if (typeof id !== 'string' || !isSafePathToken(id)) continue
      if (typeof emailId !== 'string' || !isSafePathToken(emailId)) continue
      if (undoStatus !== 'pending' || typeof sendAt !== 'string') continue
      const time = Date.parse(sendAt)
      if (!Number.isFinite(time)) continue
      const email = byId.get(emailId) ?? copies.get(emailId)
      const groupKeyword = Object.keys(email?.keywords ?? {}).find((key) => GROUP_KEYWORD_PATTERN.test(key))
      const key = groupKeyword ?? `email:${emailId}`
      const group = groups.get(key) ?? { subs: [], recipients: [], copies: [], time }
      group.subs.push(id)
      const refused = refusedIn(item.deliveryStatus)
      group.recipients.push(envelopeRecipients(item.envelope).filter((email) => !refused.some((entry) => entry.email === comparableAddress(email))))
      group.time = Math.min(group.time, time)
      if (email?.keywords?.[BCC_COPY_KEYWORD]) group.copies.push(emailId)
      else group.main = { submissionId: id, emailId: email?.id ?? emailId, original: emailId, email }
      groups.set(key, group)
    }
    const result: ScheduledSend[] = []
    for (const [key, group] of groups) {
      if (group.time < earliest) continue
      let main = group.main
      if (!main && key.startsWith('$sesame_group_')) {
        const found = await this.call([
          [
            'Email/query',
            { accountId: session.accountId, filter: { operator: 'AND', conditions: [{ hasKeyword: key }, { notKeyword: BCC_COPY_KEYWORD }] }, limit: 1 },
            'q1',
          ],
          [
            'Email/get',
            { accountId: session.accountId, '#ids': { resultOf: 'q1', name: 'Email/query', path: '/ids' }, properties: ['id', 'subject', 'to'] },
            'g1',
          ],
        ])
        const email = (found.find((r) => r[0] === 'Email/get')?.[1]?.list as JmapEmailRecord[] | undefined)?.[0]
        if (email && typeof email.id === 'string' && isSafePathToken(email.id)) main = { submissionId: group.subs[0], emailId: email.id, email }
      }
      if (!main) continue
      result.push({
        submissionId: main.submissionId,
        mainSubmissionId: group.main?.submissionId ?? null,
        submissionIds: group.subs,
        submissionRecipients: group.recipients,
        copyEmailIds: group.copies,
        emailId: main.emailId,
        sendAt: new Date(group.time).toISOString(),
        subject: typeof main.email?.subject === 'string' ? main.email.subject : '',
        to: mapAddresses(main.email?.to).map((entry) => entry.email),
        ...(main.original && (main.email?.keywords?.[COPY_PENDING_KEYWORD] || main.email?.keywords?.[SENT_COPY_KEYWORD]) ? { copyOf: main.original } : {}),
      })
    }
    return result.sort((a, b) => a.sendAt.localeCompare(b.sendAt))
  }

  async cancelSubmission(input: {
    submissionId: string
    emailId: string
    copyOf?: string
    draftsMailboxId: string
    sentMailboxId: string
    trashMailboxId?: string
  }): Promise<SubmissionCancelOutcome> {
    const session = await this.discover()
    const responses = await this.callUnchecked([
      [
        'EmailSubmission/set',
        { accountId: session.accountId, update: { [input.submissionId]: { undoStatus: 'canceled' } } },
        'c0',
      ],
    ])
    const payload = responses[0]?.[1] ?? {}
    const notUpdated = payload.notUpdated as Record<string, { type?: unknown }> | undefined
    const updated = payload.updated as Record<string, unknown> | undefined
    if (notUpdated?.[input.submissionId]) {
      if (notUpdated[input.submissionId]?.type === 'cannotUnsend') return { status: 'already-sent', emailId: input.emailId, copyLeft: false }
      throw new Error('The message could not be held back.')
    }
    if (!updated || !(input.submissionId in updated)) throw new Error('The message could not be held back.')
    const { emailId, placed, copyLeft } = await this.backToDrafts(input)
    return { status: placed ? 'canceled' : 'canceled-in-sent', emailId, copyLeft }
  }

  private async roleMap(): Promise<Map<string, MailboxRole>> {
    const { list } = await this.getMailboxes()
    const { placeById } = assignMailboxRoles(list)
    return new Map([...placeById].map(([id, place]) => [id, baseRole(place)]))
  }

  async mailboxSizes(maxPerMailbox = 10_000): Promise<{ sizes: Record<MailboxRole, number>; partial: boolean }> {
    const session = await this.discover()
    const roles = await this.roleMap()
    const sizes: Record<MailboxRole, number> = { inbox: 0, sent: 0, drafts: 0, archive: 0, trash: 0 }
    let partial = false
    const page = 500
    for (const [mailboxId, role] of roles) {
      for (let position = 0; ; position += page) {
        if (position >= maxPerMailbox) {
          partial = true
          break
        }
        const responses = await this.call([
          ['Email/query', { accountId: session.accountId, filter: { inMailbox: mailboxId }, position, limit: page }, 'q0'],
          [
            'Email/get',
            { accountId: session.accountId, '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' }, properties: ['size'] },
            'g0',
          ],
        ])
        const list = (responses.find((r) => r[0] === 'Email/get')?.[1]?.list as Array<{ size?: unknown }> | undefined) ?? []
        for (const item of list) if (isSafeSize(item.size)) sizes[role] += item.size
        if (list.length < page) break
      }
    }
    return { sizes, partial }
  }

  async largestMessages(options: { limit?: number; minSize?: number } = {}): Promise<StorageMessage[]> {
    const session = await this.discover()
    const roles = await this.roleMap()
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100)
    const filter = isSafeSize(options.minSize) && options.minSize > 0 ? { minSize: options.minSize } : undefined
    const responses = await this.call([
      [
        'Email/query',
        { accountId: session.accountId, ...(filter ? { filter } : {}), sort: [{ property: 'size', isAscending: false }], limit },
        'q0',
      ],
      [
        'Email/get',
        {
          accountId: session.accountId,
          '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' },
          properties: ['id', 'subject', 'from', 'receivedAt', 'size', 'mailboxIds'],
        },
        'g0',
      ],
    ])
    const list = (responses.find((r) => r[0] === 'Email/get')?.[1]?.list as JmapEmailRecord[] | undefined) ?? []
    return list
      .filter((item) => typeof item.id === 'string' && isSafeSize(item.size))
      .map((item) => {
        const boxId = Object.keys(item.mailboxIds ?? {})[0]
        const sender = mapAddresses(item.from)[0]
        return {
          id: item.id,
          subject: item.subject ?? '(No subject)',
          from: sender?.name ?? 'Unknown sender',
          receivedAt: item.receivedAt ?? '',
          size: item.size as number,
          mailbox: (boxId && roles.get(boxId)) || 'archive',
        }
      })
      .sort((a, b) => b.size - a.size)
  }

  async emptyMailbox(mailboxId: string, maxRounds = 20): Promise<{ deleted: number; kept: number }> {
    if (!mailboxId.trim()) throw new Error('Trash folder is unavailable.')
    const session = await this.discover()
    let deleted = 0
    let kept = 0
    for (let round = 0; round < maxRounds; round += 1) {
      const responses = await this.call([['Email/query', { accountId: session.accountId, filter: { inMailbox: mailboxId }, position: kept, limit: 500 }, 'q0']])
      const ids = responses[0]?.[1]?.ids
      if (!Array.isArray(ids) || !ids.length) break
      const { destroyed } = await this.deleteFromTrash(ids, mailboxId)
      deleted += destroyed.length
      kept += ids.length - destroyed.length
    }
    return { deleted, kept }
  }
}
