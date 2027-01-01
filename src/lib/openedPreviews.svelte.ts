import { SvelteMap } from 'svelte/reactivity'
import { revealSubject, type E2eeContext } from './e2ee'
import type { JmapClient } from './jmap'
import { HIDDEN_SUBJECT, parseMime } from './mime'
import { decryptBytes, decryptStart } from './pgp'
import { PREVIEW_START_BYTES, PREVIEW_WHOLE_BYTES, PreviewReader, previewSource, previewText, type OpenedPreview } from './previews'
import type { MailMessage } from './types'

export interface OpenedPreviewsDeps {
  client: () => JmapClient | null
  context: () => E2eeContext | null
  opened: (id: string) => void
}

export class OpenedPreviews {
  private readonly found = new SvelteMap<string, OpenedPreview>()
  private readonly reader = new PreviewReader<MailMessage>(
    (message) => this.read(message),
    (id, preview) => {
      this.found.set(id, preview)
      this.deps.opened(id)
    },
  )

  constructor(private readonly deps: OpenedPreviewsDeps) {}

  want(messages: readonly MailMessage[]): void {
    this.reader.want(messages)
  }

  clear(): string[] {
    this.reader.clear()
    const ids = [...this.found.keys()]
    this.found.clear()
    return ids
  }

  lineOf(message: MailMessage): { subject: string; preview: string } {
    const opened = this.openedOf(message)
    if (!opened) return message
    return { subject: opened.subject ?? message.subject, preview: opened.text || message.preview }
  }

  withSubject(message: MailMessage): MailMessage {
    const subject = this.openedOf(message)?.subject
    return subject ? { ...message, subject } : message
  }

  hidesSubject(message: MailMessage): boolean {
    return message.subject === HIDDEN_SUBJECT && !this.openedOf(message)?.subject
  }

  private openedOf(message: MailMessage): OpenedPreview | undefined {
    const opened = message.security.decrypted ? undefined : this.found.get(message.id)
    return opened?.source === previewSource(message) ? opened : undefined
  }

  private async read(message: MailMessage): Promise<{ text: string; subject?: string } | null> {
    const key = this.deps.context()?.ownKey
    if (!key) return null
    const client = this.deps.client()
    const whole = Boolean(message.pgpArmor) || (message.sizeBytes ?? 0) <= PREVIEW_WHOLE_BYTES
    const armored = message.pgpArmor ?? (message.pgpBlobId && client
      ? await (whole ? client.downloadPreview(message.pgpBlobId, PREVIEW_WHOLE_BYTES) : client.downloadStart(message.pgpBlobId, PREVIEW_START_BYTES))
      : null)
    if (!armored || this.deps.context()?.ownKey !== key) return null
    try {
      const body = parseMime(whole ? (await decryptBytes(armored, key)).data : await decryptStart(armored, key))
      return { text: previewText(body), subject: revealSubject({ subject: message.subject }, body.protectedSubject).subject }
    } catch {
      return null
    }
  }
}
