import { LOCKED_PREVIEW } from './types'
import type * as OpenPGP from 'openpgp'
import { normalizePinAddress, type KeyPinStore } from './keyPins'
import { HIDDEN_SUBJECT, buildEncryptedMessage, buildProtectedInnerMime, buildSealedDraftMime, newMessageId, parseDraftHeaders, parseMime, parseSealedDraft, wrapStoredMessage, type DraftHeaders, type MimeBody, type OuterHeaders, type SealedDraft } from './mime'
import { cleanLine } from './smartText'
import { checkRecipientKey, decryptBytes, encryptBytes } from './pgp'
import type { WkdResult } from './wkd'

export const KEY_CACHE_MS = 60_000

export type RecipientKey =
  | { status: 'ok'; address: string; key: OpenPGP.PublicKey; fingerprint: string; pinned: string | undefined }
  | { status: 'changed'; address: string; key: OpenPGP.PublicKey; fingerprint: string; pinned: string }
  | { status: 'none' | 'invalid' | 'failed' | 'unavailable'; address: string; pinned?: string }

type KeyFetch = { status: 'ok'; key: OpenPGP.PublicKey; fingerprint: string } | { status: 'none' | 'invalid' | 'failed' }

export class RecipientKeyring {
  private readonly lookup: (address: string, signal?: AbortSignal) => Promise<WkdResult>
  private readonly pins: () => KeyPinStore | null
  private readonly now: () => Date
  private cache = new Map<string, { at: number; result: KeyFetch }>()
  private epoch = 0

  constructor(input: {
    lookup: (address: string, signal?: AbortSignal) => Promise<WkdResult>
    pins: () => KeyPinStore | null
    now?: () => Date
  }) {
    this.lookup = input.lookup
    this.pins = input.pins
    this.now = input.now ?? (() => new Date())
  }

  clear(): void {
    this.epoch += 1
    this.cache = new Map()
  }

  forget(address: string): void {
    this.cache.delete(normalizePinAddress(address))
  }

  private async fetchKey(address: string, signal?: AbortSignal): Promise<KeyFetch | null> {
    const epoch = this.epoch
    const cached = this.cache.get(address)
    if (cached && this.now().getTime() - cached.at < KEY_CACHE_MS) return cached.result
    const reply = await this.lookup(address, signal)
    if (epoch !== this.epoch) return null
    let result: KeyFetch
    if (reply.status === 'found') {
      const checked = await checkRecipientKey(reply.bytes, address, this.now())
      if (epoch !== this.epoch) return null
      result = checked.ok ? { status: 'ok', key: checked.key, fingerprint: checked.fingerprint } : { status: 'invalid' }
    } else {
      result = { status: reply.status }
    }
    if (result.status !== 'failed') this.cache.set(address, { at: this.now().getTime(), result })
    return result
  }

  async resolve(rawAddress: string, signal?: AbortSignal): Promise<RecipientKey> {
    const address = normalizePinAddress(rawAddress)
    const pins = this.pins()
    if (!pins?.ready) return { status: 'unavailable', address }
    const fetched = await this.fetchKey(address, signal)
    if (!pins.ready) return { status: 'unavailable', address }
    const pinned = pins.get(address)
    if (!fetched) return { status: 'failed', address, pinned }
    if (fetched.status !== 'ok') return { status: fetched.status, address, pinned }
    if (pinned && pinned !== fetched.fingerprint) {
      return { status: 'changed', address, key: fetched.key, fingerprint: fetched.fingerprint, pinned }
    }
    return { status: 'ok', address, key: fetched.key, fingerprint: fetched.fingerprint, pinned }
  }
}

export interface E2eeContext {
  gen: number
  account: string
  ownKey: OpenPGP.PrivateKey
  ownPublic: OpenPGP.PublicKey
  ownUsable: boolean
  ownAddresses?: () => ReadonlySet<string>
  pins: KeyPinStore
  keyring: RecipientKeyring
}

export function isOwnAddress(context: E2eeContext, address: string): boolean {
  const target = normalizePinAddress(address)
  if (target === normalizePinAddress(context.account)) return true
  for (const own of context.ownAddresses?.() ?? []) if (normalizePinAddress(own) === target) return true
  return false
}

export interface KeyChange {
  address: string
  pinned: string
  fingerprint: string
}

export type SecurityView =
  | { state: 'empty' }
  | { state: 'checking' }
  | { state: 'e2ee' }
  | { state: 'plain'; reasons: string[]; confirm?: boolean }
  | { state: 'changed'; changes: KeyChange[]; reasons: string[] }

export interface SecurityPlan {
  recipients: string
  view: SecurityView
  context: E2eeContext | null
  keys: Map<string, RecipientKey>
}

