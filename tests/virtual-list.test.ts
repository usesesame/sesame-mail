import { cleanup, render } from '@testing-library/svelte'
import { createRawSnippet } from 'svelte'
import { afterEach, describe, expect, it } from 'vitest'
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
