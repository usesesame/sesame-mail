import { describe, expect, it, vi } from 'vitest'
import {
  EventStreamParser,
  MAX_EVENT_BYTES,
  POLL_HIDDEN_MS,
  POLL_VISIBLE_MS,
  PushChannel,
  RETRY_MAX_MS,
  STALL_MS,
  stateChangeTouchesMail,
  type PushTimers,
} from '../src/lib/push'
import { JmapClient } from '../src/lib/jmap'

class FakeTimers implements PushTimers {
  now = 0
  next = 1
  pending = new Map<number, { at: number; handler: () => void; ms: number }>()
  randomValue = 1
  setTimeout(handler: () => void, ms: number): unknown {
    const id = this.next++
    this.pending.set(id, { at: this.now + ms, handler, ms })
    return id
  }
  clearTimeout(handle: unknown): void {
    this.pending.delete(handle as number)
  }
  random(): number {
    return this.randomValue
  }
  delays(): number[] {
    return [...this.pending.values()].map((entry) => entry.ms).sort((a, b) => a - b)
  }
  async advance(ms: number): Promise<void> {
    const target = this.now + ms
    for (;;) {
      const due = [...this.pending.entries()].filter(([, entry]) => entry.at <= target).sort((a, b) => a[1].at - b[1].at)[0]
      if (!due) break
      this.pending.delete(due[0])
      this.now = due[1].at
      due[1].handler()
      await flush()
    }
    this.now = target
  }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 20; i += 1) await Promise.resolve()
}

function stream() {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({
    start(c) {
      controller = c
    },
  })
  const encoder = new TextEncoder()
  return {
    response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
    send(text: string) {
      controller.enqueue(encoder.encode(text))
    },
    end() {
      controller.close()
    },
    error() {
      controller.error(new Error('network'))
    },
  }
}

const stateEvent = 'event: state\ndata: {"@type":"StateChange","changed":{"b":{"Email":"s2"}}}\n\n'

describe('event stream parser', () => {
  it('reads events split across chunks and line endings', () => {
    const parser = new EventStreamParser()
    expect(parser.push('event: st')).toEqual([])
    expect(parser.push('ate\r\ndata: {"a":')).toEqual([])
    expect(parser.push('1}\r\n\r\n: comment\n\nevent: ping\ndata: {}\n\n')).toEqual([
      { event: 'state', data: '{"a":1}' },
      { event: 'ping', data: '{}' },
    ])
  })

  it('drops a line with no end once it passes the buffer limit and recovers', () => {
    const parser = new EventStreamParser()
    expect(parser.push('data: ' + 'x'.repeat(MAX_EVENT_BYTES + 10))).toEqual([])
    expect(parser.push('y'.repeat(MAX_EVENT_BYTES))).toEqual([])
    expect((parser as unknown as { buffer: string }).buffer.length).toBeLessThanOrEqual(MAX_EVENT_BYTES)
    expect(parser.push('\n\n')).toEqual([])
    expect(parser.push(stateEvent)).toEqual([{ event: 'state', data: '{"@type":"StateChange","changed":{"b":{"Email":"s2"}}}' }])
  })

  it('drops an event whose data lines add up past the limit', () => {
    const parser = new EventStreamParser()
    const line = 'data: ' + 'x'.repeat(1000) + '\n'
    const out = parser.push('event: state\n' + line.repeat(Math.ceil(MAX_EVENT_BYTES / 1000) + 2) + '\n')
    expect(out).toEqual([])
    expect(parser.push(stateEvent)).toHaveLength(1)
  })
})

describe('state change filter', () => {
  it('accepts mail changes and ignores everything else', () => {
    expect(stateChangeTouchesMail('{"@type":"StateChange","changed":{"b":{"Mailbox":"x"}}}')).toBe(true)
    expect(stateChangeTouchesMail('{"@type":"StateChange","changed":{"b":{"CalendarEvent":"x"}}}')).toBe(false)
    expect(stateChangeTouchesMail('not json')).toBe(false)
    expect(stateChangeTouchesMail('null')).toBe(false)
    expect(stateChangeTouchesMail('[]')).toBe(false)
    expect(stateChangeTouchesMail('{"@type":"Other","changed":{"b":{"Email":"x"}}}')).toBe(false)
    expect(stateChangeTouchesMail('{"@type":"StateChange","changed":{"b":{"Email":7}}}')).toBe(false)
    expect(stateChangeTouchesMail('{"@type":"StateChange","changed":"x"}')).toBe(false)
    expect(stateChangeTouchesMail('{"@type":"StateChange","changed":{"other":{"Email":"x"}}}', 'b')).toBe(false)
    expect(stateChangeTouchesMail('{"@type":"StateChange","changed":{"other":{"Email":"x"},"b":{"Email":"y"}}}', 'b')).toBe(true)
    expect(stateChangeTouchesMail('{"@type":"StateChange","changed":{"__proto__":{"Email":"x"}}}', '__proto__')).toBe(true)
  })
})

