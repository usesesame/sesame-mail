import { readEncryptedMessage, revealSubject, sameEncryptedSource, type E2eeContext } from './e2ee'
import { FileVault } from './fileVault'
import type { JmapClient } from './jmap'
import type { MailStore } from './mailStore'
import { MAX_INLINE_IMAGE_BYTES } from './messageDocument'
import type { NoticeCenter } from './notices.svelte'
import { formatFingerprint } from './pgp'
import { previewText } from './previews'
import { saveFile } from './saveFile'
import type { SessionGuard } from './sessionGuard'
import type { MailMessage } from './types'

export interface MessageOpenerDeps {
  client: () => JmapClient | null
  context: () => E2eeContext | null
  ownAddresses: () => Set<string>
  isSelected: (id: string) => boolean
  store: MailStore
  notices: NoticeCenter
  guard: SessionGuard
}

function openingProblem(err: unknown): string {
  const reason = err instanceof Error ? err.message : ''
  if (/no decryption key packets|session key decryption failed/i.test(reason)) return "This message was locked with a different key, so it can't open."
  if (/modification detected/i.test(reason)) return "This message was changed or damaged, so it wasn't opened."
  return "This message couldn't be opened."
}

export class MessageOpener {
  opening = $state('')
  problem = $state('')
  readonly files = new FileVault()
  private attempt = ''

  constructor(private readonly deps: MessageOpenerDeps) {}

  async download(message: MailMessage): Promise<{ context: E2eeContext; armored: string } | null> {
    const { notices } = this.deps
    const context = this.deps.context()
    if (!context) {
      notices.showError('Unlock your mail first.')
      return null
    }
    const client = this.deps.client()
    const armored = message.pgpArmor ?? (message.pgpBlobId && client ? await client.downloadEncrypted(message.pgpBlobId) : null)
    if (this.deps.context()?.gen !== context.gen) return null
    if (!armored) {
      notices.showError('The encrypted message could not be downloaded.')
      return null
    }
    return { context, armored }
  }

  async open(message: MailMessage): Promise<void> {
    if (!message.pgpArmor && !message.pgpBlobId) return
    const { guard, store } = this.deps
    const gen = guard.snapshot()
    const keyGen = this.deps.context()?.gen
    const targetId = message.id
    this.opening = targetId
    this.problem = ''
    try {
      const found = await this.download(message)
      if (!found) return
      const { context, armored } = found
      const read = await readEncryptedMessage(context, armored, message.from.email, this.deps.ownAddresses(), () => this.deps.context()?.gen === context.gen)
      if (!read || !guard.isCurrent(gen) || this.deps.context()?.gen !== keyGen) return
      const current = store.get(targetId)
      if (!current || !sameEncryptedSource(current, message)) return
      const { opened, body, sentCopy } = read
      this.files.dropPrefix(`${targetId}:`)
      const files = body.attachments.map((att, index) => {
        const id = `${targetId}:${index}`
        this.files.set(id, att.bytes)
        return { id, name: att.name, type: att.type, size: att.bytes.byteLength, ...(att.contentId ? { contentId: att.contentId } : {}) }
      })
      store.patch(targetId, (item) =>
        sameEncryptedSource(item, message)
          ? {
              ...revealSubject(item, body.protectedSubject),
              bodyLoaded: true,
              textBody: body.text,
              htmlBody: body.html || undefined,
              preview: previewText(body),
              decryptedAttachments: files.length ? files : undefined,
              security: {
                encrypted: true,
                decrypted: true,
                signed: opened.signed,
                verified: opened.verified,
                keyFingerprint: opened.fingerprint ? formatFingerprint(opened.fingerprint) : undefined,
                keyChanged: opened.sender?.status === 'changed',
                sentCopy,
              },
            }
          : item,
      )
    } catch (err) {
      if (!guard.isCurrent(gen) || !this.deps.isSelected(targetId)) return
      this.problem = openingProblem(err)
    } finally {
      if (this.opening === targetId) this.opening = ''
    }
  }

  openOnce(message: MailMessage, context: E2eeContext): void {
    const attempt = `${context.gen}:${message.id}`
    if (attempt === this.attempt) return
    this.attempt = attempt
    void this.open(message)
  }

  forgetAttempt(): void {
    this.attempt = ''
  }

  async picture(message: MailMessage, contentId: string): Promise<Uint8Array | null> {
    const opened = message.decryptedAttachments?.find((file) => file.contentId === contentId)
    if (opened) return this.files.get(opened.id) ?? null
    const stored = message.attachments?.find((file) => file.contentId === contentId)
    const client = this.deps.client()
    if (!stored?.blobId || !client) return null
    return client.downloadBlob(stored.blobId, MAX_INLINE_IMAGE_BYTES, stored.name, stored.type)
  }

  save(id: string, name: string, type: string): void {
    const data = this.files.get(id)
    if (data) saveFile(data as BlobPart, name, type || 'application/octet-stream')
  }

  reset(): void {
    this.opening = ''
    this.attempt = ''
  }
}