export function recipientsSignature(to: string[], cc: string[], bcc: string[]): string {
  const norm = (list: string[]): string => list.map((value) => normalizePinAddress(value)).filter(Boolean).join(',')
  return `${norm(to)}|${norm(cc)}|${norm(bcc)}`
}

function reasonFor(result: RecipientKey): string | null {
  if (result.status !== 'ok' && result.status !== 'changed' && result.pinned) return `${result.address} had a saved key that can't be used now.`
  switch (result.status) {
    case 'none':
      return `${result.address} has no key.`
    case 'invalid':
      return `${result.address} has a key that can't be used.`
    case 'failed':
      return `Couldn't check the key for ${result.address}.`
    case 'unavailable':
      return 'Saved keys are not available.'
    default:
      return null
  }
}

export function pinStoreReason(pins: KeyPinStore): string {
  if (pins.state === 'rollback') return 'Saved keys on the server are older than this browser expects.'
  if (pins.state === 'loading') return 'Saved keys are still loading.'
  if (pins.state === 'unreadable') return "Saved keys can't be read with this key."
  return 'Saved keys could not be loaded.'
}

export async function evaluateSecurity(
  context: E2eeContext | null,
  to: string[],
  cc: string[],
  bcc: string[],
  signal?: AbortSignal,
): Promise<SecurityPlan> {
  const recipients = recipientsSignature(to, cc, bcc)
  const addresses = Array.from(new Set([...to, ...cc, ...bcc].map(normalizePinAddress).filter(Boolean)))
  const keys = new Map<string, RecipientKey>()
  if (!addresses.length) return { recipients, view: { state: 'empty' }, context, keys }
  if (!context) return { recipients, view: { state: 'plain', reasons: ['Your key is locked.'] }, context, keys }
  if (!context.ownUsable) {
    return { recipients, view: { state: 'plain', reasons: ["Your key can't encrypt or sign. Make a new one in Settings."] }, context, keys }
  }
  if (!context.pins.ready) return { recipients, view: { state: 'plain', reasons: [pinStoreReason(context.pins)], confirm: true }, context, keys }
  const ownFingerprint = context.ownPublic.getFingerprint().toUpperCase()
  const results = await Promise.all(
    addresses.map((address): Promise<RecipientKey> =>
      isOwnAddress(context, address)
        ? Promise.resolve({ status: 'ok', address, key: context.ownPublic, fingerprint: ownFingerprint, pinned: ownFingerprint })
        : context.keyring.resolve(address, signal),
    ),
  )
  for (const result of results) keys.set(result.address, result)
  const changes: KeyChange[] = []
  const reasons: string[] = []
  for (const result of results) {
    if (result.status === 'changed') changes.push({ address: result.address, pinned: result.pinned, fingerprint: result.fingerprint })
    const reason = reasonFor(result)
    if (reason && !reasons.includes(reason)) reasons.push(reason)
  }
  if (changes.length) return { recipients, view: { state: 'changed', changes, reasons }, context, keys }
  const confirm = results.some((result) => result.status !== 'ok' && result.status !== 'changed' && Boolean(result.pinned))
  if (reasons.length) return { recipients, view: confirm ? { state: 'plain', reasons, confirm } : { state: 'plain', reasons }, context, keys }
  return { recipients, view: { state: 'e2ee' }, context, keys }
}

export interface EncryptedSendParts {
  main: { raw: string; rcptTo: string[]; armored: string }
  copies: Array<{ raw: string; rcptTo: string }>
  messageId: string
}

function keyFor(plan: SecurityPlan, address: string): OpenPGP.PublicKey {
  const result = plan.keys.get(normalizePinAddress(address))
  if (!result || result.status !== 'ok') throw new Error('A recipient key is missing.')
  return result.key
}

export async function buildEncryptedSend(
  plan: SecurityPlan,
  headers: Omit<OuterHeaders, 'messageId' | 'date'>,
  body: MimeBody,
  now = new Date(),
): Promise<EncryptedSendParts> {
  const context = plan.context
  if (!context || plan.view.state !== 'e2ee') throw new Error('The message cannot be encrypted.')
  const messageId = newMessageId(headers.from.email)
  const sealed: OuterHeaders = { ...headers, messageId, date: now }
  const inner = buildProtectedInnerMime(sealed, body)
  const outer: OuterHeaders = { ...sealed, subject: HIDDEN_SUBJECT }
  const mainRcpt = [...headers.to, ...headers.cc]
  const mainKeys = [...new Set(mainRcpt.map(normalizePinAddress))].map((address) => keyFor(plan, address))
  const mainArmored = await encryptBytes(inner, [...mainKeys, context.ownPublic], context.ownKey)
  const main = { raw: buildEncryptedMessage(outer, mainArmored, { includeBcc: true }), rcptTo: mainRcpt, armored: mainArmored }
  const copies: EncryptedSendParts['copies'] = []
  const mainSet = new Set(mainRcpt.map(normalizePinAddress))
  for (const address of [...new Set(headers.bcc.map(normalizePinAddress))].filter((item) => !mainSet.has(item))) {
    const armored = await encryptBytes(inner, [keyFor(plan, address), context.ownPublic], context.ownKey)
    copies.push({ raw: buildEncryptedMessage(outer, armored, { includeBcc: false }), rcptTo: address })
  }
  return { main, copies, messageId }
}

