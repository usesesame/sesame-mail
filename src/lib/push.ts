import { PUSH_PING_SECONDS } from './jmap'

export type PushStatus = 'connecting' | 'live' | 'polling' | 'stopped'

export interface PushTimers {
  setTimeout(handler: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
  random(): number
}

export interface PushOptions {
  open(signal: AbortSignal): Promise<Response | null>
  onChange(): void
  onAuthFailure(): void
  onStatus?(status: PushStatus): void
  accountId?(): string | null
  visible?(): boolean
  timers?: PushTimers
}

export const MAX_EVENT_BYTES = 64 * 1024
export const STALL_MS = (PUSH_PING_SECONDS * 2 + 15) * 1000
export const POLL_VISIBLE_MS = 60_000
export const POLL_HIDDEN_MS = 300_000
export const RETRY_BASE_MS = 1000
export const RETRY_MAX_MS = 60_000
const HEALTHY_MS = 30_000
const WATCHED_TYPES = new Set(['Email', 'Mailbox', 'EmailDelivery', 'Thread'])

const defaultTimers: PushTimers = {
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
  random: () => Math.random(),
}

export class EventStreamParser {
  private buffer = ''
  private eventName = ''
  private data: string[] = []
  private dataBytes = 0
  private overflow = false

  push(chunk: string): Array<{ event: string; data: string }> {
    const out: Array<{ event: string; data: string }> = []
    this.buffer += chunk
    for (;;) {
      const match = /\r\n|\r|\n/.exec(this.buffer)
      if (!match) break
      if (match[0] === '\r' && match.index === this.buffer.length - 1) break
      const line = this.buffer.slice(0, match.index)
      this.buffer = this.buffer.slice(match.index + match[0].length)
      this.line(line, out)
    }
    if (this.buffer.length > MAX_EVENT_BYTES) {
      this.buffer = ''
      this.overflow = true
      this.data = []
      this.dataBytes = 0
    }
    return out
  }

  private line(line: string, out: Array<{ event: string; data: string }>): void {
    if (line === '') {
      if (!this.overflow && this.data.length) out.push({ event: this.eventName || 'message', data: this.data.join('\n') })
      this.eventName = ''
      this.data = []
      this.dataBytes = 0
      this.overflow = false
      return
    }
    if (this.overflow || line.startsWith(':')) return
    const colon = line.indexOf(':')
    const field = colon === -1 ? line : line.slice(0, colon)
    let value = colon === -1 ? '' : line.slice(colon + 1)
    if (value.startsWith(' ')) value = value.slice(1)
    if (field === 'event') this.eventName = value.slice(0, 64)
    else if (field === 'data') {
      this.dataBytes += value.length + 1
      if (this.dataBytes > MAX_EVENT_BYTES) {
        this.overflow = true
        this.data = []
        this.dataBytes = 0
        return
      }
      this.data.push(value)
    }
  }
}

export function stateChangeTouchesMail(data: string, accountId?: string | null): boolean {
  if (data.length > MAX_EVENT_BYTES) return false
  let parsed: unknown
  try {
    parsed = JSON.parse(data)
  } catch {
    return false
  }
  if (!parsed || typeof parsed !== 'object') return false
  const record = parsed as { '@type'?: unknown; changed?: unknown }
  if (record['@type'] !== 'StateChange' || !record.changed || typeof record.changed !== 'object') return false
  const changed = record.changed as Record<string, unknown>
  const accounts = accountId ? (Object.hasOwn(changed, accountId) ? [changed[accountId]] : []) : Object.values(changed)
  for (const types of accounts) {
    if (!types || typeof types !== 'object') continue
    for (const [type, state] of Object.entries(types as Record<string, unknown>)) {
      if (WATCHED_TYPES.has(type) && typeof state === 'string') return true
    }
  }
  return false
}

export class PushChannel {
  private readonly options: PushOptions
  private readonly timers: PushTimers
  private controller: AbortController | null = null
  private reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  private retryTimer: unknown = null
  private pollTimer: unknown = null
  private stallTimer: unknown = null
  private failures = 0
  private stopped = false
  private unavailable = false
  private status: PushStatus = 'connecting'
  private generation = 0

