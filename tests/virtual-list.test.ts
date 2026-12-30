import { readFileSync } from 'node:fs'
import { cleanup, fireEvent, render, waitFor } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import MessageList from '../src/lib/components/MessageList.svelte'
import { MailStore } from '../src/lib/mailStore'
import type { MailMessage } from '../src/lib/types'
import { INITIAL_ROWS, nearEnd, visibleRange } from '../src/lib/virtualList'

afterEach(() => cleanup())

function message(i: number): MailMessage {
  return {
    id: `m${i}`,
    mailbox: 'inbox',
    mailboxIds: ['in'],
    unread: i % 3 === 0,
    from: { name: `Sender ${i}`, email: `sender${i}@example.test` },
    to: [],
    receivedAt: new Date(Date.UTC(2026, 0, 1) + i * 60_000).toISOString(),
    subject: `Subject ${i}`,
    preview: `Preview ${i}`,
    textBody: '',
    security: { encrypted: false, decrypted: true, signed: false, verified: false },
  }
}

describe('message list window', () => {
  it('uses the same gap between rows as the styles', () => {
    const gap = (text: string, pattern: RegExp) => Number(pattern.exec(text)?.[1])
    const styles = gap(readFileSync('src/app.css', 'utf8'), /\n\.message-window \{[^}]*gap: (\d+)px/)
    expect(gap(readFileSync('src/lib/components/MessageList.svelte', 'utf8'), /const GAP = (\d+)/)).toBe(styles)
  })

  it('asks for older mail again when a page arrives with nothing the filter shows', async () => {
    const onNearEnd = vi.fn()
    const row = createRawSnippet((item: () => { id: string }) => ({ render: () => `<button>${item().id}</button>` }))
    const { rerender } = render(MessageList, { props: { items: [], loaded: 100, hasMore: true, onNearEnd, row } })
    expect(onNearEnd).toHaveBeenCalledTimes(1)
    await rerender({ loaded: 200 })
    expect(onNearEnd).toHaveBeenCalledTimes(2)
    await rerender({ loaded: 200, hasMore: false })
    expect(onNearEnd).toHaveBeenCalledTimes(2)
  })

  it('keeps a bounded window around the scroll position', () => {
    expect(visibleRange({ scrollTop: 0, viewport: 0, pitch: 0, count: 50_000 })).toEqual({ start: 0, end: INITIAL_ROWS, before: 0, after: 0 })
    const middle = visibleRange({ scrollTop: 60 * 25_000, viewport: 600, pitch: 60, count: 50_000 })
    expect(middle.start).toBe(25_000 - 8)
    expect(middle.end).toBe(25_010 + 8)
    expect(middle.before + (middle.end - middle.start) * 60 + middle.after).toBe(50_000 * 60)
    const end = visibleRange({ scrollTop: 60 * 60_000, viewport: 600, pitch: 60, count: 50_000 })
    expect(end.end).toBe(50_000)
    expect(nearEnd(end, 50_000)).toBe(true)
    expect(nearEnd(middle, 50_000)).toBe(false)
  })

  it('keeps the measured scroll range while replacing rows and releases it in a smaller folder', async () => {
    const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(366)
    const bounds = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 88.25))
    try {
      const items = Array.from({ length: 184 }, (_, i) => message(i))
      const row = createRawSnippet((item: () => { id: string }) => ({ render: () => `<button>${item().id}</button>` }))
      const { container, rerender } = render(MessageList, { props: { items, row } })
      const list = container.querySelector<HTMLElement>('.message-list')!
      const window = container.querySelector<HTMLElement>('.message-window')!
      const extent = 184 * 91.25 - 3
      expect(window.style.minHeight).toBe(`${extent}px`)
      list.scrollTop = extent + 64 - list.clientHeight
      await fireEvent.scroll(list)
      expect(window.lastElementChild?.textContent).toBe('m183')
      expect(window.style.minHeight).toBe(`${extent}px`)
      await rerender({ items: [items[0]], row, resetKey: 'short' })
      expect(list.scrollTop).toBe(0)
      expect(window.style.minHeight).toBe('88.25px')
    } finally {
      bounds.mockRestore()
      height.mockRestore()
    }
  })

  it('keeps the scrolled conversation mounted while hidden and remeasures on resize', async () => {
    let measure = () => {}
    vi.stubGlobal('ResizeObserver', class {
      constructor(callback: () => void) {
        measure = callback
      }
      observe() {}
      disconnect() {}
    })
    try {
      const items = Array.from({ length: 180 }, (_, i) => message(i))
      const row = createRawSnippet((item: () => { id: string }) => ({ render: () => `<button>${item().id}</button>` }))
      const height = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(600)
      const rowHeight = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 71))
      const { container } = render(MessageList, { props: { items, row } })
      const viewport = container.querySelector('.message-list') as HTMLElement
      viewport.scrollTop = 74 * 150
      await fireEvent.scroll(viewport)
      await waitFor(() => expect(container.textContent).toContain('m150'))
      height.mockReturnValue(0)
      measure()
      await fireEvent.scroll(viewport)
      expect(container.textContent).toContain('m150')
      height.mockReturnValue(480)
      rowHeight.mockReturnValue(new DOMRect(0, 0, 320, 88))
      measure()
      viewport.scrollTop = 91 * 150
      await fireEvent.scroll(viewport)
      expect(container.textContent).toContain('m150')
    } finally {
      vi.restoreAllMocks()
      vi.unstubAllGlobals()
    }
  })

  it('renders a folder of 50,000 messages with a bounded number of rows within the time budget', () => {
    const store = new MailStore()
    store.setMailboxes([{ id: 'in', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 50_000, unreadEmails: 0 }])
    const started = performance.now()
    store.upsert(Array.from({ length: 50_000 }, (_, i) => message(i)))
    const items = store.list().filter((item) => store.inFolder(item, 'in'))
    const row = createRawSnippet((item: () => { id: string }) => ({ render: () => `<button class="message-row" data-message-id="${item().id}">${item().id}</button>` }))
    const { container } = render(MessageList, { props: { items, row } })
    const elapsed = performance.now() - started
    expect(items).toHaveLength(50_000)
    expect(container.querySelectorAll('[data-row]').length).toBeLessThanOrEqual(INITIAL_ROWS)
    expect(container.querySelector('[data-message-id="m49999"]')).toBeTruthy()
    expect(elapsed).toBeLessThan(3000)
  })
})
