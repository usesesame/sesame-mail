import { render } from '@testing-library/svelte'
import { describe, expect, it, vi } from 'vitest'
import MessageContent from '../src/lib/components/MessageContent.svelte'
import type { E2eeContext } from '../src/lib/e2ee'
import type { JmapClient } from '../src/lib/jmap'
import { MailStore } from '../src/lib/mailStore'
import { NoticeCenter } from '../src/lib/notices.svelte'
import { MessageOpener } from '../src/lib/openMessage.svelte'
import { parsePreferences } from '../src/lib/preferences'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { MailMessage } from '../src/lib/types'
import { messageRoot } from './support/ui'

const TEXT = 'The side entrance code is 4471.'

vi.mock('../src/lib/e2ee', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/e2ee')>()),
  readEncryptedMessage: async (_context: E2eeContext, armored: string) => {
    if (armored === 'damaged') throw new Error('Modification detected.')
    return {
      opened: { signed: false, verified: false },
      body: { text: TEXT, html: '', attachments: [{ name: 'plan.txt', type: 'text/plain', bytes: new Uint8Array([1, 2]) }] },
      sentCopy: false,
    }
  },
}))

const message: MailMessage = {
  id: 'm-1',
  mailbox: 'inbox',
  unread: false,
  from: { name: 'Elena Lind', email: 'elena@example.test' },
  to: [],
  receivedAt: '2026-12-06T16:40:00Z',
  subject: 'Door codes',
  preview: '',
  textBody: '',
  pgpBlobId: 'blob-1',
  security: { encrypted: true, decrypted: false, signed: false, verified: false },
}

function setUp() {
  let arrive!: (armored: string) => void
  const armored = new Promise<string>((resolve) => { arrive = resolve })
  const state = { context: { gen: 1 } as E2eeContext | null, selected: message.id }
  const downloadEncrypted = vi.fn(() => armored)
  const store = new MailStore({ localCounts: true })
  store.upsert([message])
  const guard = new SessionGuard()
  const opener = new MessageOpener({
    client: () => ({ downloadEncrypted }) as unknown as JmapClient,
    context: () => state.context,
    ownAddresses: () => new Set(),
    isSelected: (id) => state.selected === id,
    store,
    notices: new NoticeCenter(),
    guard,
  })
  return { opener, store, guard, state, arrive, downloadEncrypted }
}

describe('opening an encrypted message', () => {
  it('shows the text and keeps its files until they are cleared', async () => {
    const { opener, store, arrive } = setUp()
    const opened = opener.open(message)
    expect(opener.opening).toBe(message.id)
    arrive('armored')
    await opened
    expect(store.get(message.id)?.textBody).toBe(TEXT)
    expect(opener.files.size).toBe(1)
    expect(opener.opening).toBe('')
  })

  it.each([
    ['sign out', ({ guard }: ReturnType<typeof setUp>) => guard.invalidate()],
    ['locking', ({ state }: ReturnType<typeof setUp>) => { state.context = null }],
    ['a changed key', ({ state }: ReturnType<typeof setUp>) => { state.context = { gen: 2 } as E2eeContext }],
  ])('keeps nothing when the message arrives after %s', async (_, change) => {
    const parts = setUp()
    const opened = parts.opener.open(message)
    change(parts)
    parts.arrive('armored')
    await opened
    expect(parts.store.get(message.id)?.textBody).toBe('')
    expect(parts.opener.files.size).toBe(0)
  })

  it('explains a damaged message only while it is still selected', async () => {
    const shown = setUp()
    shown.arrive('damaged')
    await shown.opener.open(message)
    expect(shown.opener.problem).toBe("This message was changed or damaged, so it wasn't opened.")
    const left = setUp()
    const opened = left.opener.open(message)
    left.state.selected = 'm-2'
    left.arrive('damaged')
    await opened
    expect(left.opener.problem).toBe('')
  })

  it('tries a message once until another one is chosen', () => {
    const { opener, state, downloadEncrypted } = setUp()
    const context = state.context as E2eeContext
    opener.openOnce(message, context)
    opener.openOnce(message, context)
    expect(downloadEncrypted).toHaveBeenCalledTimes(1)
    opener.forgetAttempt()
    opener.openOnce(message, context)
    expect(downloadEncrypted).toHaveBeenCalledTimes(2)
  })
})

describe('the open message', () => {
  it('stays in place when it is starred', async () => {
    const shown: MailMessage = { ...message, htmlBody: '<p>Door codes</p>', security: { ...message.security, decrypted: true } }
    const view = render(MessageContent, {
      message: shown,
      opener: setUp().opener,
      locked: false,
      shown: true,
      dark: false,
      preferences: parsePreferences(null),
      imagesShown: false,
      returnsAt: '',
      mailHostname: 'mail.example.test',
      notices: new NoticeCenter(),
      onshowimages: () => undefined,
      onlink: () => undefined,
    })
    const text = messageRoot()?.querySelector('p')
    expect(text?.textContent).toBe('Door codes')
    await view.rerender({ message: { ...shown, keywords: ['$flagged'] } })
    expect(messageRoot()?.querySelector('p')).toBe(text)
  })
})
