import {
  buildForwardQuote,
  buildReplyQuote,
  plainTextToHtml,
  serializeComposerHtml,
  signatureHtml,
  swapSignatureHtml,
  swapSignatureText,
  type ComposedBody,
} from './composeHtml'
import {
  ATTACHMENT_SIZE_MESSAGE,
  MAX_ATTACHMENT_TOTAL_BYTES,
  SendCanceledError,
  SendFailedError,
  refusedMessage,
  cleanAttachmentName,
  cleanMimeType,
  newGroupKeyword,
  validateOutgoing,
  type EncryptedGroupResult,
  type JmapClient,
  type OutgoingAttachment,
  type OutgoingMessage,
  type SentDraft,
} from './jmap'
import {
  buildEncryptedSend,
  buildLockedDraft,
  buildSealedDraft,
  buildSentCopy,
  evaluateSecurity,
  recipientsSignature,
  type E2eeContext,
  type SealKey,
  type SealKeyResult,
  type SecurityPlan,
  type SecurityView,
  type SentCopy,
} from './e2ee'
import { HIDDEN_SUBJECT, type MimeAttachment, type MimeBody, type SealedDraft } from './mime'
import { NOTICE_WITH_ACTION_MS, type NoticeCenter } from './notices.svelte'
import type { SessionGuard } from './sessionGuard'
import type { MailMessage, MailboxRole } from './types'
import { LOCKED_PREVIEW } from './types'

export const AUTOSAVE_DELAY_MS = 1500
export const MAX_FORWARD_ATTACHMENTS = 50

export interface ForwardFile {
  name: string
  type: string
  bytes: Uint8Array
}

export interface DraftAttachment {
  key: string
  name: string
  type: string
  size: number
  blobId?: string
  local?: boolean
  fromEncrypted?: boolean
  status: 'uploading' | 'ready' | 'failed'
  error?: string
}

export interface ComposeSecurity {
  recipients: string
  view: SecurityView
}

export interface ComposeDraft {
  key: string
  serverId: string | null
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  showCc: boolean
  subject: string
  html: string
  plain: boolean
  plainText: string
  signature: string | null
  attachments: DraftAttachment[]
  quote: ComposedBody | null
  includeQuote: boolean
  inReplyTo?: string[]
  references?: string[]
  replyToId?: string
  host: 'dock' | 'inline'
  state: 'open' | 'minimised'
  expanded: boolean
  saveState: 'idle' | 'saving' | 'saved' | 'error'
  sending: boolean
  closed: 'discarded' | 'sending' | null
  version: number
  savedVersion: number
  error: string
  editorKey: number
  sealed: boolean
  reopened: boolean
  security: ComposeSecurity
  quotesEncrypted: boolean
  prompt: 'key-change' | 'plain-confirm' | null
  plainWarnings: string[]
  saveBlocked: boolean
}

export interface E2eeDeps {
  context(): E2eeContext | null
  isCurrent(gen: number): boolean
  canSubmit(gen: number): boolean
  sealKey?(): Promise<SealKeyResult>
  hasKey?(): boolean
}

export interface DraftDeps {
  client(): JmapClient | null
  mailboxIds(): Record<MailboxRole, string>
  displayName(from: string): string
  signature(from: string): string | null
  defaultFrom(): string
  undoSeconds(): number
  canHold(): boolean
  composeExpanded(): boolean
  notices: NoticeCenter
  guard: SessionGuard
  local: {
    upsertDraft(message: MailMessage): void
    remove(id: string): void
    addSent(message: MailMessage): void
  }
  afterSend(): Promise<void>
  e2ee?: E2eeDeps
}

interface PlanEntry {
  recipients: string
  gen: number
  controller: AbortController
  promise: Promise<SecurityPlan>
}

function prefixedSubject(prefix: string, present: RegExp, subject: string): string {
  if (subject === HIDDEN_SUBJECT) return ''
  return present.test(subject) ? subject : `${prefix}${subject}`
}

