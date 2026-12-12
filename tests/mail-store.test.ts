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
    store.moveLocal('b', 'in')
    expect(store.get('b')!.mailbox).toBe('inbox')
    expect(store.inFolder(store.get('b')!, 'pr')).toBe(false)
  })
})