describe('push channel', () => {
  it('runs a delta on connect and on each mail state event, ignoring junk', async () => {
    const timers = new FakeTimers()
    const s = stream()
    const onChange = vi.fn()
    const push = new PushChannel({ open: async () => s.response, onChange, onAuthFailure: vi.fn(), timers })
    push.start()
    await flush()
    expect(push.currentStatus).toBe('live')
    expect(onChange).toHaveBeenCalledTimes(1)
    s.send(stateEvent)
    await flush()
    expect(onChange).toHaveBeenCalledTimes(2)
    s.send('event: state\ndata: {broken\n\nevent: weird\ndata: {}\n\nevent: ping\ndata: {"interval":30}\n\n')
    await flush()
    expect(onChange).toHaveBeenCalledTimes(2)
    push.stop()
  })

  it('runs a delta only for mail changes in the signed in account', async () => {
    const timers = new FakeTimers()
    const s = stream()
    const onChange = vi.fn()
    const push = new PushChannel({ open: async () => s.response, onChange, onAuthFailure: vi.fn(), timers, accountId: () => 'b' })
    push.start()
    await flush()
    expect(onChange).toHaveBeenCalledTimes(1)
    s.send('event: state\ndata: {"@type":"StateChange","changed":{"other":{"Email":"s2"}}}\n\n')
    await flush()
    expect(onChange).toHaveBeenCalledTimes(1)
    s.send(stateEvent)
    await flush()
    expect(onChange).toHaveBeenCalledTimes(2)
    push.stop()
  })

  it('reconnects with growing delays and jitter up to the cap', async () => {
    const timers = new FakeTimers()
    const open = vi.fn(async () => {
      throw new TypeError('offline')
    })
    const push = new PushChannel({ open, onChange: vi.fn(), onAuthFailure: vi.fn(), visible: () => false, timers })
    push.start()
    await flush()
    const retries: number[] = []
    for (let i = 0; i < 9; i += 1) {
      const retry = Math.max(...timers.delays().filter((ms) => ms !== POLL_HIDDEN_MS))
      retries.push(retry)
      await timers.advance(retry)
    }
    expect(retries.slice(0, 4)).toEqual([1000, 2000, 4000, 8000])
    expect(Math.max(...retries)).toBe(RETRY_MAX_MS)
    expect(open).toHaveBeenCalledTimes(10)
    timers.randomValue = 0
    await timers.advance(RETRY_MAX_MS)
    expect(timers.delays()).toContain(RETRY_MAX_MS / 2)
    push.stop()
    expect(timers.pending.size).toBe(0)
  })

  it('reconnects after the stream ends or errors and runs a delta each time', async () => {
    const timers = new FakeTimers()
    const streams = [stream(), stream(), stream()]
    let index = 0
    const onChange = vi.fn()
    const push = new PushChannel({ open: async () => streams[index++].response, onChange, onAuthFailure: vi.fn(), timers })
    push.start()
    await flush()
    streams[0].end()
    await flush()
    expect(push.currentStatus).toBe('polling')
    await timers.advance(1000)
    expect(push.currentStatus).toBe('live')
    streams[1].error()
    await flush()
    await timers.advance(2000)
    expect(index).toBe(3)
    expect(onChange).toHaveBeenCalledTimes(3)
    push.stop()
  })

  it('treats a stream that stalls past twice the ping interval as dead', async () => {
    const timers = new FakeTimers()
    const streams = [stream(), stream()]
    let index = 0
    const signals: AbortSignal[] = []
    const push = new PushChannel({
      open: async (signal) => {
        signals.push(signal)
        return streams[index++].response
      },
      onChange: vi.fn(),
      onAuthFailure: vi.fn(),
      timers,
    })
    push.start()
    await flush()
    await timers.advance(STALL_MS - 1000)
    streams[0].send('event: ping\ndata: {}\n\n')
    await flush()
    await timers.advance(STALL_MS - 1000)
    expect(signals[0].aborted).toBe(false)
    await timers.advance(1000)
    expect(signals[0].aborted).toBe(true)
    await timers.advance(1000)
    expect(index).toBe(2)
    push.stop()
  })

  it('stops for good on 401 or 403 and reports it once', async () => {
    for (const status of [401, 403]) {
      const timers = new FakeTimers()
      const onAuthFailure = vi.fn()
      const open = vi.fn(async () => new Response('', { status }))
      const push = new PushChannel({ open, onChange: vi.fn(), onAuthFailure, timers })
      push.start()
      await flush()
      await timers.advance(10 * RETRY_MAX_MS)
      expect(onAuthFailure).toHaveBeenCalledTimes(1)
      expect(open).toHaveBeenCalledTimes(1)
      expect(push.currentStatus).toBe('stopped')
      expect(timers.pending.size).toBe(0)
    }
  })

  it('treats a non-stream answer as a failure, not a live stream', async () => {
    const timers = new FakeTimers()
    const push = new PushChannel({
      open: async () => new Response('{}', { status: 200, headers: { 'content-type': 'application/json' } }),
      onChange: vi.fn(),
      onAuthFailure: vi.fn(),
      timers,
    })
    push.start()
    await flush()
    expect(push.currentStatus).toBe('polling')
    push.stop()
  })

  it('polls every minute while visible and every five minutes while hidden when push is unavailable', async () => {
    const timers = new FakeTimers()
    let visible = true
    const onChange = vi.fn()
    const push = new PushChannel({ open: async () => null, onChange, onAuthFailure: vi.fn(), visible: () => visible, timers })
    push.start()
    await flush()
    expect(push.currentStatus).toBe('polling')
    expect(timers.delays()).toEqual([POLL_VISIBLE_MS])
    await timers.advance(POLL_VISIBLE_MS)
    expect(onChange).toHaveBeenCalledTimes(1)
    visible = false
    push.visibilityChanged()
    expect(timers.delays()).toEqual([POLL_HIDDEN_MS])
    await timers.advance(POLL_VISIBLE_MS)
    expect(onChange).toHaveBeenCalledTimes(1)
    await timers.advance(POLL_HIDDEN_MS)
    expect(onChange).toHaveBeenCalledTimes(2)
    push.stop()
    await timers.advance(POLL_HIDDEN_MS)
    expect(onChange).toHaveBeenCalledTimes(2)
  })

  it('drops a connection that finishes opening after stop', async () => {
    const timers = new FakeTimers()
    let resolve!: (response: Response) => void
    const s = stream()
    const onChange = vi.fn()
    const push = new PushChannel({ open: () => new Promise((r) => (resolve = r)), onChange, onAuthFailure: vi.fn(), timers })
    push.start()
    push.stop()
    resolve(s.response)
    await flush()
    expect(onChange).not.toHaveBeenCalled()
    expect(push.currentStatus).toBe('stopped')
  })
})