function randomKey(): string {
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function draftBody(draft: Pick<ComposeDraft, 'plain' | 'plainText' | 'html' | 'quote' | 'includeQuote'>): ComposedBody {
  const own = draft.plain ? { html: '', text: draft.plainText.trim() } : serializeComposerHtml(draft.html)
  if (!draft.quote || !draft.includeQuote) return own
  return {
    html: draft.plain ? '' : `${own.html}${draft.quote.html}`,
    text: `${own.text}\n\n${draft.quote.text}`.trim(),
  }
}

export const QUOTE_WARNING = 'This reply quotes an encrypted message.'
export const FILES_WARNING = 'This message carries files from an encrypted message.'
export const DRAFT_KEY_UNCHECKED_MESSAGE = "This draft isn't saved, because it couldn't be encrypted. Try again."
export const SEALED_WARNING = 'This draft was saved encrypted.'
export const READABLE_COPY_WARNING = "Your key can't be used right now, so Sesame will be able to read your copy in Sent."
export const BIG_COPY_WARNING = 'This message is too big to store encrypted, so Sesame will be able to read your copy in Sent.'
export const COPY_FAILED_MESSAGE = "Your copy couldn't be encrypted, so the message wasn't sent. Try again."
export const COPY_UNFINISHED_MESSAGE = "Your copy in Sent isn't encrypted yet. Mail will finish that later."
export const STILL_IN_SENT_MESSAGE = "The message wasn't sent, but it's still in Sent."
export const COPY_LEFT_MESSAGE = "The message wasn't sent, but a copy is still in Sent. Mail will move it to Trash later."
export const REATTACH_MESSAGE = 'Attach this file again.'
export const KEY_CHANGED_AGAIN_MESSAGE = 'The key changed again. Check it before you confirm.'

const OVER_LIMIT = 'Over limit'
const ACCEPTED = 'Accepted for sending.'

export function attachmentState(draft: ComposeDraft): DraftAttachment['status'] {
  if (draft.attachments.some((att) => att.status === 'failed')) return 'failed'
  return draft.attachments.some((att) => att.status === 'uploading') ? 'uploading' : 'ready'
}

function attachmentProblem(draft: ComposeDraft): string {
  const state = attachmentState(draft)
  if (state === 'failed') {
    if (draft.attachments.some(att => att.error === OVER_LIMIT)) return ATTACHMENT_SIZE_MESSAGE
    return 'Remove the failed file and attach it again.'
  }
  if (state === 'uploading') return 'Wait for attachments to finish uploading.'
  return ''
}

function sentProblem(result: Pick<SentDraft, 'refused' | 'copyUnfinished'>): string {
  return [result.refused.length ? refusedMessage(result.refused, true) : '', result.copyUnfinished ? COPY_UNFINISHED_MESSAGE : ''].filter(Boolean).join(' ')
}

function savedState(draft: ComposeDraft): ComposeDraft['saveState'] {
  const state = attachmentState(draft)
  if (state === 'failed') return 'error'
  if (state === 'uploading' || draft.version !== draft.savedVersion) return 'idle'
  return 'saved'
}

function changeList(changes: ReadonlyArray<{ address: string; pinned: string; fingerprint: string }>): string {
  return changes
    .map((change) => `${change.address.toLowerCase()} ${change.pinned} ${change.fingerprint}`)
    .sort()
    .join('\n')
}

function fingerprintOf(context: E2eeContext): string {
  return context.ownPublic.getFingerprint()
}

export function partlyCanceledMessage(recipients: string[]): string {
  return recipients.length ? `Couldn't cancel for ${recipients.join(', ')}. The rest was canceled.` : "Some copies couldn't be canceled."
}

export function quotesEncryptedText(draft: Pick<ComposeDraft, 'quotesEncrypted' | 'quote' | 'includeQuote'>): boolean {
  return draft.quotesEncrypted && (!draft.quote || draft.includeQuote)
}

export function carriesEncryptedFiles(draft: Pick<ComposeDraft, 'attachments'>): boolean {
  return draft.attachments.some((att) => att.fromEncrypted)
}

export function quotesEncryptedMail(draft: Pick<ComposeDraft, 'quotesEncrypted' | 'quote' | 'includeQuote' | 'attachments'>): boolean {
  return quotesEncryptedText(draft) || carriesEncryptedFiles(draft)
}

export function isDraftEmpty(draft: ComposeDraft): boolean {
  const body = draft.plain ? draft.plainText.trim() : serializeComposerHtml(draft.html).text.replace(/^--\s*[\s\S]*$/m, '').trim()
  return !draft.to.length && !draft.cc.length && !draft.bcc.length && !draft.subject.trim() && !body && !draft.attachments.length
}

function needsSaving(draft: ComposeDraft): boolean {
  return draft.serverId ? draft.version !== draft.savedVersion : !isDraftEmpty(draft)
}

export function formatSendTime(date: Date): string {
  return date.toLocaleString(undefined, { weekday: 'short', hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })
}

export class DraftManager {
  drafts = $state<ComposeDraft[]>([])
  private readonly deps: DraftDeps
  private readonly timers = new Map<string, ReturnType<typeof setTimeout>>()
  private readonly chains = new Map<string, Promise<void>>()
  private readonly pendingSends = new Set<ReturnType<typeof setTimeout>>()
  private readonly inFlight = new Set<Promise<unknown>>()
  private readonly bytes = new Map<string, Uint8Array>()
  private readonly plans = new Map<string, PlanEntry>()
  private readonly encryptedHolds = new Map<ReturnType<typeof setTimeout>, () => void>()

  constructor(deps: DraftDeps) {
    this.deps = deps
  }

  pendingSendCount = $state(0)

  private syncPending(): void {
    this.pendingSendCount = this.pendingSends.size + this.inFlight.size
  }

  private track<T>(request: Promise<T>): Promise<T> {
    this.inFlight.add(request)
    this.syncPending()
    return request.finally(() => {
      this.inFlight.delete(request)
      this.syncPending()
    })
  }

  get hasPendingSends(): boolean {
    return this.pendingSendCount > 0
  }

  get hasUnsavedAttachments(): boolean {
    return this.visible.some((draft) => draft.attachments.length > 0 && (!draft.serverId || savedState(draft) !== 'saved'))
  }

  get storesEncryptedCopy(): boolean {
    return this.deps.e2ee?.hasKey?.() ?? Boolean(this.deps.e2ee?.context()?.ownUsable)
  }

  get visible(): ComposeDraft[] {
    return this.drafts.filter((draft) => !draft.closed)
  }

  find(key: string): ComposeDraft | undefined {
    return this.drafts.find((draft) => draft.key === key)
  }

  private base(patch: Partial<ComposeDraft>): ComposeDraft {
    const from = patch.from ?? this.deps.defaultFrom()
    const signature = this.deps.signature(from)?.trim() ?? ''
    return {
      key: randomKey(),
      serverId: null,
      from,
      to: [],
      cc: [],
      bcc: [],
      showCc: false,
      subject: '',
      html: `<p><br></p>${signatureHtml(signature)}`,
      plain: false,
      plainText: '',
      signature,
      attachments: [],
      quote: null,
      includeQuote: true,
      host: 'dock',
      state: 'open',
      expanded: this.deps.composeExpanded(),
      saveState: 'idle',
      sending: false,
      closed: null,
      version: 0,
      savedVersion: 0,
      error: '',
      editorKey: 0,
      sealed: Boolean(this.deps.e2ee?.context()?.ownUsable),
      reopened: false,
      security: { recipients: '', view: { state: 'empty' } },
      quotesEncrypted: false,
      prompt: null,
      plainWarnings: [],
      saveBlocked: false,
      ...patch,
    }
  }

  private add(draft: ComposeDraft): ComposeDraft {
    if (draft.host === 'dock' && draft.state === 'open') {
      for (const other of this.drafts) if (other.host === 'dock' && other.state === 'open') other.state = 'minimised'
    }
    if (draft.host === 'inline') {
      for (const other of this.drafts) {
        if (other.host === 'inline' && !other.closed) {
          other.host = 'dock'
          other.state = 'minimised'
        }
      }
    }
    this.drafts.push(draft)
    const added = this.drafts[this.drafts.length - 1]
    void this.refreshSecurity(added.key)
    return added
  }

  openNew(patch: Partial<ComposeDraft> = {}): ComposeDraft {
    return this.add(this.base(patch))
  }

  openReply(message: MailMessage, from: string, recipients?: { to: string[]; cc: string[] }): ComposeDraft {
    const existing = this.visible.find((draft) => draft.replyToId === message.id)
    if (existing) {
      this.setLayout(existing.key, { state: 'open' })
      if (recipients && !existing.to.length && !existing.cc.length) {
        existing.to = [...recipients.to]
        existing.cc = [...recipients.cc]
        existing.showCc = existing.showCc || recipients.cc.length > 0
        this.update(existing.key, {})
      }
      return existing
    }
    const subject = prefixedSubject('Re: ', /^re:/i, message.subject)
    const references = [...(message.references ?? []), ...(message.messageId ?? [])]
    const encrypted = Boolean(message.pgpArmor || message.pgpBlobId || message.security.encrypted)
    const readable = !encrypted || message.security.decrypted
    return this.add(
      this.base({
        from,
        to: recipients ? [...recipients.to] : [message.from.email],
        cc: recipients ? [...recipients.cc] : [],
        showCc: Boolean(recipients?.cc.length),
        subject,
        quote: readable ? buildReplyQuote(message) : null,
        quotesEncrypted: encrypted && readable && !message.security.sentCopy,
        ...(encrypted && readable ? { sealed: true } : {}),
        inReplyTo: message.messageId,
        references: references.length ? references : undefined,
        replyToId: message.id,
        host: 'inline',
        expanded: false,
      }),
    )
  }

  openForward(message: MailMessage, from: string, files: ForwardFile[] = []): ComposeDraft {
    const subject = prefixedSubject('Fwd: ', /^fwd?:/i, message.subject)
    const encrypted = Boolean(message.pgpArmor || message.pgpBlobId || message.security.encrypted)
    const readable = !encrypted || message.security.decrypted
    const attachments: DraftAttachment[] = []
    let total = 0
    let skipped = 0
    const take = (size: number): boolean => {
      if (attachments.length >= MAX_FORWARD_ATTACHMENTS || total + size > MAX_ATTACHMENT_TOTAL_BYTES) {
        skipped += 1
        return false
      }
      total += size
      return true
    }
    if (encrypted) {
      for (const file of readable ? files : []) {
        if (!take(file.bytes.byteLength)) continue
        const key = randomKey()
        this.bytes.set(key, file.bytes)
        attachments.push({ key, name: cleanAttachmentName(file.name), type: cleanMimeType(file.type), size: file.bytes.byteLength, local: true, fromEncrypted: !message.security.sentCopy, status: 'ready' })
      }
    } else {
      for (const att of message.attachments ?? []) {
        if (!att.blobId || !take(att.size)) continue
        attachments.push({ key: randomKey(), name: cleanAttachmentName(att.name), type: cleanMimeType(att.type ?? ''), size: att.size, blobId: att.blobId, status: 'ready' })
      }
    }
    if (skipped) this.deps.notices.showError(ATTACHMENT_SIZE_MESSAGE)
    return this.add(
      this.base({
        from,
        subject,
        quote: readable ? buildForwardQuote(message) : null,
        quotesEncrypted: encrypted && readable && !message.security.sentCopy,
        ...(encrypted && readable ? { sealed: true } : {}),
        attachments,
        references: message.messageId?.length ? [...(message.references ?? []), ...message.messageId] : undefined,
      }),
    )
  }

  openExisting(message: MailMessage): ComposeDraft {
    const existing = this.visible.find((draft) => draft.serverId === message.id)
    if (existing) {
      this.setLayout(existing.key, { state: 'open' })
      return existing
    }
    const html = message.htmlBody ? serializeComposerHtml(message.htmlBody).html : plainTextToHtml(message.textBody)
    const opened = this.add(
      this.base({
        serverId: message.id,
        signature: this.deps.signature(message.from.email)?.trim() ?? null,
        reopened: true,
        from: message.from.email,
        to: message.to.map((item) => item.email),
        cc: (message.cc ?? []).map((item) => item.email),
        bcc: (message.bcc ?? []).map((item) => item.email),
        showCc: Boolean(message.cc?.length || message.bcc?.length),
        subject: message.subject === '(No subject)' ? '' : message.subject,
        html,
        attachments: (message.attachments ?? [])
          .filter((att) => att.blobId)
          .map((att) => ({
            key: randomKey(),
            name: cleanAttachmentName(att.name),
            type: cleanMimeType(att.type ?? ''),
            size: att.size,
            blobId: att.blobId,
            status: 'ready' as const,
          })),
        inReplyTo: message.inReplyTo,
        references: message.references,
        saveState: 'saved',
      }),
    )
    if (this.deps.e2ee?.context()?.ownUsable) {
      opened.savedVersion = opened.version - 1
      opened.saveState = 'idle'
      void this.flush(opened.key)
    }
    return opened
  }

  openSealed(message: MailMessage, sealed: SealedDraft): ComposeDraft {
    const existing = this.visible.find((draft) => draft.serverId === message.id)
    if (existing) {
      this.setLayout(existing.key, { state: 'open' })
      return existing
    }
    const { headers, body } = sealed
    const attachments: DraftAttachment[] = body.attachments.slice(0, 50).map((att) => {
      const key = randomKey()
      this.bytes.set(key, att.bytes)
      return { key, name: cleanAttachmentName(att.name), type: cleanMimeType(att.type), size: att.bytes.byteLength, local: true, status: 'ready' as const }
    })
    const html = body.html ? serializeComposerHtml(body.html).html : plainTextToHtml(body.text)
    return this.add(
      this.base({
        serverId: message.id,
        signature: this.deps.signature(headers.from)?.trim() ?? null,
        reopened: true,
        from: headers.from,
        to: headers.to,
        cc: headers.cc,
        bcc: headers.bcc,
        showCc: Boolean(headers.cc.length || headers.bcc.length),
        subject: headers.subject,
        html,
        attachments,
        inReplyTo: headers.inReplyTo,
        references: headers.references,
        quotesEncrypted: headers.quotesEncrypted,
        saveState: 'saved',
        sealed: true,
      }),
    )
  }

  update(key: string, patch: Partial<ComposeDraft>): void {
    const draft = this.find(key)
    if (!draft || draft.closed) return
    if (typeof patch.from === 'string' && patch.from !== draft.from) Object.assign(patch, this.swapSignature(draft, patch.from, patch))
    Object.assign(draft, patch)
    draft.version += 1
    const failed = attachmentState(draft) === 'failed'
    draft.error = failed ? attachmentProblem(draft) : ''
    draft.saveState = failed ? 'error' : 'idle'
    if ('to' in patch || 'cc' in patch || 'bcc' in patch) {
      draft.prompt = null
      void this.refreshSecurity(key)
    }
    this.schedule(key)
  }

  private swapSignature(draft: ComposeDraft, from: string, patch: Partial<ComposeDraft>): Partial<ComposeDraft> {
    const before = draft.signature ?? this.deps.signature(draft.from)?.trim() ?? ''
    const after = this.deps.signature(from)?.trim() ?? ''
    if (before === after) return {}
    const swap = { before, after, holdsQuote: draft.reopened }
    const nextHtml = swapSignatureHtml(patch.html ?? draft.html, swap)
    const nextText = swapSignatureText(patch.plainText ?? draft.plainText, swap)
    if ((draft.plain ? nextText : nextHtml) === null) return { signature: before }
    const swapped: Partial<ComposeDraft> = { signature: after }
    if (nextHtml !== null) swapped.html = nextHtml
    if (nextText !== null) swapped.plainText = nextText
    if (swapped.html !== undefined) swapped.editorKey = (patch.editorKey ?? draft.editorKey) + 1
    return swapped
  }

  refreshSecurity(key: string, force = false): Promise<SecurityPlan | null> {
    const draft = this.find(key)
    if (!draft || draft.closed === 'discarded') return Promise.resolve(null)
    const recipients = recipientsSignature(draft.to, draft.cc, draft.bcc)
    const live = this.deps.e2ee?.context() ?? null
    const context = live && this.deps.e2ee?.canSubmit(live.gen) ? live : null
    const gen = context?.gen ?? -1
    const existing = this.plans.get(key)
    if (!force && existing && existing.recipients === recipients && existing.gen === gen) return existing.promise
    if (existing && (existing.recipients !== recipients || existing.gen !== gen)) existing.controller.abort()
    const controller = new AbortController()
    draft.security = { recipients, view: { state: 'checking' } }
    const promise = evaluateSecurity(context, [...draft.to], [...draft.cc], [...draft.bcc], controller.signal).then((plan) => {
      const entry = this.plans.get(key)
      const current = this.find(key)
      if (entry?.promise === promise && current) current.security = { recipients: plan.recipients, view: plan.view }
      return plan
    })
    this.plans.set(key, { recipients, gen, controller, promise })
    return promise
  }

  refreshAll(): void {
    for (const draft of this.visible) void this.refreshSecurity(draft.key, true)
  }

  async confirmKeyChange(key: string): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.closed || draft.security.view.state !== 'changed') return
    const shown = changeList(draft.security.view.changes)
    const plan = await this.refreshSecurity(key)
    const current = this.find(key)
    if (!current || current.closed || !plan || plan.view.state !== 'changed' || !plan.context) return
    if (plan.recipients !== recipientsSignature(current.to, current.cc, current.bcc)) return
    if (changeList(plan.view.changes) !== shown) {
      current.prompt = 'key-change'
      current.error = KEY_CHANGED_AGAIN_MESSAGE
      return
    }
    try {
      for (const change of plan.view.changes) {
        await plan.context.pins.pin(change.address, change.fingerprint, change.pinned)
      }
      current.prompt = null
      current.error = ''
    } catch (err) {
      current.error = err instanceof Error ? err.message : 'The new key could not be saved.'
    }
    await this.refreshSecurity(key, true)
  }

  reviewKeyChange(key: string): void {
    const draft = this.find(key)
    if (draft && draft.security.view.state === 'changed') draft.prompt = 'key-change'
  }

  dismissPrompt(key: string): void {
    const draft = this.find(key)
    if (draft) draft.prompt = null
  }

  async lockPrepare(): Promise<void> {
    await Promise.all(this.visible.filter((draft) => draft.sealed).map((draft) => this.flush(draft.key)))
  }

  afterLock(): void {
    for (const cancel of [...this.encryptedHolds.values()]) cancel()
    this.encryptedHolds.clear()
    this.syncPending()
    this.pruneBytes()
    this.refreshAll()
  }

  afterUnlock(rekeyed = false): void {
    const usable = Boolean(this.deps.e2ee?.context()?.ownUsable)
    for (const draft of this.visible) {
      const resealed = usable && Boolean(draft.serverId) && (!draft.sealed || rekeyed)
      if (usable) draft.sealed = true
      if (resealed) draft.savedVersion = draft.version - 1
      if (draft.saveBlocked || resealed) {
        draft.saveBlocked = false
        if (draft.saveState === 'error') draft.error = ''
        this.schedule(draft.key)
      }
    }
    this.refreshAll()
  }

  setLayout(key: string, patch: Partial<Pick<ComposeDraft, 'state' | 'expanded' | 'host'>>): void {
    const draft = this.find(key)
    if (!draft || draft.closed) return
    if (patch.state === 'open' && (patch.host ?? draft.host) === 'dock') {
      for (const other of this.drafts) if (other !== draft && other.host === 'dock' && other.state === 'open') other.state = 'minimised'
    }
    Object.assign(draft, patch)
    if (patch.state === 'minimised') void this.flush(key)
  }

  async saveAll(): Promise<boolean> {
    await Promise.all(this.visible.map((draft) => this.flush(draft.key)))
    return this.visible.every((draft) => !needsSaving(draft))
  }

  private schedule(key: string): void {
    const existing = this.timers.get(key)
    if (existing) clearTimeout(existing)
    this.timers.set(
      key,
      setTimeout(() => {
        this.timers.delete(key)
        void this.flush(key)
      }, AUTOSAVE_DELAY_MS),
    )
  }

  flush(key: string): Promise<void> {
    const timer = this.timers.get(key)
    if (timer) {
      clearTimeout(timer)
      this.timers.delete(key)
    }
    const previous = this.chains.get(key) ?? Promise.resolve()
    const next = previous.then(() => this.saveNow(key)).catch(() => undefined)
    this.chains.set(key, next)
    return next
  }

  outgoing(draft: ComposeDraft): OutgoingMessage {
    const body = draftBody(draft)
    return {
      from: { name: this.deps.displayName(draft.from), email: draft.from },
      to: [...draft.to],
      cc: [...draft.cc],
      bcc: [...draft.bcc],
      subject: draft.subject,
      html: body.html,
      text: body.text,
      attachments: draft.attachments
        .filter((att) => att.status === 'ready' && att.blobId)
        .map((att) => ({ blobId: att.blobId as string, name: att.name, type: att.type, size: att.size })),
      inReplyTo: draft.inReplyTo ? [...draft.inReplyTo] : undefined,
      references: draft.references ? [...draft.references] : undefined,
    }
  }

  private localMessage(draft: ComposeDraft, id: string, mailbox: MailboxRole): MailMessage {
    const body = draftBody(draft)
    return {
      id,
      mailbox,
      unread: false,
      draft: mailbox === 'drafts',
      from: { name: this.deps.displayName(draft.from) || draft.from, email: draft.from },
      to: draft.to.map((email) => ({ name: email, email })),
      cc: draft.cc.map((email) => ({ name: email, email })),
      bcc: draft.bcc.map((email) => ({ name: email, email })),
      receivedAt: new Date().toISOString(),
      subject: draft.subject.trim() || '(No subject)',
      preview: body.text.slice(0, 120),
      textBody: body.text,
      htmlBody: body.html || undefined,
      sizeBytes: body.text.length + body.html.length + draft.attachments.reduce((sum, att) => sum + att.size, 0),
      attachments: draft.attachments
        .filter((att) => att.status === 'ready')
        .map((att) => ({ name: att.name, size: att.size, blobId: att.blobId, type: att.type })),
      messageId: undefined,
      inReplyTo: draft.inReplyTo ? [...draft.inReplyTo] : undefined,
      references: draft.references ? [...draft.references] : undefined,
      security: { encrypted: false, decrypted: true, signed: false, verified: false },
    }
  }

  private sealedLocalMessage(draft: ComposeDraft, id: string, armored: string): MailMessage {
    return {
      ...this.localMessage(draft, id, 'drafts'),
      outerSubject: HIDDEN_SUBJECT,
      preview: LOCKED_PREVIEW,
      textBody: '',
      htmlBody: undefined,
      attachments: [],
      sizeBytes: armored.length,
      pgpArmor: armored,
      security: { encrypted: true, decrypted: false, signed: false, verified: false },
    }
  }

  private async saveNow(key: string): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.closed === 'discarded') return
    const version = draft.version
    if (!needsSaving(draft)) return
    const client = this.deps.client()
    let context: E2eeContext | null = null
    const gen = this.deps.guard.snapshot()
    const lockedKey = client && !this.deps.e2ee?.context() ? await this.sealKey() : null
    if (!this.deps.guard.isCurrent(gen)) return
    if (lockedKey?.state !== 'ready' && (draft.sealed || quotesEncryptedMail(draft))) {
      context = this.deps.e2ee?.context() ?? null
      if (!context || !context.ownUsable) {
        draft.saveBlocked = true
        draft.saveState = 'error'
        draft.error = context ? "Your key can't encrypt, so this draft can't be saved. Make a new key in Settings." : 'Unlock your mail to save this draft.'
        return
      }
      draft.sealed = true
    }
    if (!client) {
      const id = draft.serverId ?? `draft-${draft.key}`
      if (context) {
        const { armored } = await buildSealedDraft(context, this.sealedHeaders(draft), await this.mimeBody(draft, null), { quotesEncrypted: quotesEncryptedMail(draft) })
        const current = this.find(key)
        if (!current || current.closed === 'discarded' || !this.deps.e2ee?.isCurrent(context.gen)) return
        this.deps.local.upsertDraft(this.sealedLocalMessage(current, id, armored))
      } else {
        this.deps.local.upsertDraft(this.localMessage(draft, id, 'drafts'))
      }
      draft.serverId = id
      draft.savedVersion = version
      draft.saveState = savedState(draft)
      return
    }
    draft.saveState = 'saving'
    try {
      let armored = ''
      let id: string
      if (context) {
        const saved = await this.saveSealed(client, draft, context)
        id = saved.id
        armored = saved.armored
      } else if (lockedKey?.state === 'ready') {
        const saved = await buildLockedDraft(lockedKey.key, this.sealedHeaders(draft), await this.mimeBody(draft, client), { quotesEncrypted: quotesEncryptedMail(draft) })
        id = await client.saveSealedDraft(saved.raw, this.deps.mailboxIds().drafts, draft.serverId ?? undefined)
        armored = saved.armored
      } else if (lockedKey?.state === 'unavailable') {
        throw new Error(DRAFT_KEY_UNCHECKED_MESSAGE)
      } else {
        id = await client.saveDraft(this.outgoing(draft), this.deps.mailboxIds().drafts, draft.serverId ?? undefined)
      }
      if (!this.deps.guard.isCurrent(gen)) return
      const current = this.find(key)
      if (!current) {
        await client.destroyEmails([id]).catch(() => undefined)
        return
      }
      const previous = current.serverId
      current.serverId = id
      if (current.closed !== 'discarded') {
        if (previous && previous !== id) this.deps.local.remove(previous)
        this.deps.local.upsertDraft(armored ? this.sealedLocalMessage(current, id, armored) : this.localMessage(current, id, 'drafts'))
      }
      current.savedVersion = version
      current.saveState = savedState(current)
      const now = this.deps.e2ee?.context() ?? null
      if (current.closed !== 'discarded' && current.sealed && now?.ownUsable && (!context || fingerprintOf(context) !== fingerprintOf(now))) {
        current.savedVersion = version - 1
        current.saveState = 'idle'
        this.schedule(key)
      }
    } catch (err) {
      if (!this.deps.guard.isCurrent(gen)) return
      const current = this.find(key)
      if (current) {
        current.saveState = 'error'
        current.error = err instanceof Error ? err.message : 'The draft could not be saved.'
      }
    }
  }

  private headersOf(draft: ComposeDraft): { clean: OutgoingMessage } {
    const clean = validateOutgoing({ ...this.outgoing(draft), attachments: [] }, { requireRecipient: false })
    return { clean }
  }

  private async mimeBody(draft: ComposeDraft, client: JmapClient | null): Promise<MimeBody> {
    const body = draftBody(draft)
    const attachments: MimeAttachment[] = []
    for (const att of draft.attachments) {
      if (att.status !== 'ready') continue
      let data = this.bytes.get(att.key)
      if (!data && att.blobId && client) {
        data = (await client.downloadBlob(att.blobId, MAX_ATTACHMENT_TOTAL_BYTES, att.name, att.type)) ?? undefined
        if (data) this.bytes.set(att.key, data)
      }
      if (!data) throw new Error('An attachment could not be read.')
      attachments.push({ name: att.name, type: att.type, bytes: data })
    }
    return { text: body.text, html: body.html, attachments }
  }

  private sealedHeaders(draft: ComposeDraft): Parameters<typeof buildSealedDraft>[1] {
    const { clean } = this.headersOf(draft)
    return { from: clean.from, to: clean.to, cc: clean.cc, bcc: clean.bcc, subject: clean.subject, inReplyTo: clean.inReplyTo, references: clean.references }
  }

  private async saveSealed(client: JmapClient, draft: ComposeDraft, context: E2eeContext): Promise<{ id: string; armored: string }> {
    const headers = this.sealedHeaders(draft)
    const body = await this.mimeBody(draft, client)
    const { raw, armored } = await buildSealedDraft(context, headers, body, { quotesEncrypted: quotesEncryptedMail(draft) })
    const id = await client.saveSealedDraft(raw, this.deps.mailboxIds().drafts, draft.serverId ?? undefined)
    return { id, armored }
  }

  private async uploadLocal(client: JmapClient, draft: ComposeDraft): Promise<OutgoingAttachment[]> {
    const out: OutgoingAttachment[] = []
    for (const att of draft.attachments) {
      if (att.status !== 'ready') continue
      if (att.blobId && !att.local) {
        out.push({ blobId: att.blobId, name: att.name, type: att.type, size: att.size })
        continue
      }
      const data = this.bytes.get(att.key)
      if (!data) throw new Error('An attachment could not be read.')
      const uploaded = await client.uploadBlob(new Blob([data as BlobPart], { type: att.type }), att.type)
      out.push({ blobId: uploaded.blobId, name: att.name, type: att.type, size: uploaded.size })
    }
    return out
  }

  private remove(key: string): void {
    const timer = this.timers.get(key)
    if (timer) clearTimeout(timer)
    this.timers.delete(key)
    this.chains.delete(key)
    this.plans.get(key)?.controller.abort()
    this.plans.delete(key)
    this.drafts = this.drafts.filter((draft) => draft.key !== key)
  }

  private forgetBytes(draft: ComposeDraft): void {
    for (const att of draft.attachments) this.bytes.delete(att.key)
  }

  private pruneBytes(): void {
    const kept = new Set(this.drafts.flatMap((draft) => draft.attachments.map((att) => att.key)))
    for (const attKey of [...this.bytes.keys()]) if (!kept.has(attKey)) this.bytes.delete(attKey)
  }

  private forgetBytesAfter(draft: ComposeDraft, ms: number): void {
    const keys = draft.attachments.map((att) => att.key)
    setTimeout(() => {
      const kept = new Set(this.drafts.flatMap((open) => open.attachments.map((att) => att.key)))
      for (const attKey of keys) if (!kept.has(attKey)) this.bytes.delete(attKey)
    }, ms)
  }

  async close(key: string): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.closed || draft.sending) return
    const problem = attachmentProblem(draft)
    if (problem) {
      this.setLayout(key, { state: 'open' })
      draft.error = problem
      return
    }
    if (isDraftEmpty(draft) && !draft.serverId) {
      this.remove(key)
      return
    }
    await this.flush(key)
    const current = this.find(key)
    if (!current || current.closed || current.sending) return
    if (!current.serverId || current.saveState === 'error' || savedState(current) !== 'saved') {
      this.setLayout(key, { state: 'open' })
      this.deps.notices.showError('The draft could not be saved, so it stays open.')
      return
    }
    this.forgetBytes(current)
    this.remove(key)
    this.deps.notices.show('Draft saved.')
  }

  async discard(key: string): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.closed) return
    draft.closed = 'discarded'
    const gen = this.deps.guard.snapshot()
    const client = this.deps.client()
    const timer = this.timers.get(key)
    if (timer) clearTimeout(timer)
    await (this.chains.get(key) ?? Promise.resolve())
    if (!this.deps.guard.isCurrent(gen)) return
    const id = draft.serverId
    this.forgetBytes(draft)
    this.remove(key)
    if (!id) return
    if (!client) {
      this.deps.local.remove(id)
      this.deps.notices.show('Draft discarded.')
      return
    }
    try {
      await client.destroyEmails([id])
      if (!this.deps.guard.isCurrent(gen)) return
      this.deps.local.remove(id)
      this.deps.notices.show('Draft discarded.')
    } catch {
      if (this.deps.guard.isCurrent(gen)) this.deps.notices.showError('The draft could not be discarded.')
    }
  }

  async attach(key: string, files: File[]): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.closed) return
    if (!files.length) return
    let total = draft.attachments.reduce((sum, att) => att.status === 'failed' ? sum : sum + att.size, 0)
    const client = this.deps.client()
    const gen = this.deps.guard.snapshot()
    const pending: { file: File; attKey: string }[] = []
    for (const file of files) {
      const item = { key: randomKey(), name: cleanAttachmentName(file.name), type: cleanMimeType(file.type), size: file.size }
      if (total + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
        draft.attachments.push({ ...item, status: 'failed', error: OVER_LIMIT })
        continue
      }
      total += file.size
      draft.attachments.push({ ...item, status: 'uploading' })
      pending.push({ file, attKey: item.key })
    }
    this.update(key, {})
    for (const { file, attKey } of pending) {
      if (!this.deps.guard.isCurrent(gen) || !this.find(key) || draft.closed) return
      if (!draft.attachments.some((item) => item.key === attKey)) continue
      if (draft.sealed) {
        try {
          const data = new Uint8Array(await file.arrayBuffer())
          if (!this.deps.guard.isCurrent(gen)) return
          const att = this.find(key)?.attachments.find((item) => item.key === attKey)
          if (!att) continue
          this.bytes.set(attKey, data)
          att.local = true
          att.size = data.byteLength
          att.status = 'ready'
          this.update(key, {})
        } catch {
          if (!this.deps.guard.isCurrent(gen)) return
          this.failAttachment(draft, attKey, 'Read failed')
        }
        continue
      }
      if (!client) {
        const att = draft.attachments.find((item) => item.key === attKey)
        if (att) {
          att.status = 'ready'
          att.blobId = `preview${attKey}`
        }
        this.update(key, {})
        continue
      }
      try {
        const uploaded = await client.uploadBlob(file, cleanMimeType(file.type))
        if (!this.deps.guard.isCurrent(gen)) return
        const att = this.find(key)?.attachments.find((item) => item.key === attKey)
        if (!att) continue
        att.blobId = uploaded.blobId
        att.size = uploaded.size
        att.status = 'ready'
        this.update(key, {})
      } catch {
        if (!this.deps.guard.isCurrent(gen)) return
        this.failAttachment(draft, attKey, 'Upload failed')
      }
    }
  }

  private failAttachment(draft: ComposeDraft, key: string, reason: string): void {
    const file = draft.attachments.find((item) => item.key === key)
    if (!file || draft.closed) return
    file.status = 'failed'
    file.error = reason
    draft.saveState = 'error'
    draft.error = attachmentProblem(draft)
  }

  removeAttachment(key: string, attKey: string): void {
    const draft = this.find(key)
    if (!draft) return
    this.bytes.delete(attKey)
    this.update(key, { attachments: draft.attachments.filter((att) => att.key !== attKey) })
  }

  private reopenPlain(draft: ComposeDraft, givenServerId: string | null, error = ''): ComposeDraft {
    const plainCopy = draft.sealed && Boolean(givenServerId) && givenServerId !== draft.serverId
    return this.reopen(draft, givenServerId, error, plainCopy, plainCopy)
  }

  private reopen(draft: ComposeDraft, givenServerId: string | null, error = '', unsaved = false, replace = false): ComposeDraft {
    const usable = Boolean(this.deps.e2ee?.context()?.ownUsable)
    const attachments = draft.attachments.map((att) => {
      const data = this.bytes.get(att.key)
      if (!data) return att.local ? { ...att, status: 'failed' as const, error: REATTACH_MESSAGE } : att
      const key = randomKey()
      this.bytes.delete(att.key)
      this.bytes.set(key, data)
      return { ...att, key }
    })
    const missing = attachments.some((att) => att.error === REATTACH_MESSAGE)
    const serverId = missing && !replace ? null : givenServerId
    const resave = unsaved || (usable && !draft.sealed && Boolean(serverId))
    const savedVersion = serverId && serverId === draft.serverId ? draft.savedVersion : draft.version
    const restored: ComposeDraft = {
      ...draft,
      key: randomKey(),
      serverId,
      closed: null,
      sending: false,
      host: 'dock',
      state: 'open',
      sealed: draft.sealed || usable,
      attachments,
      saveState: serverId && !resave && savedVersion === draft.version ? 'saved' : 'idle',
      savedVersion: resave ? Math.min(savedVersion, draft.version - 1) : savedVersion,
      error,
      editorKey: draft.editorKey + 1,
    }
    const added = this.add(restored)
    if (resave && serverId && added.sealed) void this.flush(added.key)
    return added
  }

  send(key: string, when?: Date, options: { confirmPlain?: boolean } = {}): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.sending || draft.closed) return Promise.resolve()
    return this.track(this.sendNow(key, when, options))
  }

  private async sendNow(key: string, when: Date | undefined, options: { confirmPlain?: boolean }): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.sending || draft.closed) return
    const problem = attachmentProblem(draft)
    if (problem) {
      draft.error = problem
      return
    }
    try {
      validateOutgoing({ ...this.outgoing(draft), attachments: [] }, { requireRecipient: true })
    } catch (err) {
      draft.error = err instanceof Error ? err.message : 'The message could not be sent.'
      return
    }
    const shown = draft.security.view.state
    draft.sending = true
    draft.error = ''
    const gen = this.deps.guard.snapshot()
    const client = this.deps.client()
    const sealing = client && shown !== 'e2ee' ? this.sealKey() : null
    let plan = await this.refreshSecurity(key, true)
    let seal = await sealing
    let current = this.find(key)
    if (current && plan && plan.recipients !== recipientsSignature(current.to, current.cc, current.bcc)) {
      plan = await this.refreshSecurity(key)
      current = this.find(key)
    }
    if (client && !seal && plan?.view.state !== 'e2ee') {
      seal = await this.sealKey()
      current = this.find(key)
    }
    if (!this.deps.guard.isCurrent(gen) || !current || current.closed) return
    const stop = (error: string, prompt: ComposeDraft['prompt'] = null): void => {
      current.sending = false
      current.error = error
      current.prompt = prompt
    }
    const attachmentError = attachmentProblem(current)
    if (attachmentError) return stop(attachmentError)
    if (!plan || plan.recipients !== recipientsSignature(current.to, current.cc, current.bcc)) {
      stop('Recipients changed. Press Send again.')
      return
    }
    const live = this.deps.e2ee?.context()
    if ((live && !this.deps.e2ee?.canSubmit(live.gen)) || (plan.context && plan.context.gen !== live?.gen)) {
      stop('Your key was locked. Unlock it to send this message.')
      return
    }
    if (plan.view.state === 'changed') {
      stop('', 'key-change')
      return
    }
    const encrypted = plan.view.state === 'e2ee'
    if (encrypted && (!plan.context || !this.deps.e2ee?.canSubmit(plan.context.gen))) {
      stop('Your key was locked. Unlock it to send this message.')
      return
    }
    const agreed = (warning: string): boolean => Boolean(options.confirmPlain && current.plainWarnings.includes(warning))
    if (!encrypted && seal?.state === 'unavailable' && options.confirmPlain && !agreed(READABLE_COPY_WARNING)) {
      current.plainWarnings = [READABLE_COPY_WARNING]
      stop('', 'plain-confirm')
      return
    }
    if (!encrypted && !options.confirmPlain) {
      const warnings: string[] = []
      const reasons = plan.view.state === 'plain' ? plan.view.reasons : []
      if ((plan.context && shown !== 'plain') || (plan.view.state === 'plain' && plan.view.confirm)) warnings.push(...reasons)
      if (current.sealed && (!plan.context || !plan.context.ownUsable)) warnings.push(SEALED_WARNING)
      if (quotesEncryptedText(current)) warnings.push(QUOTE_WARNING)
      if (carriesEncryptedFiles(current)) warnings.push(FILES_WARNING)
      if (seal?.state === 'unavailable') warnings.push(READABLE_COPY_WARNING)
      if (warnings.length) {
        current.plainWarnings = warnings
        stop('', 'plain-confirm')
        return
      }
    }
    let message: OutgoingMessage
    try {
      message = validateOutgoing(this.outgoing(current), { requireRecipient: true })
    } catch (err) {
      stop(err instanceof Error ? err.message : 'The message could not be sent.')
      return
    }
    let copy: SentCopy | undefined
    if (!encrypted && client && seal?.state === 'ready') {
      const version = current.version
      let built: SentCopy
      let fits: boolean
      try {
        built = await this.track(this.sealSent(client, $state.snapshot(current) as ComposeDraft, seal.key))
        fits = new Blob([built.raw]).size <= (await client.encryptedMessageLimit())
      } catch {
        if (this.deps.guard.isCurrent(gen)) stop(COPY_FAILED_MESSAGE)
        return
      }
      if (!this.deps.guard.isCurrent(gen) || !this.find(key) || current.closed) return
      if (current.version !== version) {
        stop('The message changed. Press Send again.')
        return
      }
      if (fits) copy = built
      else if (!agreed(BIG_COPY_WARNING)) {
        current.plainWarnings = [BIG_COPY_WARNING]
        stop('', 'plain-confirm')
        return
      }
    }
    current.closed = 'sending'
    current.prompt = null
    const timer = this.timers.get(key)
    if (timer) clearTimeout(timer)
    await this.track(this.chains.get(key) ?? Promise.resolve())
    if (!this.deps.guard.isCurrent(gen)) return
    const snapshot = $state.snapshot(current) as ComposeDraft
    const undo = when ? 0 : this.deps.undoSeconds()
    this.remove(key)

    if (!client) {
      let armored: string | undefined
      if (encrypted) {
        try {
          const parts = await buildEncryptedSend(plan, this.sealedHeaders(snapshot), await this.mimeBody(snapshot, null))
          armored = parts.main.armored
        } catch (err) {
          const text = err instanceof Error ? err.message : 'The message could not be sent.'
          this.reopen(snapshot, snapshot.serverId, text)
          return
        }
      }
      this.sendLocally(snapshot, message, when, undo, gen, armored)
      return
    }
    if (encrypted) {
      await this.sendEncrypted(client, snapshot, plan, when, undo, gen)
      return
    }
    if (snapshot.attachments.some((att) => att.local)) {
      try {
        const attachments = await this.track(this.uploadLocal(client, snapshot))
        if (!this.deps.guard.isCurrent(gen)) return
        message = validateOutgoing({ ...message, attachments }, { requireRecipient: true })
      } catch (err) {
        if (!this.deps.guard.isCurrent(gen)) return
        const text = err instanceof Error ? err.message : 'The message could not be sent.'
        this.reopen(snapshot, snapshot.serverId, text)
        this.deps.notices.showError(text)
        return
      }
    }
    if (!when && undo > 0 && !this.deps.canHold()) {
      await this.sendAfterDelay(client, snapshot, message, undo, gen, copy)
      return
    }
    const ids = this.deps.mailboxIds()
    const sentAt = Date.now()
    try {
      const result = await this.track(client.sendDraft({
        message,
        draftsMailboxId: ids.drafts,
        sentMailboxId: ids.sent,
        trashMailboxId: ids.trash,
        replaceId: snapshot.serverId ?? undefined,
        holdForSeconds: !when && undo > 0 ? undo : undefined,
        holdUntil: when,
        copy,
      }))
      if (!this.deps.guard.isCurrent(gen)) return
      const startedAt = result.submittedAt ?? sentAt
      const undoAction = {
        label: 'Undo',
        run: () => void this.undo(client, result, snapshot, gen),
      }
      if (when) {
        this.deps.notices.show('Scheduled', { message: formatSendTime(when), action: undoAction })
        this.forgetBytesAfter(snapshot, NOTICE_WITH_ACTION_MS)
      } else if (undo > 0) {
        this.deps.notices.show('Sending', { action: undoAction, durationMs: undo * 1000, expiresAt: startedAt + undo * 1000 - 500 })
        this.forgetBytesAfter(snapshot, undo * 1000)
      } else {
        this.forgetBytes(snapshot)
        this.deps.notices.show(ACCEPTED)
      }
      this.reportProblem(result)
      void this.deps.afterSend()
    } catch (err) {
      if (!this.deps.guard.isCurrent(gen)) return
      const draftId = err instanceof SendFailedError ? err.draftId : snapshot.serverId
      const text = err instanceof Error ? err.message : 'The message could not be sent.'
      this.reopenFailed(snapshot, draftId ?? null, text, err)
      this.deps.notices.showError(text)
    }
  }

  private reportProblem(result: Pick<SentDraft, 'refused' | 'copyUnfinished'>): void {
    const text = sentProblem(result)
    if (text) this.deps.notices.showError(text)
  }

  private forgetProblem(result: Pick<SentDraft, 'refused' | 'copyUnfinished'>): void {
    const text = sentProblem(result)
    if (text && this.deps.notices.error === text) this.deps.notices.clearError()
  }

  private async sealKey(): Promise<SealKeyResult> {
    const e2ee = this.deps.e2ee
    if (e2ee?.sealKey) return e2ee.sealKey().catch(() => ({ state: 'unavailable' }))
    const context = e2ee?.context()
    return context?.ownUsable ? { state: 'ready', key: { publicKey: context.ownPublic, signingKey: context.ownKey } } : { state: 'none' }
  }

  private async sealSent(client: JmapClient, draft: ComposeDraft, key: SealKey): Promise<SentCopy> {
    return buildSentCopy(key, this.sealedHeaders(draft), await this.mimeBody(draft, client), { quotesEncrypted: quotesEncryptedMail(draft) })
  }

  private reopenFailed(snapshot: ComposeDraft, draftId: string | null, text: string, err: unknown): void {
    if (err instanceof SendFailedError && err.stillInSent) this.reopen(snapshot, draftId, text, true)
    else this.reopenPlain(snapshot, draftId, text)
    if (err instanceof SendFailedError) void this.deps.afterSend()
  }

  private async sendEncrypted(
    client: JmapClient,
    snapshot: ComposeDraft,
    plan: SecurityPlan,
    when: Date | undefined,
    undo: number,
    gen: number,
  ): Promise<void> {
    const context = plan.context as E2eeContext
    const stillCurrent = (): boolean => this.deps.guard.isCurrent(gen) && Boolean(this.deps.e2ee?.canSubmit(context.gen))
    const fail = (err: unknown): void => {
      if (!this.deps.guard.isCurrent(gen)) return
      const text = err instanceof Error ? err.message : 'The message could not be sent.'
      const draftId = err instanceof SendFailedError ? err.draftId ?? snapshot.serverId : snapshot.serverId
      this.reopen(snapshot, draftId ?? null, text)
      this.deps.notices.showError(text)
    }
    let parts: Awaited<ReturnType<typeof buildEncryptedSend>>
    let from: string
    try {
      for (const result of plan.keys.values()) {
        if (result.status === 'ok' && !result.pinned) await this.track(context.pins.pin(result.address, result.fingerprint, undefined))
      }
      if (!stillCurrent()) throw new SendCanceledError()
      const body = await this.track(this.mimeBody(snapshot, client))
      if (!stillCurrent()) throw new SendCanceledError()
      const clean = validateOutgoing({ ...this.outgoing(snapshot), attachments: [] }, { requireRecipient: true })
      from = clean.from.email
      parts = await this.track(
        buildEncryptedSend(
          plan,
          { from: clean.from, to: clean.to, cc: clean.cc, bcc: clean.bcc, subject: clean.subject, inReplyTo: clean.inReplyTo, references: clean.references },
          body,
        ),
      )
      if (!stillCurrent()) throw new SendCanceledError()
      const limit = await this.track(client.encryptedMessageLimit())
      for (const raw of [parts.main.raw, ...parts.copies.map((copy) => copy.raw)]) {
        if (new Blob([raw]).size > limit) throw new Error(ATTACHMENT_SIZE_MESSAGE)
      }
    } catch (err) {
      fail(err)
      return
    }
    const ids = this.deps.mailboxIds()
    const groupKeyword = parts.copies.length ? newGroupKeyword() : undefined
    const submit = (holdForSeconds?: number): Promise<EncryptedGroupResult> =>
      this.track(
        client.sendEncryptedGroup({
          from,
          main: parts.main,
          copies: parts.copies,
          groupKeyword,
          draftsMailboxId: ids.drafts,
          sentMailboxId: ids.sent,
          replaceId: snapshot.serverId ?? undefined,
          holdForSeconds,
          holdUntil: when,
          stillCurrent,
        }),
      )
    if (!when && undo > 0 && !this.deps.canHold()) {
      let done = false
      let noticeId: number | undefined
      const cancel = (message: string): void => {
        if (done) return
        done = true
        clearTimeout(timer)
        this.deps.notices.dismiss(noticeId)
        this.pendingSends.delete(timer)
        this.encryptedHolds.delete(timer)
        this.syncPending()
        if (!this.deps.guard.isCurrent(gen)) return
        this.reopen(snapshot, snapshot.serverId)
        this.deps.notices.show(message)
      }
      const timer = setTimeout(() => {
        if (done) return
        done = true
        this.pendingSends.delete(timer)
        this.encryptedHolds.delete(timer)
        this.syncPending()
        if (!stillCurrent()) {
          fail(new SendCanceledError())
          return
        }
        void submit()
          .then((result) => {
            if (!this.deps.guard.isCurrent(gen)) return
            this.forgetBytes(snapshot)
            this.deps.notices.show(ACCEPTED)
            this.reportProblem(result)
            void this.deps.afterSend()
          })
          .catch(fail)
      }, undo * 1000)
      this.pendingSends.add(timer)
      this.encryptedHolds.set(timer, () => cancel('Sending stopped because your key was locked.'))
      this.syncPending()
      noticeId = this.deps.notices.show('Sending', {
        durationMs: undo * 1000,
        expiresAt: Date.now() + undo * 1000,
        action: { label: 'Undo', run: () => cancel('Sending undone.') },
      })
      return
    }
    const sentAt = Date.now()
    try {
      const result = await submit(!when && undo > 0 ? undo : undefined)
      if (!this.deps.guard.isCurrent(gen)) return
      const undoAction = { label: 'Undo', run: () => void this.undoGroup(client, result, snapshot, gen) }
      if (when) {
        this.deps.notices.show('Scheduled', { message: formatSendTime(when), action: undoAction })
        this.forgetBytesAfter(snapshot, NOTICE_WITH_ACTION_MS)
      } else if (undo > 0) {
        this.deps.notices.show('Sending', { action: undoAction, durationMs: undo * 1000, expiresAt: sentAt + undo * 1000 - 500 })
        this.forgetBytesAfter(snapshot, undo * 1000)
      } else {
        this.forgetBytes(snapshot)
        this.deps.notices.show(ACCEPTED)
      }
      this.reportProblem(result)
      void this.deps.afterSend()
    } catch (err) {
      fail(err)
    }
  }

  private async undoGroup(client: JmapClient, result: EncryptedGroupResult, snapshot: ComposeDraft, gen: number): Promise<void> {
    if (!this.deps.guard.isCurrent(gen)) return
    const ids = this.deps.mailboxIds()
    try {
      const outcome = await this.track(
        client.cancelGroup({
          submissionIds: result.submissionIds,
          mainSubmissionId: result.mainSubmissionId,
          emailId: result.emailId,
          copyEmailIds: result.copyEmailIds,
          draftsMailboxId: ids.drafts,
          sentMailboxId: ids.sent,
        }),
      )
      if (!this.deps.guard.isCurrent(gen)) return
      if (outcome.status === 'already-sent') {
        this.deps.notices.show('Already sent.')
        return
      }
      if (outcome.status === 'partly-sent') {
        const missed = outcome.notCanceled.flatMap((id) => result.submissionRecipients[result.submissionIds.indexOf(id)] ?? [])
        const text = partlyCanceledMessage(missed)
        if (outcome.mainCanceled) {
          this.reopen(snapshot, result.emailId, text, true)
          void this.deps.afterSend()
        }
        this.deps.notices.showError(text)
        return
      }
      this.reopen(snapshot, result.emailId, '', true)
      this.forgetProblem(result)
      this.reportUndone(outcome.status)
      void this.deps.afterSend()
    } catch (err) {
      if (this.deps.guard.isCurrent(gen)) {
        this.deps.notices.showError(err instanceof Error ? err.message : 'The message could not be held back.')
      }
    }
  }

  private reportUndone(status: 'canceled' | 'canceled-in-sent', copyLeft = false): void {
    if (status === 'canceled-in-sent') {
      this.deps.notices.showError(STILL_IN_SENT_MESSAGE)
      return
    }
    if (copyLeft) this.deps.notices.showError(COPY_LEFT_MESSAGE)
    this.deps.notices.show('Sending undone.')
  }

  private async undo(
    client: JmapClient,
    result: SentDraft,
    snapshot: ComposeDraft,
    gen: number,
  ): Promise<void> {
    if (!this.deps.guard.isCurrent(gen)) return
    const ids = this.deps.mailboxIds()
    try {
      const outcome = await this.track(
        client.cancelSubmission({
          submissionId: result.submissionId,
          emailId: result.emailId,
          copyOf: result.copyOf,
          draftsMailboxId: ids.drafts,
          sentMailboxId: ids.sent,
          trashMailboxId: ids.trash,
        }),
      )
      if (!this.deps.guard.isCurrent(gen)) return
      if (outcome.status === 'already-sent') {
        this.deps.notices.show('Already sent.')
        return
      }
      if (outcome.status === 'canceled-in-sent' || !outcome.emailId) this.reopen(snapshot, outcome.emailId, '', true)
      else this.reopenPlain(snapshot, outcome.emailId)
      this.forgetProblem(result)
      this.reportUndone(outcome.status, outcome.copyLeft)
      void this.deps.afterSend()
    } catch (err) {
      if (this.deps.guard.isCurrent(gen)) {
        this.deps.notices.showError(err instanceof Error ? err.message : 'The message could not be held back.')
      }
    }
  }

  private async sendAfterDelay(
    client: JmapClient,
    snapshot: ComposeDraft,
    message: OutgoingMessage,
    undo: number,
    gen: number,
    copy?: SentCopy,
  ): Promise<void> {
    const ids = this.deps.mailboxIds()
    let draftId = snapshot.serverId
    try {
      draftId = await this.track(
        copy ? client.saveSealedDraft(copy.raw, ids.drafts, snapshot.serverId ?? undefined) : client.saveDraft(message, ids.drafts, snapshot.serverId ?? undefined),
      )
    } catch (err) {
      if (!this.deps.guard.isCurrent(gen)) return
      this.reopen(snapshot, snapshot.serverId, err instanceof Error ? err.message : 'The message could not be sent.')
      return
    }
    if (!this.deps.guard.isCurrent(gen)) return
    let cancelled = false
    const timer = setTimeout(() => {
      this.pendingSends.delete(timer)
      this.syncPending()
      if (cancelled || !this.deps.guard.isCurrent(gen)) return
      void (async () => {
        try {
          const result = await this.track(client.sendDraft({ message, draftsMailboxId: ids.drafts, sentMailboxId: ids.sent, trashMailboxId: ids.trash, replaceId: draftId ?? undefined, copy }))
          if (!this.deps.guard.isCurrent(gen)) return
          this.forgetBytes(snapshot)
          this.deps.notices.show(ACCEPTED)
          this.reportProblem(result)
          void this.deps.afterSend()
        } catch (err) {
          if (!this.deps.guard.isCurrent(gen)) return
          const reopenedId = err instanceof SendFailedError ? err.draftId : draftId
          this.reopenFailed(snapshot, reopenedId ?? null, err instanceof Error ? err.message : 'The message could not be sent.', err)
          this.deps.notices.showError(err instanceof Error ? err.message : 'The message could not be sent.')
        }
      })()
    }, undo * 1000)
    this.pendingSends.add(timer)
    this.syncPending()
    this.deps.notices.show('Sending', {
      durationMs: undo * 1000,
      expiresAt: Date.now() + undo * 1000,
      action: {
        label: 'Undo',
        run: () => {
          if (cancelled || !this.pendingSends.has(timer)) return
          cancelled = true
          clearTimeout(timer)
          this.pendingSends.delete(timer)
          this.syncPending()
          this.reopenPlain(snapshot, draftId ?? null)
          this.deps.notices.show('Sending undone.')
        },
      },
    })
  }

  private sendLocally(snapshot: ComposeDraft, message: OutgoingMessage, when: Date | undefined, undo: number, gen: number, armored?: string): void {
    const sentId = `sent-${snapshot.key}`
    const deliver = (): void => {
      if (!this.deps.guard.isCurrent(gen)) return
      if (snapshot.serverId) this.deps.local.remove(snapshot.serverId)
      const local = armored ? { ...this.sealedLocalMessage(snapshot, sentId, armored), mailbox: 'sent' as const, draft: false } : this.localMessage(snapshot, sentId, 'sent')
      this.deps.local.addSent({ ...local, subject: message.subject || '(No subject)' })
    }
    if (when) {
      deliver()
      this.deps.notices.show('Scheduled', {
        message: formatSendTime(when),
        action: {
          label: 'Undo',
          run: () => {
            this.deps.local.remove(sentId)
            this.reopen(snapshot, null)
            this.deps.notices.show('Sending undone.')
          },
        },
      })
      return
    }
    if (undo <= 0) {
      deliver()
      this.deps.notices.show('Saved to Sent.')
      return
    }
    let cancelled = false
    const timer = setTimeout(() => {
      this.pendingSends.delete(timer)
      this.syncPending()
      if (!cancelled) deliver()
    }, undo * 1000)
    this.pendingSends.add(timer)
    this.syncPending()
    this.deps.notices.show('Sending', {
      durationMs: undo * 1000,
      expiresAt: Date.now() + undo * 1000,
      action: {
        label: 'Undo',
        run: () => {
          if (cancelled || !this.pendingSends.has(timer)) return
          cancelled = true
          clearTimeout(timer)
          this.pendingSends.delete(timer)
          this.syncPending()
          this.reopen(snapshot, snapshot.serverId)
          this.deps.notices.show('Sending undone.')
        },
      },
    })
  }

  reset(): void {
    for (const timer of this.timers.values()) clearTimeout(timer)
    for (const timer of this.pendingSends) clearTimeout(timer)
    for (const entry of this.plans.values()) entry.controller.abort()
    this.plans.clear()
    this.bytes.clear()
    this.encryptedHolds.clear()
    this.timers.clear()
    this.pendingSends.clear()
    this.inFlight.clear()
    this.pendingSendCount = 0
    this.chains.clear()
    this.drafts = []
  }
}
