import { HIDDEN_SUBJECT, shownSubject } from './mime'
import type { MailMessage } from './types'

export type NotifyPermission = 'granted' | 'denied' | 'default' | 'unsupported'

export interface NotifyDeps {
  permission(): NotifyPermission
  request(): Promise<NotifyPermission>
  show(title: string, options: { body: string; tag: string }): void
  lead(name: string, onLead: () => void): () => void
  attention(): boolean
  now(): number
}

export const MAX_NOTICES_PER_BATCH = 3
const MAX_REMEMBERED = 5000
const LOCK_NAME = 'sesame-mail-notifier'
const LINE_UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/gu

function clean(text: string, max: number): string {
  return text.replace(LINE_UNSAFE, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

export class MailNotifier {
  private leading = false
  private generation = 0
  private release: (() => void) | null = null
  private since = Number.POSITIVE_INFINITY
  private remembered = new Set<string>()

  constructor(private readonly deps: NotifyDeps) {}

  get permission(): NotifyPermission {
    return this.deps.permission()
  }

  start(account: string, known: readonly MailMessage[]): void {
    if (this.release) return
    let newest = Number.NEGATIVE_INFINITY
    for (const message of known) {
      const time = Date.parse(message.receivedAt)
      if (Number.isFinite(time) && time > newest) newest = time
      this.remember(message.id)
    }
    this.since = Number.isFinite(newest) ? newest : this.deps.now()
    const generation = ++this.generation
    this.release = this.deps.lead(`${LOCK_NAME}:${account.trim().toLowerCase()}`, () => {
      if (generation === this.generation) this.leading = true
    })
  }

  stop(): void {
    this.generation += 1
    this.release?.()
    this.release = null
    this.leading = false
    this.since = Number.POSITIVE_INFINITY
    this.remembered.clear()
  }

  async enable(): Promise<NotifyPermission> {
    const current = this.deps.permission()
    if (current !== 'default') return current
    return this.deps.request()
  }

  consider(messages: readonly MailMessage[], inboxId: string, enabled: boolean): number {
    const fresh = messages.filter((message) => {
      if (this.remembered.has(message.id)) return false
      const time = Date.parse(message.receivedAt)
      return Number.isFinite(time) && time >= this.since
    })
    for (const message of fresh) this.remember(message.id)
    if (!enabled || !this.leading || !inboxId || this.deps.permission() !== 'granted' || this.deps.attention()) return 0
    const wanted = fresh.filter((message) => message.unread && !message.draft && (message.mailboxIds ?? []).includes(inboxId))
    const shown = wanted.slice(0, MAX_NOTICES_PER_BATCH)
    for (const message of shown) {
      const sender = clean(message.from.name || message.from.email, 80) || 'New message'
      this.deps.show(sender, { body: message.subject === HIDDEN_SUBJECT ? shownSubject(message.subject) : clean(message.subject, 160) || '(No subject)', tag: `sesame-mail-${message.id}` })
    }
    const rest = wanted.length - shown.length
    if (rest > 0) this.deps.show('Sesame Mail', { body: `${rest} more new ${rest === 1 ? 'message' : 'messages'}`, tag: 'sesame-mail-more' })
    return shown.length + (rest > 0 ? 1 : 0)
  }

  private remember(id: string): void {
    this.remembered.add(id)
    if (this.remembered.size > MAX_REMEMBERED) {
      const oldest = this.remembered.values().next().value
      if (oldest !== undefined) this.remembered.delete(oldest)
    }
  }
}

export function browserNotifyDeps(): NotifyDeps {
  const api = (): typeof Notification | null => (typeof Notification === 'undefined' ? null : Notification)
  return {
    permission: () => (api()?.permission as NotifyPermission | undefined) ?? 'unsupported',
    request: async () => {
      const current = api()
      return current ? ((await current.requestPermission()) as NotifyPermission) : 'unsupported'
    },
    show: (title, options) => {
      const current = api()
      if (!current) return
      const notice = new current(title, { body: options.body, tag: options.tag, silent: false })
      notice.onclick = () => {
        window.focus()
        notice.close()
      }
    },
    lead: (name, onLead) => {
      const locks = typeof navigator === 'undefined' ? undefined : navigator.locks
      if (!locks) {
        onLead()
        return () => undefined
      }
      let release: () => void = () => undefined
      let released = false
      const held = new Promise<void>((resolve) => {
        release = resolve
      })
      const abort = new AbortController()
      void locks
        .request(name, { signal: abort.signal }, () => {
          if (released) return undefined
          onLead()
          return held
        })
        .catch(() => undefined)
      return () => {
        released = true
        abort.abort()
        release()
      }
    },
    attention: () => typeof document !== 'undefined' && document.visibilityState === 'visible' && document.hasFocus(),
    now: () => Date.now(),
  }
}
