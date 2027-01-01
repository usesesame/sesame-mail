import { describe, expect, it, vi } from 'vitest'
import type { E2eeContext } from '../src/lib/e2ee'
import type { JmapClient } from '../src/lib/jmap'
import { HIDDEN_SUBJECT } from '../src/lib/mime'
import { OpenedPreviews } from '../src/lib/openedPreviews.svelte'
import { PREVIEW_START_BYTES, PREVIEW_WHOLE_BYTES } from '../src/lib/previews'
import type { MailMessage } from '../src/lib/types'

const SUBJECT = 'Quince-5521 delivery'
const TEXT = 'The side entrance code is quince-5521.'

const { decryptBytes, decryptStart } = vi.hoisted(() => ({ decryptBytes: vi.fn(), decryptStart: vi.fn() }))

vi.mock('../src/lib/pgp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/pgp')>()),
  decryptBytes,
  decryptStart,
}))

const message: MailMessage = {
  id: 'm-1',
  mailbox: 'inbox',
  unread: false,
  from: { name: 'Elena Lind', email: 'elena@example.test' },
  to: [],
  receivedAt: '2026-12-06T16:40:00Z',
  subject: HIDDEN_SUBJECT,
  preview: 'Encrypted message',
  textBody: '',
  pgpBlobId: 'blob-1',
  sizeBytes: 1000,
  security: { encrypted: true, decrypted: false, signed: false, verified: false },
}

const inner = new TextEncoder().encode(
  ['Content-Type: text/plain; charset=utf-8; hp="cipher"', `Subject: ${SUBJECT}`, '', TEXT, ''].join('\r\n'),
)

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function contextWith(name: string): E2eeContext {
  return { ownKey: { name } } as unknown as E2eeContext
}

function setUp() {
  decryptBytes.mockReset().mockResolvedValue({ data: inner })
  decryptStart.mockReset().mockResolvedValue(inner)
  const state = { context: contextWith('first') as E2eeContext | null }
  let arrive!: (armored: string) => void
  const armored = new Promise<string>((resolve) => { arrive = resolve })
  const client = { downloadPreview: vi.fn(() => armored), downloadStart: vi.fn(() => armored) }
  const opened = vi.fn()
  const previews = new OpenedPreviews({ client: () => client as unknown as JmapClient, context: () => state.context, opened })
  return { previews, state, client, opened, arrive }
}

async function openedOne(shown = message) {
  const parts = setUp()
  parts.previews.want([shown])
  parts.arrive('armored')
  await vi.waitFor(() => expect(parts.opened).toHaveBeenCalledWith(shown.id))
  return parts
}

describe('opened previews of encrypted mail', () => {
  it('shows the hidden subject and first line, and forgets both when mail is locked', async () => {
    const { previews } = await openedOne()
    expect(previews.lineOf(message)).toEqual({ subject: SUBJECT, preview: TEXT })
    expect(previews.withSubject(message).subject).toBe(SUBJECT)
    expect(previews.hidesSubject(message)).toBe(false)
    expect(previews.clear()).toEqual([message.id])
    expect(previews.lineOf(message)).toBe(message)
    expect(previews.withSubject(message)).toBe(message)
    expect(previews.hidesSubject(message)).toBe(true)
  })

  it.each([
    ['locking', null],
    ['a changed key', contextWith('second')],
  ])('opens nothing when the message arrives after %s', async (_, context) => {
    const { previews, state, arrive, opened } = setUp()
    previews.want([message])
    state.context = context
    arrive('armored')
    await settle()
    expect(decryptBytes).not.toHaveBeenCalled()
    expect(opened).not.toHaveBeenCalled()
    expect(previews.lineOf(message)).toBe(message)
  })

  it('drops a line that arrives after a lock and a quick unlock, then reads it again', async () => {
    const { previews, arrive, opened, client } = setUp()
    previews.want([message])
    previews.clear()
    arrive('armored')
    await settle()
    expect(opened).not.toHaveBeenCalled()
    previews.want([message])
    await vi.waitFor(() => expect(opened).toHaveBeenCalledWith(message.id))
    expect(client.downloadPreview).toHaveBeenCalledTimes(2)
  })

  it('downloads nothing while mail is locked', async () => {
    const { previews, state, client } = setUp()
    state.context = null
    previews.want([message])
    await settle()
    expect(client.downloadPreview).not.toHaveBeenCalled()
  })

  it('never shows the line of an older version of a draft', async () => {
    const { previews } = await openedOne()
    const saved = { ...message, pgpBlobId: 'blob-2' }
    expect(previews.lineOf(saved)).toBe(saved)
    expect(previews.withSubject(saved)).toBe(saved)
  })

  it('leaves an opened message with its own subject and preview', async () => {
    const { previews } = await openedOne()
    const open = { ...message, subject: 'Read', preview: 'Read text', security: { ...message.security, decrypted: true } }
    expect(previews.lineOf(open)).toBe(open)
  })

  it('reads only the start of a large message', async () => {
    const { client, previews } = await openedOne({ ...message, sizeBytes: PREVIEW_WHOLE_BYTES + 1 })
    expect(client.downloadStart).toHaveBeenCalledWith('blob-1', PREVIEW_START_BYTES)
    expect(client.downloadPreview).not.toHaveBeenCalled()
    expect(previews.lineOf(message).preview).toBe(TEXT)
  })

  it('keeps the line from the server when a message does not open', async () => {
    const { previews, arrive, opened } = setUp()
    decryptBytes.mockRejectedValue(new Error('Session key decryption failed.'))
    previews.want([message])
    arrive('armored')
    await settle()
    expect(opened).not.toHaveBeenCalled()
    expect(previews.lineOf(message)).toBe(message)
  })
})
