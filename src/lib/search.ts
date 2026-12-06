import type { MailMessage } from './types'

interface IndexedMessage {
  id: string
  haystack: string
}

export class LocalSearchIndex {
  private entries = new Map<string, IndexedMessage>()

  indexAll(messages: MailMessage[]): void {
    this.entries.clear()
    for (const msg of messages) {
      this.indexOne(msg)
    }
  }

  indexOne(msg: MailMessage): void {
    const parts = [
      msg.from.name,
      msg.from.email,
      ...msg.to.map((r) => `${r.name} ${r.email}`),
      msg.subject,
      msg.preview,
      msg.textBody,
    ]
    this.entries.set(msg.id, {
      id: msg.id,
      haystack: parts.join(' ').toLowerCase(),
    })
  }

  search(query: string): Set<string> | null {
    const tokens = query
      .trim()
      .toLowerCase()
      .split(/\s+/)
      .filter(Boolean)
    if (tokens.length === 0) return null
    const matches = new Set<string>()
    for (const entry of this.entries.values()) {
      if (tokens.every((token) => entry.haystack.includes(token))) {
        matches.add(entry.id)
      }
    }
    return matches
  }
}
