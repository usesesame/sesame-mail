// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { mergeMetadata, MailStore } from '../src/lib/mailStore'
import type { MailMessage } from '../src/lib/types'

function message(overrides: Partial<MailMessage> = {}): MailMessage {
  return {
    id: 'e1',
    mailbox: 'inbox',
    mailboxIds: ['in'],
    unread: true,
    from: { name: 'Kai', email: 'kai@example.test' },
    to: [],
    receivedAt: '2026-12-01T10:00:00Z',
    subject: 'Plans',
    preview: 'Encrypted message',
    textBody: '',
    pgpBlobId: 'pgp-1',
    blobId: 'blob-1',
    security: { encrypted: false, decrypted: false, signed: false, verified: false },
    ...overrides,
  }
}

const decrypted = message({
  bodyLoaded: true,
  textBody: 'secret 7701',
  preview: 'secret 7701',
  security: { encrypted: true, decrypted: true, signed: true, verified: true },
})

describe('mail store', () => {
  it('keeps a decrypted body across a metadata update of the same source', () => {
    const merged = mergeMetadata(decrypted, message({ unread: false }))
    expect(merged.textBody).toBe('secret 7701')
    expect(merged.unread).toBe(false)
  })

  it('keeps the subject read from inside the encrypted part across a metadata update', () => {
    const revealed = { ...decrypted, subject: 'Inner plan', outerSubject: '[...]' }
    const merged = mergeMetadata(revealed, message({ subject: '[...]', unread: false }))
    expect(merged.subject).toBe('Inner plan')
    expect(merged.outerSubject).toBe('[...]')
    expect(mergeMetadata(revealed, message({ subject: '[...]', blobId: 'blob-2' })).subject).toBe('[...]')
  })

  it('drops the decrypted body when the encrypted source or the sender changed', () => {
    expect(mergeMetadata(decrypted, message({ blobId: 'blob-2' })).textBody).toBe('')
    expect(mergeMetadata(decrypted, message({ from: { name: 'Kai', email: 'other@example.test' } })).textBody).toBe('')
    expect(mergeMetadata(decrypted, message({ blobId: undefined, pgpBlobId: 'pgp-2' })).security.decrypted).toBe(false)
  })

  it('places mail by server folder and keeps custom folders apart from Archive', () => {
    const store = new MailStore()
    store.setMailboxes([
      { id: 'in', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
      { id: 'ju', name: 'Junk Mail', role: 'junk', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
      { id: 'pr', name: 'Projects', role: null, parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
    ])
    store.upsert([message({ id: 'a', mailboxIds: ['ju'] }), message({ id: 'b', mailboxIds: ['pr'] })])
    expect(store.get('a')!.mailbox).toBe('junk')
    expect(store.get('b')!.mailbox).toBe('folder')
    expect(store.ids.archive).toBe('')
    store.placeLocal(['b'], () => ['in'])
    expect(store.get('b')!.mailbox).toBe('inbox')
    expect(store.inFolder(store.get('b')!, 'pr')).toBe(false)
  })

  it('treats a folder named Spam with no role as Junk and other role-less folders as custom', () => {
    const store = new MailStore()
    store.setMailboxes([
      { id: 'in', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
      { id: 'sp', name: 'Spam', role: null, parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
      { id: 'rc', name: 'Receipts', role: null, parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
    ])
    store.upsert([message({ id: 'a', mailboxIds: ['sp'] }), message({ id: 'b', mailboxIds: ['rc'] })])
    expect(store.ids.junk).toBe('sp')
    expect(store.get('a')!.mailbox).toBe('junk')
    expect(store.get('b')!.mailbox).toBe('folder')
  })

  function countedStore(): MailStore {
    const store = new MailStore()
    store.setMailboxes([
      { id: 'in', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 2, unreadEmails: 1 },
      { id: 'tr', name: 'Deleted Items', role: 'trash', parentId: null, sortOrder: 0, totalEmails: 1, unreadEmails: 0 },
    ])
    store.upsert([message({ id: 'a', mailboxIds: ['in'], unread: true }), message({ id: 'b', mailboxIds: ['in'], unread: false }), message({ id: 'c', mailboxIds: ['tr'], unread: false })])
    return store
  }

  it('keeps folder counts right after a local move until the server counts arrive', () => {
    const store = countedStore()
    store.placeLocal(['a'], () => ['tr'])
    expect([store.totalCount('in'), store.unreadCount('in')]).toEqual([1, 0])
    expect([store.totalCount('tr'), store.unreadCount('tr')]).toEqual([2, 1])
    store.placeLocal(['a'], () => ['tr'])
    expect([store.totalCount('tr'), store.unreadCount('tr')]).toEqual([2, 1])
  })

  it('keeps folder counts right after a local delete and a saved read mark', () => {
    const store = countedStore()
    const before = store.countMark()
    store.removeLocal(['c'])
    expect(store.totalCount('tr')).toBe(0)
    store.setPending(['a'], '$seen', true)
    store.settlePending(['a'], '$seen', true)
    expect(store.unreadCount('in')).toBe(0)
    store.setPending(['a'], '$seen', false)
    store.settlePending(['a'], '$seen', false)
    expect(store.unreadCount('in')).toBe(0)
    const stale = [
      { id: 'in', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 2, unreadEmails: 1 },
      { id: 'tr', name: 'Deleted Items', role: 'trash', parentId: null, sortOrder: 0, totalEmails: 1, unreadEmails: 0 },
    ]
    store.setMailboxes(stale, before)
    expect([store.totalCount('tr'), store.unreadCount('in')]).toEqual([0, 0])
    store.setMailboxes(stale)
    expect([store.totalCount('tr'), store.unreadCount('in')]).toEqual([0, 0])
    store.setMailboxes(
      [
        { id: 'in', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 2, unreadEmails: 0 },
        { id: 'tr', name: 'Deleted Items', role: 'trash', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
      ],
      store.countMark(),
    )
    expect([store.totalCount('tr'), store.unreadCount('in')]).toEqual([0, 0])
    store.setMailboxes(stale)
    expect([store.totalCount('tr'), store.unreadCount('in')]).toEqual([1, 1])
  })

  it('keeps the Drafts count steady while a draft is saved again and again', () => {
    const store = new MailStore()
    store.setMailboxes([{ id: 'dr', name: 'Drafts', role: 'drafts', parentId: null, sortOrder: 0, totalEmails: 3, unreadEmails: 0 }])
    store.replace(message({ id: 'd1', mailbox: 'drafts', mailboxIds: ['dr'], unread: false }))
    expect(store.totalCount('dr')).toBe(4)
    for (const [old, next] of [['d1', 'd2'], ['d2', 'd3'], ['d3', 'd4']]) {
      store.removeLocal([old])
      store.replace(message({ id: next, mailbox: 'drafts', mailboxIds: ['dr'], unread: false }))
      expect(store.totalCount('dr')).toBe(4)
    }
    store.replace(message({ id: 'd4', mailbox: 'drafts', mailboxIds: ['dr'], unread: false, subject: 'Edited' }))
    expect(store.totalCount('dr')).toBe(4)
    store.setMailboxes([{ id: 'dr', name: 'Drafts', role: 'drafts', parentId: null, sortOrder: 0, totalEmails: 4, unreadEmails: 0 }], store.countMark())
    expect(store.totalCount('dr')).toBe(4)
  })

  it('counts mail added on this device in its folder and its unread state', () => {
    const store = countedStore()
    store.replace(message({ id: 's1', mailboxIds: ['in'], unread: true }))
    expect([store.totalCount('in'), store.unreadCount('in')]).toEqual([3, 2])
    store.replace(message({ id: 's1', mailboxIds: ['in'], unread: false }))
    expect([store.totalCount('in'), store.unreadCount('in')]).toEqual([3, 1])
    store.replace(message({ id: 's1', mailboxIds: ['tr'], unread: false }))
    expect([store.totalCount('in'), store.totalCount('tr')]).toEqual([2, 2])
  })

  it('counts a read mark that is saving from the state before it, even after a newer copy arrives', () => {
    const store = countedStore()
    store.setPending(['a'], '$seen', true)
    store.upsert([message({ id: 'a', mailboxIds: ['in'], unread: false })])
    expect(store.unreadCount('in')).toBe(0)
  })

  it('drops corrections that unchanged server counts already hold', () => {
    const store = countedStore()
    store.placeLocal(['a'], () => ['tr'])
    const mark = store.countMark()
    store.removeLocal(['b'])
    store.acceptCounts(mark)
    expect([store.totalCount('in'), store.totalCount('tr')]).toEqual([1, 1])
  })

  it('applies a saved read mark when only a body or a decrypt landed while it was saving', () => {
    const store = countedStore()
    store.setPending(['a'], '$seen', true)
    store.addBodies([message({ id: 'a', mailboxIds: ['in'], unread: true, bodyLoaded: true, textBody: 'Body' })])
    expect(store.unreadCount('in')).toBe(0)
    store.patch('a', (item) => ({ ...item, preview: 'Opened' }))
    store.settlePending(['a'], '$seen', true)
    expect(store.get('a')!.unread).toBe(false)
    expect(store.get('a')!.textBody).toBe('Body')
    expect(store.unreadCount('in')).toBe(0)
  })
})