export async function buildSealedDraft(
  context: E2eeContext,
  headers: Omit<OuterHeaders, 'messageId' | 'date'>,
  body: MimeBody,
  options: { quotesEncrypted: boolean },
  now = new Date(),
): Promise<{ raw: string; armored: string }> {
  const inner = buildSealedDraftMime(
    {
      from: headers.from.email,
      to: headers.to,
      cc: headers.cc,
      bcc: headers.bcc,
      subject: headers.subject,
      inReplyTo: headers.inReplyTo,
      references: headers.references,
      quotesEncrypted: options.quotesEncrypted,
    },
    body,
  )
  const armored = await encryptBytes(inner, [context.ownPublic], context.ownKey)
  return { raw: buildEncryptedMessage({ ...headers, subject: HIDDEN_SUBJECT, messageId: newMessageId(headers.from.email), date: now }, armored, { includeBcc: true }), armored }
}

export interface SealKey {
  publicKey: OpenPGP.PublicKey
  signingKey?: OpenPGP.PrivateKey
}

export type SealKeyResult = { state: 'ready'; key: SealKey } | { state: 'none' } | { state: 'unavailable' }

export interface SentCopy {
  raw: string
  messageId: string
  date: Date
  fingerprint: string
}

export interface StoredMessage {
  headers: OuterHeaders
  raw: Uint8Array
}

function sentHeaders(headers: Omit<OuterHeaders, 'messageId' | 'date'>, quotesEncrypted: boolean): DraftHeaders {
  const { to, cc, bcc, subject, inReplyTo, references } = headers
  return { from: headers.from.email, to, cc, bcc, subject, inReplyTo, references, quotesEncrypted, sent: true }
}

async function sealSent(key: SealKey, headers: OuterHeaders, inner: Uint8Array): Promise<{ raw: string; armored: string }> {
  const armored = await encryptBytes(inner, [key.publicKey], key.signingKey)
  return { raw: buildEncryptedMessage(headers, armored, { includeBcc: true }), armored }
}

export async function buildSentCopy(
  key: SealKey,
  headers: Omit<OuterHeaders, 'messageId' | 'date'>,
  body: MimeBody,
  options: { quotesEncrypted: boolean },
  now = new Date(),
): Promise<SentCopy> {
  const messageId = newMessageId(headers.from.email)
  const date = new Date(Math.floor(now.getTime() / 1000) * 1000)
  const inner = buildSealedDraftMime(sentHeaders(headers, options.quotesEncrypted), body)
  return { raw: (await sealSent(key, { ...headers, messageId, date }, inner)).raw, messageId, date, fingerprint: key.publicKey.getFingerprint() }
}

export async function buildLockedDraft(key: SealKey, headers: Omit<OuterHeaders, 'messageId' | 'date'>, body: MimeBody, options: { quotesEncrypted: boolean }, now = new Date()): Promise<{ raw: string; armored: string }> {
  const inner = buildSealedDraftMime(sentHeaders(headers, options.quotesEncrypted), body)
  return sealSent(key, { ...headers, subject: HIDDEN_SUBJECT, messageId: newMessageId(headers.from.email), date: now }, inner)
}

export async function sealStoredMessage(key: SealKey, message: StoredMessage): Promise<string> {
  return (await sealSent(key, message.headers, wrapStoredMessage(sentHeaders(message.headers, false), message.raw))).raw
}

export interface OpenedMessage {
  data: Uint8Array
  signed: boolean
  verified: boolean
  sender: RecipientKey | null
  fingerprint?: string
}

export async function openEncryptedMessage(
  context: E2eeContext,
  armored: string,
  fromAddress: string,
  ownAddresses: Set<string>,
  stillCurrent: () => boolean = () => true,
): Promise<OpenedMessage | null> {
  const senderAddress = normalizePinAddress(fromAddress)
  const own = ownAddresses.has(senderAddress)
  const sender = own ? null : await context.keyring.resolve(senderAddress)
  if (!stillCurrent()) return null
  const verificationKey = own ? context.ownPublic : sender?.status === 'ok' ? sender.key : undefined
  const result = await decryptBytes(armored, context.ownKey, verificationKey)
  if (!stillCurrent()) return null
  let verified = result.verified
  if (verified && sender?.status === 'ok' && !sender.pinned) {
    try {
      await context.pins.pin(sender.address, sender.fingerprint, undefined)
    } catch {
      verified = false
    }
    if (!stillCurrent()) return null
  }
  return { data: result.data, signed: result.signed, verified, sender, fingerprint: verified ? result.signerFingerprint : undefined }
}