  constructor(options: PushOptions) {
    this.options = options
    this.timers = options.timers ?? defaultTimers
  }

  get currentStatus(): PushStatus {
    return this.status
  }

  start(): void {
    if (this.stopped) return
    void this.connect()
  }

  stop(): void {
    if (this.stopped) return
    this.stopped = true
    this.generation += 1
    this.drop()
    this.clear('retryTimer')
    this.clear('pollTimer')
    this.clear('stallTimer')
    this.setStatus('stopped')
  }

  visibilityChanged(): void {
    if (this.stopped || this.status !== 'polling') return
    this.clear('pollTimer')
    this.schedulePoll()
  }

  private clear(name: 'retryTimer' | 'pollTimer' | 'stallTimer'): void {
    const handle = this[name]
    if (handle !== null) this.timers.clearTimeout(handle)
    this[name] = null
  }

  private drop(): void {
    this.controller?.abort()
    this.controller = null
    const reader = this.reader
    this.reader = null
    if (reader) void reader.cancel().catch(() => undefined)
  }

  private setStatus(status: PushStatus): void {
    if (this.status === status) return
    this.status = status
    this.options.onStatus?.(status)
  }

  private async connect(): Promise<void> {
    const gen = ++this.generation
    const controller = new AbortController()
    this.controller = controller
    let response: Response | null
    try {
      response = await this.options.open(controller.signal)
    } catch {
      if (gen === this.generation) this.fail()
      return
    }
    if (gen !== this.generation) {
      controller.abort()
      return
    }
    if (!response) {
      this.unavailable = true
      this.pollOnly()
      return
    }
    if (response.status === 401 || response.status === 403) {
      controller.abort()
      this.stop()
      this.options.onAuthFailure()
      return
    }
    const type = response.headers.get('content-type') ?? ''
    if (!response.ok || !response.body || !type.toLowerCase().startsWith('text/event-stream')) {
      controller.abort()
      this.fail()
      return
    }
    this.clear('pollTimer')
    this.setStatus('live')
    this.options.onChange()
    const openedAt = Date.now()
    const reader = response.body.getReader()
    this.reader = reader
    this.armStall(gen)
    const parser = new EventStreamParser()
    const decoder = new TextDecoder()
    try {
      for (;;) {
        const { value, done } = await reader.read()
        if (gen !== this.generation) return
        if (done) break
        this.armStall(gen)
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          if (event.event === 'state' && stateChangeTouchesMail(event.data, this.options.accountId?.())) this.options.onChange()
        }
        if (Date.now() - openedAt >= HEALTHY_MS) this.failures = 0
      }
    } catch {
      if (gen !== this.generation) return
    }
    if (gen !== this.generation) return
    this.clear('stallTimer')
    this.drop()
    if (Date.now() - openedAt >= HEALTHY_MS) this.failures = 0
    this.fail()
  }

  private armStall(gen: number): void {
    this.clear('stallTimer')
    this.stallTimer = this.timers.setTimeout(() => {
      this.stallTimer = null
      if (gen !== this.generation) return
      this.generation += 1
      this.drop()
      this.fail()
    }, STALL_MS)
  }

  private fail(): void {
    if (this.stopped) return
    this.clear('stallTimer')
    this.failures += 1
    this.setStatus('polling')
    if (this.pollTimer === null) this.schedulePoll()
    const ceiling = Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(this.failures - 1, 16))
    const delay = Math.round(ceiling / 2 + (ceiling / 2) * this.timers.random())
    this.clear('retryTimer')
    this.retryTimer = this.timers.setTimeout(() => {
      this.retryTimer = null
      if (!this.stopped) void this.connect()
    }, delay)
  }

  private pollOnly(): void {
    this.setStatus('polling')
    this.schedulePoll()
  }

  private schedulePoll(): void {
    if (this.stopped) return
    const visible = this.options.visible ? this.options.visible() : true
    this.pollTimer = this.timers.setTimeout(() => {
      this.pollTimer = null
      if (this.stopped || this.status === 'live') return
      this.options.onChange()
      this.schedulePoll()
    }, visible ? POLL_VISIBLE_MS : POLL_HIDDEN_MS)
  }

  get pushUnavailable(): boolean {
    return this.unavailable
  }
}
