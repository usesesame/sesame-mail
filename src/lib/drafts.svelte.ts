import {
  buildReplyQuote,
  plainTextToHtml,
  serializeComposerHtml,
  signatureHtml,
  type ComposedBody,
} from './composeHtml'
import {
  MAX_ATTACHMENT_TOTAL_BYTES,
  SendFailedError,
  cleanAttachmentName,
  cleanMimeType,
  validateOutgoing,
  type JmapClient,
  type OutgoingMessage,
} from './jmap'
import type { NoticeCenter } from './notices.svelte'
import type { SessionGuard } from './sessionGuard'
import type { MailMessage, MailboxRole } from './types'

export const AUTOSAVE_DELAY_MS = 1500

export interface DraftAttachment {
  key: string
  name: string
  type: string
  size: number
  blobId?: string
  status: 'uploading' | 'ready' | 'failed'
  error?: string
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
}

export interface DraftDeps {
  client(): JmapClient | null
  mailboxIds(): Record<MailboxRole, string>
  displayName(): string
  signature(): string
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

export function isDraftEmpty(draft: ComposeDraft): boolean {
  const body = draft.plain ? draft.plainText.trim() : serializeComposerHtml(draft.html).text.replace(/^--\s*[\s\S]*$/m, '').trim()
  return !draft.to.length && !draft.cc.length && !draft.bcc.length && !draft.subject.trim() && !body && !draft.attachments.length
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

  get visible(): ComposeDraft[] {
    return this.drafts.filter((draft) => !draft.closed)
  }

  find(key: string): ComposeDraft | undefined {
    return this.drafts.find((draft) => draft.key === key)
  }

  private base(patch: Partial<ComposeDraft>): ComposeDraft {
    const signature = signatureHtml(this.deps.signature())
    return {
      key: randomKey(),
      serverId: null,
      from: this.deps.defaultFrom(),
      to: [],
      cc: [],
      bcc: [],
      showCc: false,
      subject: '',
      html: `<p><br></p>${signature}`,
      plain: false,
      plainText: '',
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
    return this.drafts[this.drafts.length - 1]
  }

  openNew(patch: Partial<ComposeDraft> = {}): ComposeDraft {
    return this.add(this.base(patch))
  }

  openReply(message: MailMessage, from: string): ComposeDraft {
    const existing = this.visible.find((draft) => draft.replyToId === message.id)
    if (existing) {
      existing.state = 'open'
      return existing
    }
    const subject = /^re:/i.test(message.subject) ? message.subject : `Re: ${message.subject}`
    const references = [...(message.references ?? []), ...(message.messageId ?? [])]
    return this.add(
      this.base({
        from,
        to: [message.from.email],
        subject,
        quote: message.pgpArmor || message.security.encrypted ? null : buildReplyQuote(message),
        inReplyTo: message.messageId,
        references: references.length ? references : undefined,
        replyToId: message.id,
        host: 'inline',
        expanded: false,
      }),
    )
  }

  openExisting(message: MailMessage): ComposeDraft {
    const existing = this.visible.find((draft) => draft.serverId === message.id)
    if (existing) {
      existing.state = 'open'
      return existing
    }
    const html = message.htmlBody ? serializeComposerHtml(message.htmlBody).html : plainTextToHtml(message.textBody)
    return this.add(
      this.base({
        serverId: message.id,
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
  }

  update(key: string, patch: Partial<ComposeDraft>): void {
    const draft = this.find(key)
    if (!draft || draft.closed) return
    Object.assign(draft, patch)
    draft.version += 1
    draft.error = ''
    draft.saveState = 'idle'
    this.schedule(key)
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
      from: { name: this.deps.displayName(), email: draft.from },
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
      from: { name: this.deps.displayName() || draft.from, email: draft.from },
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

  private async saveNow(key: string): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.closed === 'discarded') return
    const version = draft.version
    if (version === draft.savedVersion && draft.serverId) return
    if (!draft.serverId && isDraftEmpty(draft)) return
    const client = this.deps.client()
    if (!client) {
      const id = draft.serverId ?? `draft-${draft.key}`
      this.deps.local.upsertDraft(this.localMessage(draft, id, 'drafts'))
      draft.serverId = id
      draft.savedVersion = version
      draft.saveState = 'saved'
      return
    }
    const gen = this.deps.guard.snapshot()
    draft.saveState = 'saving'
    try {
      const id = await client.saveDraft(this.outgoing(draft), this.deps.mailboxIds().drafts, draft.serverId ?? undefined)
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
        this.deps.local.upsertDraft(this.localMessage(current, id, 'drafts'))
      }
      current.savedVersion = version
      current.saveState = current.version === version ? 'saved' : 'idle'
    } catch (err) {
      if (!this.deps.guard.isCurrent(gen)) return
      const current = this.find(key)
      if (current) {
        current.saveState = 'error'
        current.error = err instanceof Error ? err.message : 'The draft could not be saved.'
      }
    }
  }

  private remove(key: string): void {
    const timer = this.timers.get(key)
    if (timer) clearTimeout(timer)
    this.timers.delete(key)
    this.chains.delete(key)
    this.drafts = this.drafts.filter((draft) => draft.key !== key)
  }

  async close(key: string): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.closed) return
    if (isDraftEmpty(draft) && !draft.serverId) {
      this.remove(key)
      return
    }
    await this.flush(key)
    const current = this.find(key)
    if (!current || current.closed) return
    if (current.saveState === 'error') {
      current.state = 'open'
      this.deps.notices.showError('The draft could not be saved, so it stays open.')
      return
    }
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
    let total = draft.attachments.reduce((sum, att) => sum + att.size, 0)
    const client = this.deps.client()
    const gen = this.deps.guard.snapshot()
    for (const file of files) {
      if (total + file.size > MAX_ATTACHMENT_TOTAL_BYTES) {
        this.deps.notices.showError('Attachments can add up to 25 MB.')
        continue
      }
      total += file.size
      const attKey = randomKey()
      draft.attachments.push({ key: attKey, name: cleanAttachmentName(file.name), type: cleanMimeType(file.type), size: file.size, status: 'uploading' })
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
      } catch (err) {
        if (!this.deps.guard.isCurrent(gen)) return
        const att = this.find(key)?.attachments.find((item) => item.key === attKey)
        if (att) {
          att.status = 'failed'
          att.error = err instanceof Error ? err.message : 'Upload failed.'
        }
      }
    }
  }