export function sealedDraftFrom(opened: OpenedMessage): SealedDraft | null {
  return opened.verified ? parseSealedDraft(opened.data) : null
}

export async function readEncryptedMessage(
  context: E2eeContext,
  armored: string,
  fromAddress: string,
  ownAddresses: Set<string>,
  stillCurrent: () => boolean,
): Promise<{ opened: OpenedMessage; body: MimeBody; sentCopy: boolean } | null> {
  const opened = await openEncryptedMessage(context, armored, fromAddress, ownAddresses, stillCurrent)
  if (!opened) return null
  const body = parseMime(opened.data)
  const sentCopy = ownAddresses.has(normalizePinAddress(fromAddress)) && isSentCopy(opened, ownAddresses)
  return stillCurrent() ? { opened, body, sentCopy } : null
}

function isSentCopy(opened: OpenedMessage, ownAddresses: ReadonlySet<string>): boolean {
  if (opened.signed && !opened.verified) return false
  const headers = parseDraftHeaders(opened.data)
  return Boolean(headers?.sent && ownAddresses.has(normalizePinAddress(headers.from)))
}

export type SealedDraftOpen = { kind: 'draft'; draft: SealedDraft } | { kind: 'own-message' } | { kind: 'refused' }

export async function openSealedDraftMessage(
  context: E2eeContext,
  armored: string,
  stillCurrent: () => boolean,
  ownAddresses: ReadonlySet<string> = new Set([normalizePinAddress(context.account)]),
): Promise<SealedDraftOpen | null> {
  const own = normalizePinAddress(context.account)
  const opened = await openEncryptedMessage(context, armored, own, new Set([own]), stillCurrent)
  if (!opened || !stillCurrent()) return null
  const draft = isSentCopy(opened, ownAddresses) ? parseSealedDraft(opened.data) : sealedDraftFrom(opened)
  if (draft) return { kind: 'draft', draft }
  return opened.verified ? { kind: 'own-message' } : { kind: 'refused' }
}

interface DecryptSource {
  from: { email: string }
  pgpArmor?: string
  pgpBlobId?: string
}

export function sameEncryptedSource(a: DecryptSource, b: DecryptSource): boolean {
  return a.from.email.trim().toLowerCase() === b.from.email.trim().toLowerCase() && (a.pgpArmor ?? '') === (b.pgpArmor ?? '') && (a.pgpBlobId ?? '') === (b.pgpBlobId ?? '')
}

export function keepDecrypted<T extends DecryptSource & { subject?: string; outerSubject?: string; textBody: string; htmlBody?: string; preview: string; decryptedAttachments?: unknown; security: { encrypted: boolean; decrypted: boolean } }>(
  previous: T | undefined,
  item: T,
): T {
  if (!previous || !(item.pgpArmor || item.pgpBlobId) || !previous.security.encrypted || !previous.security.decrypted) return item
  if (!sameEncryptedSource(previous, item)) return item
  return { ...item, subject: previous.outerSubject !== undefined ? previous.subject : item.subject, outerSubject: previous.outerSubject, textBody: previous.textBody, htmlBody: previous.htmlBody, preview: previous.preview, decryptedAttachments: previous.decryptedAttachments, security: previous.security }
}

export function revealSubject<T extends { subject: string; outerSubject?: string }>(item: T, inner: string | undefined): T {
  const subject = cleanLine(inner, 998)
  if (!subject) return item
  return { ...item, subject, outerSubject: item.outerSubject ?? item.subject }
}

export function lockMessages<T extends { subject?: string; outerSubject?: string; pgpArmor?: string; pgpBlobId?: string; security: { encrypted: boolean; decrypted: boolean } }>(
  messages: T[],
): T[] {
  return messages.map((item) =>
    (item.pgpArmor || item.pgpBlobId || item.security.encrypted) && item.security.decrypted
      ? {
          ...item,
          subject: item.outerSubject ?? item.subject,
          outerSubject: undefined,
          textBody: '',
          htmlBody: undefined,
          preview: LOCKED_PREVIEW,
          decryptedAttachments: undefined,
          security: { encrypted: false, decrypted: false, signed: false, verified: false },
        }
      : item.outerSubject !== undefined
        ? { ...item, subject: item.outerSubject, outerSubject: undefined }
        : item,
  )
}
