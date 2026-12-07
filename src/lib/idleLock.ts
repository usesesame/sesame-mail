export const IDLE_LOCK_MS = 15 * 60 * 1000
export const IDLE_CHECK_MS = 30_000

export class IdleLock {
  private last: number
  private readonly idleMs: number
  private readonly isActive: () => boolean
  private readonly onLock: () => void
  private readonly now: () => number

  constructor(input: { isActive: () => boolean; onLock: () => void; idleMs?: number; now?: () => number }) {
    this.idleMs = input.idleMs ?? IDLE_LOCK_MS
    this.isActive = input.isActive
    this.onLock = input.onLock
    this.now = input.now ?? (() => Date.now())
    this.last = this.now()
  }

  touch(): void {
    this.last = this.now()
  }

  check(): void {
    if (this.isActive() && this.now() - this.last >= this.idleMs) {
      this.last = this.now()
      this.onLock()
    }
  }

  start(target: EventTarget, checkMs = IDLE_CHECK_MS): () => void {
    const touch = (): void => this.touch()
    const events = ['pointerdown', 'keydown', 'wheel', 'touchstart']
    for (const name of events) target.addEventListener(name, touch, { passive: true })
    const timer = setInterval(() => this.check(), checkMs)
    return () => {
      for (const name of events) target.removeEventListener(name, touch)
      clearInterval(timer)
    }
  }
}