  removeAttachment(key: string, attKey: string): void {
    const draft = this.find(key)
    if (!draft) return
    this.update(key, { attachments: draft.attachments.filter((att) => att.key !== attKey) })
  }

  private reopen(draft: ComposeDraft, serverId: string | null, error = '', unsaved = false): void {
    const restored: ComposeDraft = {
      ...draft,
      key: randomKey(),
      serverId,
      closed: null,
      sending: false,
      host: 'dock',
      state: 'open',
      saveState: serverId && !unsaved ? 'saved' : 'idle',
      savedVersion: unsaved ? draft.version - 1 : draft.version,
      error,
      editorKey: draft.editorKey + 1,
    }
    this.add(restored)
  }

  async send(key: string, when?: Date): Promise<void> {
    const draft = this.find(key)
    if (!draft || draft.sending || draft.closed) return
    if (draft.attachments.some((att) => att.status === 'uploading')) {
      draft.error = 'Wait for attachments to finish uploading.'
      return
    }
    let message: OutgoingMessage
    try {
      message = validateOutgoing(this.outgoing(draft), { requireRecipient: true })
    } catch (err) {
      draft.error = err instanceof Error ? err.message : 'The message could not be sent.'
      return
    }
    draft.sending = true
    draft.closed = 'sending'
    const gen = this.deps.guard.snapshot()
    const client = this.deps.client()
    const timer = this.timers.get(key)
    if (timer) clearTimeout(timer)
    await this.track(this.chains.get(key) ?? Promise.resolve())
    if (!this.deps.guard.isCurrent(gen)) return
    const snapshot = $state.snapshot(draft) as ComposeDraft
    const undo = when ? 0 : this.deps.undoSeconds()
    this.remove(key)

    if (!client) {
      this.sendLocally(snapshot, message, when, undo, gen)
      return
    }
    if (!when && undo > 0 && !this.deps.canHold()) {
      await this.sendAfterDelay(client, snapshot, message, undo, gen)
      return
    }
    const ids = this.deps.mailboxIds()
    const sentAt = Date.now()
    try {
      const result = await this.track(client.sendDraft({
        message,
        draftsMailboxId: ids.drafts,
        sentMailboxId: ids.sent,
        replaceId: snapshot.serverId ?? undefined,
        holdForSeconds: !when && undo > 0 ? undo : undefined,
        holdUntil: when,
      }))
      if (!this.deps.guard.isCurrent(gen)) return
      const undoAction = {
        label: 'Undo',
        run: () => void this.undo(client, result, snapshot, gen),
      }
      if (when) this.deps.notices.show('Scheduled', { message: formatSendTime(when), action: undoAction })
      else if (undo > 0) this.deps.notices.show('Sending', { action: undoAction, durationMs: undo * 1000, expiresAt: sentAt + undo * 1000 - 500 })
      else this.deps.notices.show('Message sent.')
      void this.deps.afterSend()
    } catch (err) {
      if (!this.deps.guard.isCurrent(gen)) return
      const draftId = err instanceof SendFailedError ? err.draftId : snapshot.serverId
      const text = err instanceof Error ? err.message : 'The message could not be sent.'
      this.reopen(snapshot, draftId ?? null, text)
      this.deps.notices.showError(text)
    }
  }