describe('event stream request', () => {
  function client(eventSourceUrl: string, calls: string[], headers: Array<Record<string, string>>) {
    return new JmapClient('https://mail.example.test', 'fictional-token', async (input, init) => {
      const url = String(input)
      calls.push(url)
      headers.push((init?.headers ?? {}) as Record<string, string>)
      if (url.endsWith('/jmap/session')) {
        return new Response(
          JSON.stringify({
            apiUrl: '/jmap/',
            eventSourceUrl,
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'b' },
            capabilities: {},
          }),
          { status: 200 },
        )
      }
      return new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    })
  }

  it('sends the token only to an event source on the mail origin', async () => {
    const calls: string[] = []
    const headers: Array<Record<string, string>> = []
    const response = await client('https://mail.example.test/jmap/eventsource/?types={types}&closeafter={closeafter}&ping={ping}', calls, headers).openEventStream(
      new AbortController().signal,
    )
    expect(response).not.toBeNull()
    expect(calls[1]).toBe('https://mail.example.test/jmap/eventsource/?types=Email,Mailbox&closeafter=no&ping=30')
    expect(headers[1].Authorization).toBe('Bearer fictional-token')
  })

  it('refuses an event source on another origin or over plain http', async () => {
    for (const url of ['https://elsewhere.example.test/jmap/eventsource/?types={types}', 'http://mail.example.test/jmap/eventsource/', '//elsewhere.example.test/es']) {
      const calls: string[] = []
      const response = await client(url, calls, []).openEventStream(new AbortController().signal)
      expect(response).toBeNull()
      expect(calls).toHaveLength(1)
    }
  })
})
