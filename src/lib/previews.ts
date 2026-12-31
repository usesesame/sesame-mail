import type { MailMessage } from './types'

export const PREVIEW_WHOLE_BYTES = 256 * 1024
export const PREVIEW_START_BYTES = 32 * 1024
export const SEARCH_AHEAD = 500
export const PREVIEWS_AT_ONCE = 3
export const PREVIEW_LENGTH = 120

export interface OpenedPreview {
  source: string
  text: string
  subject?: string
}

type Previewed = Pick<MailMessage, 'id' | 'pgpArmor' | 'pgpBlobId' | 'sizeBytes' | 'security'>

export function previewSource(message: Pick<MailMessage, 'pgpArmor' | 'pgpBlobId'>): string {
  return message.pgpBlobId ?? message.pgpArmor ?? ''
}

const SEPARATE = 'address, article, aside, blockquote, br, caption, center, dd, div, dl, dt, fieldset, figcaption, figure, footer, form, h1, h2, h3, h4, h5, h6, header, hr, li, main, nav, ol, p, pre, section, table, td, th, tr, ul'

export function previewText(body: { text: string; html: string }): string {
  let text = body.text
  if (!text.trim() && body.html) {
    const page = new DOMParser().parseFromString(body.html, 'text/html')
    for (const hidden of page.querySelectorAll('style, script, title, template, noscript')) hidden.remove()
    for (const block of page.querySelectorAll(SEPARATE)) {
      block.before(' ')
      block.append(' ')
    }
    text = page.documentElement.textContent ?? ''
  }
  return text.replace(/\s+/g, ' ').trim().slice(0, PREVIEW_LENGTH)
}

export class PreviewReader<T extends Previewed> {
  private waiting: T[] = []
  private tried = new Set<string>()
  private active = 0
  private generation = 0
  private readonly read: (message: T) => Promise<{ text: string; subject?: string } | null>
  private readonly found: (id: string, preview: OpenedPreview) => void

  constructor(
    read: (message: T) => Promise<{ text: string; subject?: string } | null>,
    found: (id: string, preview: OpenedPreview) => void,
  ) {
    this.read = read
    this.found = found
  }

  want(messages: readonly T[]): void {
    this.waiting = messages.filter((message) => this.wanted(message))
    this.fill()
  }

  clear(): void {
    this.generation += 1
    this.waiting = []
    this.tried.clear()
  }

  private key(message: T): string {
    return `${message.id}\n${previewSource(message)}`
  }

  private wanted(message: T): boolean {
    return previewSource(message) !== ''
      && !message.security.decrypted
      && !this.tried.has(this.key(message))
  }

  private fill(): void {
    while (this.active < PREVIEWS_AT_ONCE) {
      const message = this.waiting.shift()
      if (!message) return
      this.tried.add(this.key(message))
      this.active += 1
      void this.open(message, this.generation)
    }
  }

  private async open(message: T, generation: number): Promise<void> {
    const opened = await this.read(message).catch(() => {
      if (generation === this.generation) this.tried.delete(this.key(message))
      return null
    })
    this.active -= 1
    if (opened && generation === this.generation) this.found(message.id, { source: previewSource(message), ...opened })
    this.fill()
  }
}
