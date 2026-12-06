export interface NoticeAction {
  label: string
  run: () => void
}

export interface MailNotice {
  id: number
  title: string
  message: string
  action?: NoticeAction
  durationMs: number
  expiresAt?: number
}

interface NoticeOptions {
  message?: string
  action?: NoticeAction
  durationMs?: number
  expiresAt?: number
}

const MAX_QUEUED = 3

export const NOTICE_MS = 4_800
export const NOTICE_WITH_ACTION_MS = 9_000
const NOTICE_MIN_READ_MS = 1_000

export class NoticeCenter {
  notice = $state<MailNotice | null>(null)
  error = $state('')
  private timer: ReturnType<typeof setTimeout> | undefined
  private startedAt = 0
  private remainingMs = 0
  private nextId = 1
  private queue: MailNotice[] = []

  show(title: string, options: NoticeOptions = {}): number {
    const durationMs = options.durationMs ?? (options.action ? NOTICE_WITH_ACTION_MS : NOTICE_MS)
    const id = this.nextId++
    const next: MailNotice = { id, title, message: options.message ?? '', action: options.action, durationMs, expiresAt: options.expiresAt }
    if (this.notice?.action && !next.action) {
      this.enqueue([...this.queue, next])
      return id
    }
    if (this.notice?.action && next.action) this.enqueue([this.notice, ...this.queue])
    this.present(next)
    return id
  }

  private enqueue(items: MailNotice[]): void {
    const kept = [...items]
    while (kept.length > MAX_QUEUED) {
      const plain = kept.findIndex((item) => !item.action)
      kept.splice(plain >= 0 ? plain : kept.length - 1, 1)
    }
    this.queue = kept
  }

  private present(next: MailNotice): void {
    let durationMs = next.durationMs
    if (next.expiresAt !== undefined) durationMs = Math.max(0, Math.min(durationMs, next.expiresAt - Date.now()))
    this.notice = { ...next, durationMs }
    this.clearTimer()
    this.remainingMs = durationMs
    this.startTimer(durationMs)
  }

  private showNext(): void {
    this.notice = null
    while (this.queue.length) {
      const [next, ...rest] = this.queue
      this.queue = rest
      if (next.expiresAt !== undefined && next.expiresAt - Date.now() < NOTICE_MIN_READ_MS) continue
      this.present(next)
      return
    }
  }

  showError(message: string): void {
    this.error = message
  }

  clearError(): void {
    this.error = ''
  }

  dismiss(id?: number): void {
    if (id !== undefined && this.notice?.id !== id) return
    this.clearTimer()
    this.showNext()
  }

  runAction(): void {
    const action = this.notice?.action
    this.clearTimer()
    this.notice = null
    action?.run()
    if (!this.notice) this.showNext()
  }

  hold(): void {
    if (!this.timer || this.notice?.expiresAt !== undefined) return
    this.clearTimer()
    this.remainingMs = Math.max(NOTICE_MIN_READ_MS, this.remainingMs - (Date.now() - this.startedAt))
  }

  resume(): void {
    if (this.timer || !this.notice || this.notice.expiresAt !== undefined) return
    this.startTimer(this.remainingMs)
  }

  reset(): void {
    this.clearTimer()
    this.notice = null
    this.queue = []
    this.error = ''
  }

  private startTimer(durationMs: number): void {
    this.startedAt = Date.now()
    this.remainingMs = durationMs
    const id = this.notice?.id
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.notice?.id === id) this.showNext()
    }, durationMs)
  }

  private clearTimer(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
  }
}