  private async undo(
    client: JmapClient,
    result: { emailId: string; submissionId: string },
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
          draftsMailboxId: ids.drafts,
          sentMailboxId: ids.sent,
        }),
      )
      if (!this.deps.guard.isCurrent(gen)) return
      if (outcome === 'already-sent') {
        this.deps.notices.show('Already sent.')
        return
      }
      this.reopen(snapshot, result.emailId, '', outcome === 'canceled-in-sent')
      this.deps.notices.show('Sending undone.')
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
  ): Promise<void> {
    const ids = this.deps.mailboxIds()
    let draftId = snapshot.serverId
    try {
      draftId = await this.track(client.saveDraft(message, ids.drafts, snapshot.serverId ?? undefined))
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
          await this.track(client.sendDraft({ message, draftsMailboxId: ids.drafts, sentMailboxId: ids.sent, replaceId: draftId ?? undefined }))
          if (!this.deps.guard.isCurrent(gen)) return
          this.deps.notices.show('Message sent.')
          void this.deps.afterSend()
        } catch (err) {
          if (!this.deps.guard.isCurrent(gen)) return
          const reopenedId = err instanceof SendFailedError ? err.draftId : draftId
          this.reopen(snapshot, reopenedId ?? null, err instanceof Error ? err.message : 'The message could not be sent.')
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
          this.reopen(snapshot, draftId ?? null)
          this.deps.notices.show('Sending undone.')
        },
      },
    })
  }

  private sendLocally(snapshot: ComposeDraft, message: OutgoingMessage, when: Date | undefined, undo: number, gen: number): void {
    const sentId = `sent-${snapshot.key}`
    const deliver = (): void => {
      if (!this.deps.guard.isCurrent(gen)) return
      if (snapshot.serverId) this.deps.local.remove(snapshot.serverId)
      this.deps.local.addSent({ ...this.localMessage(snapshot, sentId, 'sent'), subject: message.subject || '(No subject)' })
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
      this.deps.notices.show('Message sent.')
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
    this.timers.clear()
    this.pendingSends.clear()
    this.inFlight.clear()
    this.pendingSendCount = 0
    this.chains.clear()
    this.drafts = []
  }
}
