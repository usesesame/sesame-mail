// @vitest-environment node
import { JSDOM } from 'jsdom'
import * as openpgp from 'openpgp'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  BIG_COPY_WARNING,
  COPY_FAILED_MESSAGE,
  COPY_LEFT_MESSAGE,
  COPY_UNFINISHED_MESSAGE,
  DRAFT_KEY_UNCHECKED_MESSAGE,
  DraftManager,
  READABLE_COPY_WARNING,
  STILL_IN_SENT_MESSAGE,
  type ComposeDraft,
  type DraftDeps,
} from '../src/lib/drafts.svelte'
import {
  RecipientKeyring,
  buildEncryptedSend,
  evaluateSecurity,
  openEncryptedMessage,
  openSealedDraftMessage,
  readEncryptedMessage,
  sealStoredMessage,
  type E2eeContext,
  type SealKeyResult,
} from '../src/lib/e2ee'
import { exportMessageToEml } from '../src/lib/export'
import { COPY_NOT_SAVED_MESSAGE, GROUP_MAYBE_SENT_MESSAGE, type ScheduledSend } from '../src/lib/jmap'
import { KeyPinStore, type PinMark } from '../src/lib/keyPins'
import { KeySession } from '../src/lib/keySession'
import { NoticeCenter } from '../src/lib/notices.svelte'
import { checkOwnKey, encryptBytes } from '../src/lib/pgp'
import { MailSearchIndex, parseQuery } from '../src/lib/search'
import { COPY_PENDING_KEYWORD, COPY_RETRY_MAX_MS, COPY_RETRY_MS, COPY_WAITING_KEYWORD, SENT_COPY_KEYWORD, SentCopies, keyKeyword, UNFINISHED_COPY_AGE_MS } from '../src/lib/sentCopies'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { MailMessage } from '../src/lib/types'
import type { WkdResult } from '../src/lib/wkd'
import { SendingModel, type StoredEmail } from './support/sendingModel'

const OWN = 'mira@mail.example.test'
const ALIAS = 'mira.alias@mail.example.test'
const ANA = 'ana@elsewhere.example.test'
const BEN = 'ben@elsewhere.example.test'
const HIDDEN = 'hidden@elsewhere.example.test'
const TEXT = 'Meet at the harbour 5521'
const FILE = 'harbour map 5522'
const BOXES = { inbox: 'in', sent: 'se', drafts: 'dr', archive: 'ar', trash: 'tr' }

type Pair = { privateKey: openpgp.PrivateKey; publicKey: openpgp.PublicKey }
type State = { context: E2eeContext | null; seal: () => Promise<SealKeyResult> }

let own: Pair
let stranger: Pair
let model: SendingModel

async function makeKey(email: string): Promise<Pair> {
  return openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ name: 'Test', email }], format: 'object' })
}

beforeAll(async () => {
  const { window } = new JSDOM('')
  Object.assign(globalThis, { DOMParser: window.DOMParser, Node: window.Node })
  ;[own, stranger] = await Promise.all([makeKey(OWN), makeKey('stranger@example.test')])
})

beforeEach(() => {
  model = new SendingModel()
})

afterEach(() => {
  vi.useRealTimers()
})

async function openContext(key = own, directory = new Map<string, WkdResult>()): Promise<E2eeContext> {
  const marks: Record<string, PinMark> = {}
  const pins = new KeyPinStore({
    api: { getKeyPins: async () => ({ version: 0, sealed: null }), putKeyPins: async (version, sealed) => ({ version: version + 1, sealed }) },
    account: OWN,
    ownKey: key.privateKey,
    ownPublic: key.publicKey,
    marks: { read: (account) => marks[account] ?? { seq: 0, digest: '' }, write: (account, mark) => void (marks[account] = mark) },
  })
  await pins.load()
  const keyring = new RecipientKeyring({ lookup: async (address) => directory.get(address) ?? { status: 'none' }, pins: () => pins })
  return { gen: 1, account: OWN, ownKey: key.privateKey, ownPublic: key.publicKey, ownUsable: await checkOwnKey(key.privateKey), pins, keyring }
}

async function unlocked(): Promise<State> {
  const context = await openContext()
  return { context, seal: async () => ({ state: 'ready', key: { publicKey: own.publicKey, signingKey: own.privateKey } }) }
}

function locked(): State {
  return { context: null, seal: async () => ({ state: 'ready', key: { publicKey: own.publicKey } }) }
}

function keySessionWith(published: () => Promise<string | null>, lookup: () => Promise<WkdResult>): KeySession {
  return new KeySession({
    pinApi: () => null,
    marks: { read: () => ({ seq: 0, digest: '' }), write: () => undefined },
    carries: { read: () => null, write: () => undefined, clear: () => undefined },
    published,
    lookup,
    ownAddresses: () => new Set([OWN]),
    drafts: { lockPrepare: async () => undefined, afterLock: () => undefined, afterUnlock: () => undefined },
    clearDecrypted: () => undefined,
    changed: () => undefined,
    preview: false,
  })
}

function managerWith(state: State, patch: Partial<DraftDeps> = {}) {
  const notices = new NoticeCenter()
  const { client } = model
  const deps: DraftDeps = {
    client: () => client,
    mailboxIds: () => BOXES,
    displayName: () => 'Mira',
    signature: () => '',
    defaultFrom: () => OWN,
    undoSeconds: () => 0,
    canHold: () => true,
    composeExpanded: () => false,
    notices,
    guard: new SessionGuard(),
    local: { upsertDraft: vi.fn(), remove: vi.fn(), addSent: vi.fn() },
    afterSend: vi.fn(async () => undefined),
    e2ee: {
      context: () => state.context,
      isCurrent: (gen) => state.context?.gen === gen,
      canSubmit: (gen) => state.context?.gen === gen,
      sealKey: () => state.seal(),
    },
    ...patch,
  }
  return { manager: new DraftManager(deps), notices }
}

async function write(manager: DraftManager, patch: Partial<ComposeDraft> = {}, file = true): Promise<string> {
  const draft = manager.openNew()
  if (file) await manager.attach(draft.key, [new File([FILE], 'map.txt', { type: 'text/plain' })])
  manager.update(draft.key, { to: [ANA], cc: [BEN], bcc: [HIDDEN], subject: 'Harbour', html: `<p>${TEXT}</p>`, ...patch })
  await manager.refreshSecurity(draft.key)
  return draft.key
}

function armorOf(raw: string): string {
  return raw.slice(raw.indexOf('-----BEGIN PGP MESSAGE-----'), raw.indexOf('-----END PGP MESSAGE-----') + 25)
}

async function openCopy(email: StoredEmail) {
  const read = await readEncryptedMessage(await openContext(), armorOf(model.raw(email)), OWN, new Set([OWN, ALIAS]), () => true)
  if (!read) throw new Error('unread')
  return read
}

function asMessage(email: StoredEmail, patch: Partial<MailMessage> = {}): MailMessage {
  return {
    id: email.id,
    mailbox: 'sent',
    unread: false,
    from: { name: 'Mira', email: OWN },
    to: email.to.map(({ email: address }) => ({ name: address, email: address })),
    receivedAt: email.receivedAt,
    subject: email.subject,
    preview: '',
    textBody: '',
    messageId: email.messageId,
    references: email.references,
    pgpArmor: armorOf(model.raw(email)),
    security: { encrypted: true, decrypted: false, signed: false, verified: false },
    ...patch,
  }
}

function readable(): StoredEmail[] {
  return [...model.emails.values()].filter((email) => !/multipart\/encrypted/.test(model.raw(email)))
}

async function expectOneCopy(mailbox: string): Promise<StoredEmail> {
  expect(readable()).toEqual([])
  expect(model.emails.size).toBe(1)
  const [email] = model.stored(mailbox)
  const { body } = await openCopy(email)
  expect(body.text).toContain(TEXT)
  return email
}

function ownKey(): string {
  return keyKeyword(own.publicKey.getFingerprint())
}

function tracked(id: string): Record<string, boolean> {
  return { [COPY_WAITING_KEYWORD]: true, [`$sesame_held_${id}`]: true }
}

const MAILBOXES = { drafts: 'dr', sent: 'se', trash: 'tr' }

function sweep(seal: SealKeyResult = { state: 'ready', key: { publicKey: own.publicKey } }, wait = UNFINISHED_COPY_AGE_MS + 1000, isOpen?: (id: string) => boolean): Promise<number> {
  return model.client.finishSentCopies({
    mailboxes: MAILBOXES,
    sealer: async () => (seal.state === 'ready' ? { fingerprint: seal.key.publicKey.getFingerprint(), seal: (message) => sealStoredMessage(seal.key, message) } : null),
    isOpen,
    now: new Date(Date.now() + wait),
  })
}

function cancel(item: ScheduledSend) {
  return model.client.cancelGroup({ ...item, draftsMailboxId: 'dr', sentMailboxId: 'se', trashMailboxId: 'tr' })
}

describe('Sending with a key', () => {
  it('keeps one encrypted copy in Sent and sends recipients the same readable message', async () => {
    const { manager, notices } = managerWith(await unlocked())
    await manager.send(await write(manager))
    const copy = await expectOneCopy('se')
    expect(notices.error).toBe('')
    expect(copy.keywords).toEqual({ $seen: true, [SENT_COPY_KEYWORD]: true, [ownKey()]: true })
    const { body, opened, sentCopy } = await openCopy(copy)
    expect(sentCopy).toBe(true)
    expect(opened.verified).toBe(true)
    expect(body.html).toContain(TEXT)
    expect(body.attachments.map((file) => [file.name, new TextDecoder().decode(file.bytes)])).toEqual([['map.txt', FILE]])

    expect(model.submissions.size).toBe(1)
    const [sent] = model.delivered()
    expect(sent).toContain(TEXT)
    expect(sent).toContain(Buffer.from(FILE).toString('base64'))
    expect(sent).not.toContain('multipart/encrypted')
  })

  it('keeps the Message-ID, date, thread, recipients and Bcc on the copy and shows none of it to recipients', async () => {
    const parent = model.store(`From: <${ANA}>\r\nTo: <${OWN}>\r\nSubject: Harbour\r\nMessage-ID: <parent@elsewhere.example.test>\r\n\r\nWhere?`, 'in', {})
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager, { subject: 'Re: Harbour', inReplyTo: parent.messageId, references: parent.messageId }))
    const [copy] = model.stored('se')
    const [sent] = model.delivered()
    expect(sent).toContain(`Message-ID: <${copy.messageId[0]}>`)
    expect(sent).toContain(`Date: ${new Date(copy.sentAt).toUTCString()}`)
    expect(copy.threadId).toBe(parent.threadId)
    expect(copy.references).toEqual(parent.messageId)
    expect(copy.subject).toBe('Re: Harbour')
    expect([copy.to, copy.cc, copy.bcc]).toEqual([[{ email: ANA }], [{ email: BEN }], [{ email: HIDDEN }]])
    expect(sent).not.toContain(HIDDEN)
    expect(sent.toLowerCase()).not.toContain('sesame')
    expect([...model.submissions.values()][0].envelope.rcptTo.map(({ email }) => email)).toEqual([ANA, BEN, HIDDEN])
  })

  it('replies, forwards and exports from the copy without calling it an encrypted conversation', async () => {
    const state = await unlocked()
    const { manager } = managerWith(state)
    await manager.send(await write(manager))
    const [copy] = model.stored('se')
    const { body } = await openCopy(copy)
    const message = asMessage(copy, { textBody: body.text, htmlBody: body.html, security: { encrypted: true, decrypted: true, signed: true, verified: true, sentCopy: true } })
    const reply = manager.openReply(message, OWN)
    expect(reply.quote?.text).toContain(TEXT)
    expect(reply.references).toEqual(copy.messageId)
    expect(reply.quotesEncrypted).toBe(false)
    const forward = manager.openForward(message, OWN, body.attachments)
    expect(forward.quotesEncrypted).toBe(false)
    expect(forward.attachments.map((file) => [file.name, file.fromEncrypted])).toEqual([['map.txt', false]])
    const received = manager.openForward({ ...message, id: 'other', security: { ...message.security, sentCopy: false } }, OWN, body.attachments)
    expect([received.quotesEncrypted, received.attachments[0].fromEncrypted]).toEqual([true, true])
    expect(exportMessageToEml(message, new Map([[message.id, armorOf(model.raw(copy))]]))).toContain('BEGIN PGP MESSAGE')
  })

  it('is found by its text once it is open, and by subject and recipient before that', async () => {
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    const [copy] = model.stored('se')
    const index = new MailSearchIndex()
    const find = (query: string) => index.search(parseQuery(query), () => true)
    index.update(asMessage(copy))
    expect([find('harbour').ids.size, find(ANA).ids.size]).toEqual([1, 1])
    expect(find('5521')).toMatchObject({ ids: new Set(), unreadableBodies: 1 })
    const { body } = await openCopy(copy)
    index.update(asMessage(copy, { textBody: body.text, security: { encrypted: true, decrypted: true, signed: true, verified: true } }))
    expect(find('5521')).toMatchObject({ ids: new Set([copy.id]), unreadableBodies: 0 })
  })

  it('names the recipients the message did not reach and still keeps the copy', async () => {
    model.refusedRecipients = [BEN]
    const { manager, notices } = managerWith(await unlocked())
    await manager.send(await write(manager))
    expect(notices.error).toContain(BEN)
    await expectOneCopy('se')
  })
})

describe('Failures around the copy', () => {
  it('sends nothing when the copy cannot be uploaded', async () => {
    const { manager, notices } = managerWith(await unlocked())
    const key = await write(manager, {}, false)
    model.failUploads = true
    await manager.send(key)
    expect(model.submissions.size).toBe(0)
    expect(notices.error).toBe(COPY_NOT_SAVED_MESSAGE)
    expect(manager.visible).toHaveLength(1)
    expect(manager.visible[0].html).toContain(TEXT)
    model.failUploads = false
    await manager.send(manager.visible[0].key)
    expect(model.submissions.size).toBe(1)
    await expectOneCopy('se')
  })

  it('sends nothing when the copy cannot be encrypted', async () => {
    const state = await unlocked()
    state.seal = async () => ({ state: 'ready', key: { publicKey: {} as openpgp.PublicKey } })
    const { manager } = managerWith(state)
    const key = await write(manager)
    await manager.send(key)
    expect(model.submissions.size).toBe(0)
    expect(manager.find(key)).toMatchObject({ error: COPY_FAILED_MESSAGE, closed: null, sending: false })
  })

  it('keeps an encrypted draft when the server refuses the message', async () => {
    model.fault = (name) => (name === 'EmailSubmission/set' ? 'refuse' : undefined)
    const { manager, notices } = managerWith(locked())
    await manager.send(await write(manager))
    expect(model.submissions.size).toBe(0)
    expect(notices.error).not.toBe('')
    const copy = await expectOneCopy('dr')
    expect(copy.keywords.$draft).toBe(true)
    expect(manager.visible[0].html).toContain(TEXT)
  })

  it('keeps an encrypted draft when every recipient is refused', async () => {
    model.refusedRecipients = [ANA, BEN, HIDDEN]
    const { manager, notices } = managerWith(locked())
    await manager.send(await write(manager))
    expect(notices.error).toContain(ANA)
    await expectOneCopy('dr')
  })

  it('keeps the readable message, says so, and finishes later when the copy cannot be saved after sending', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager, notices } = managerWith(await unlocked())
    await manager.send(await write(manager))
    expect(model.submissions.size).toBe(1)
    expect(notices.error).toBe(COPY_UNFINISHED_MESSAGE)
    const [kept] = model.stored('se')
    expect(model.raw(kept)).toContain(TEXT)
    expect(kept.keywords[COPY_PENDING_KEYWORD]).toBe(true)
    expect(manager.visible).toHaveLength(0)
    Object.assign(kept.keywords, { $flagged: true, $hasnoattachment: true })

    expect(await sweep()).toBe(0)
    expect(model.stored('se')).toEqual([kept])
    model.fault = null
    expect(await sweep({ state: 'unavailable' }, UNFINISHED_COPY_AGE_MS + 5 * COPY_RETRY_MS)).toBe(0)
    expect(model.stored('se')).toEqual([kept])
    expect(await sweep(undefined, UNFINISHED_COPY_AGE_MS + 10 * COPY_RETRY_MS)).toBe(1)
    const copy = await expectOneCopy('se')
    expect([copy.messageId, copy.threadId, copy.receivedAt, copy.to, copy.cc, copy.bcc]).toEqual([kept.messageId, kept.threadId, kept.receivedAt, kept.to, kept.cc, kept.bcc])
    expect(copy.keywords).toEqual({ $seen: true, $flagged: true, [SENT_COPY_KEYWORD]: true, [ownKey()]: true, ...tracked(kept.id) })
    for (const minutes of [11, 13]) expect(await sweep(undefined, UNFINISHED_COPY_AGE_MS + minutes * COPY_RETRY_MS)).toBe(0)
    expect((await expectOneCopy('se')).keywords).toEqual({ $seen: true, $flagged: true, [SENT_COPY_KEYWORD]: true, [ownKey()]: true })
    const { body, sentCopy } = await openCopy(copy)
    expect(sentCopy).toBe(true)
    expect(body.attachments.map((file) => new TextDecoder().decode(file.bytes))).toEqual([FILE])
    expect(model.submissions.size).toBe(1)
  })

  it('leaves a message alone while it is still being sent', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    model.fault = null
    expect(await sweep(undefined, 0)).toBe(0)
    expect(readable()).toHaveLength(1)
  })

  it('makes no second copy when the answer to saving it is lost', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'lose-answer' : undefined)
    const { manager, notices } = managerWith(await unlocked())
    await manager.send(await write(manager))
    expect(notices.error).toBe('')
    await expectOneCopy('se')
  })

  it('makes no second copy when the tab closed after the copy was saved', async () => {
    let imported = false
    model.fault = (name) => {
      if (imported) return 'lose-request'
      if (name === 'Email/import') imported = true
      return undefined
    }
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    expect(model.stored('se')).toHaveLength(2)
    model.fault = null
    const before = model.downloads
    expect(await sweep()).toBe(1)
    expect(model.downloads).toBe(before)
    await expectOneCopy('se')
    expect(model.names().filter((name) => name === 'Email/import')).toHaveLength(1)
  })

  it('gets the key before it downloads anything', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    model.fault = null
    const before = model.downloads
    expect(await sweep({ state: 'unavailable' })).toBe(0)
    expect(model.downloads).toBe(before)
  })

  it('waits longer after every failure instead of trying at each refresh', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    const tries = async (wait: number): Promise<number> => {
      const before = model.downloads
      await sweep(undefined, UNFINISHED_COPY_AGE_MS + wait)
      return model.downloads - before
    }
    expect([await tries(500), await tries(1000), await tries(COPY_RETRY_MS + 1000)]).toEqual([1, 0, 1])
    expect([await tries(2 * COPY_RETRY_MS + 1000), await tries(3 * COPY_RETRY_MS + 2000)]).toEqual([0, 1])
  })

  it('stops for every message while the mailbox is full', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'full' : undefined)
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    await manager.send(await write(manager))
    const before = model.downloads
    await sweep()
    expect(model.downloads - before).toBe(1)
    model.fault = null
    expect(await sweep(undefined, UNFINISHED_COPY_AGE_MS + COPY_RETRY_MAX_MS - 1000)).toBe(0)
    expect(model.stored('se')).toHaveLength(2)
    expect(await sweep(undefined, UNFINISHED_COPY_AGE_MS + COPY_RETRY_MAX_MS + 5000)).toBe(2)
    expect(readable()).toEqual([])
  })

  it('never replaces a message that is open in the composer or saved as a draft', async () => {
    model.fault = (name) => (name === 'EmailSubmission/set' || name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(locked())
    await manager.send(await write(manager))
    const id = manager.visible[0].serverId as string
    expect(model.stored('dr').map((email) => email.id)).toEqual([id])
    model.fault = null
    expect(await sweep(undefined, undefined, (open) => open === id)).toBe(0)
    expect(model.emails.get(id)?.keywords[COPY_PENDING_KEYWORD]).toBe(true)
    await sweep()
    expect([...model.emails.keys()]).toEqual([id])
    expect(model.emails.get(id)?.keywords).toEqual({ $draft: true, $seen: true, [COPY_PENDING_KEYWORD]: true })
  })

  it('leaves a message in Sent alone while it is open in the composer', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    const [{ id }] = model.stored('se')
    model.fault = null
    expect(await sweep(undefined, undefined, (open) => open === id)).toBe(0)
    expect(readable().map((email) => email.id)).toEqual([id])
    expect(await sweep()).toBe(1)
    await expectOneCopy('se')
  })

  it('still counts a message as sent when its id cannot be tracked', async () => {
    const copies = new SentCopies({ accountId: async () => 'a', call: async () => [], isSafeId: () => true, read: async () => null, upload: async () => 'b' })
    expect(await copies.place({ original: 'a.b', blobId: 'b', fingerprint: 'aa', placed: { mailboxIds: {}, keywords: {} }, held: true, mailboxes: MAILBOXES })).toEqual({ id: null, finished: false })
  })

  it('never deletes the readable message before a copy is confirmed', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    await sweep()
    expect(model.calls.filter(([name, args]) => name === 'Email/set' && args.destroy)).toEqual([])
  })

  it('keeps the readable message when a later visit cannot encrypt it', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(await unlocked())
    await manager.send(await write(manager))
    const before = model.stored('se').map((email) => email.id)
    model.fault = null
    const sealer = async () => ({ fingerprint: own.publicKey.getFingerprint(), seal: async () => null })
    expect(await model.client.finishSentCopies({ mailboxes: MAILBOXES, sealer, now: new Date(Date.now() + UNFINISHED_COPY_AGE_MS + 1000) })).toBe(0)
    expect(model.stored('se').map((email) => email.id)).toEqual(before)
    await sweep(undefined, UNFINISHED_COPY_AGE_MS + COPY_RETRY_MS + 5000)
    await expectOneCopy('se')
  })

  it('says recipients may have it and sends nothing again when the answer to sending is lost', async () => {
    model.fault = (name) => (name === 'EmailSubmission/set' ? 'lose-answer' : undefined)
    const { manager, notices } = managerWith(await unlocked())
    await manager.send(await write(manager))
    expect(notices.error).toBe(GROUP_MAYBE_SENT_MESSAGE)
    expect(manager.visible[0].html).toContain(TEXT)
    model.fault = null
    expect(await sweep()).toBe(1)
    expect(model.submissions.size).toBe(1)
    expect(model.stored('se')).toHaveLength(1)
    expect(readable()).toEqual([])
  })
})

describe('Undo, scheduling and reopening', () => {
  it.each([
    ['the key is unlocked', unlocked],
    ['the key is locked', async () => locked()],
  ])('undoes a send and gives everything back when %s', async (_label, start) => {
    const { manager, notices } = managerWith(await start(), { undoSeconds: () => 10 })
    await manager.send(await write(manager))
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    const [reopened] = manager.visible
    await manager.flush(reopened.key)
    expect(reopened).toMatchObject({ to: [ANA], cc: [BEN], bcc: [HIDDEN], subject: 'Harbour' })
    expect(reopened.html).toContain(TEXT)
    expect(reopened.attachments).toMatchObject([{ name: 'map.txt', status: 'ready' }])
    expect(model.delivered()).toEqual([])
    await expectOneCopy('dr')
    await manager.send(reopened.key)
    expect(model.delivered()).toHaveLength(1)
  })

  it.each([
    ['the copy was never saved', 'Email/import'],
    ['the readable message could not be deleted', 'Email/set'],
  ])('leaves one draft after Undo when %s', async (_label, method) => {
    const { manager, notices } = managerWith(locked(), { undoSeconds: () => 10 })
    const key = await write(manager)
    model.fault = (name, args) => (name === method && (name === 'Email/import' || args.destroy) ? 'refuse' : undefined)
    await manager.send(key)
    expect(notices.error).toBe(COPY_UNFINISHED_MESSAGE)
    model.fault = null
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    expect(notices.error).toBe('')
    await manager.flush(manager.visible[0].key)
    expect(model.stored('se')).toEqual([])
    expect(model.stored('dr')).toHaveLength(1)
    expect(manager.visible[0].serverId).toBe(model.stored('dr')[0].id)
    expect(model.stored('dr')[0].keywords[COPY_PENDING_KEYWORD]).toBeUndefined()
  })

  it('lists a scheduled message, cancels it and opens the full draft again', async () => {
    const state = locked()
    const { manager } = managerWith(state)
    await manager.send(await write(manager), new Date(Date.now() + 3 * 3600_000))
    await expectOneCopy('se')
    const [item, ...rest] = await model.client.scheduledSends()
    expect(rest).toEqual([])
    expect(item).toMatchObject({ subject: 'Harbour', to: [ANA], emailId: model.stored('se')[0].id })
    expect((await cancel(item)).status).toBe('canceled')
    expect(model.delivered()).toEqual([])
    const saved = await expectOneCopy('dr')
    const context = await openContext()
    const opened = await openSealedDraftMessage(context, armorOf(model.raw(saved)), () => true, new Set([OWN]))
    if (opened?.kind !== 'draft') throw new Error('not a draft')
    const draft = managerWith({ ...state, context }).manager.openSealed(asMessage(saved), opened.draft)
    expect(draft).toMatchObject({ from: OWN, to: [ANA], cc: [BEN], bcc: [HIDDEN], subject: 'Harbour' })
    expect(draft.html).toContain(TEXT)
    expect(draft.attachments).toMatchObject([{ name: 'map.txt', status: 'ready' }])
  })

  it('cancels a scheduled message to one draft when its copy was not finished', async () => {
    model.fault = (name, args) => (name === 'Email/set' && args.destroy ? 'refuse' : undefined)
    const { manager } = managerWith(locked())
    await manager.send(await write(manager), new Date(Date.now() + 3 * 3600_000))
    model.fault = null
    expect(model.stored('se')).toHaveLength(2)
    const [item] = await model.client.scheduledSends()
    expect((await cancel(item)).status).toBe('canceled')
    expect(model.stored('se')).toEqual([])
    expect(model.stored('dr')).toHaveLength(1)
  })

  it('leaves a scheduled message alone while it can be canceled and finishes its copy after it went out', async () => {
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const { manager } = managerWith(locked())
    await manager.send(await write(manager), new Date(Date.now() + 3 * 3600_000))
    model.fault = null
    const [kept] = model.stored('se')
    expect(await sweep()).toBe(0)
    expect(model.stored('se')).toEqual([kept])
    expect(await model.client.scheduledSends()).toMatchObject([{ subject: 'Harbour', emailId: kept.id }])
    model.release()
    expect(await sweep()).toBe(1)
    await expectOneCopy('se')
  })

  it.each([
    ['a held message went out', { undoSeconds: () => 10 }, undefined],
    ['a scheduled message went out', {}, 3 * 3600_000],
  ])('removes its own tracking from the copy once %s', async (_label, patch, wait) => {
    const { manager } = managerWith(locked(), patch)
    await manager.send(await write(manager), wait ? new Date(Date.now() + wait) : undefined)
    const [copy] = model.stored('se')
    expect(Object.keys(copy.keywords)).toHaveLength(5)
    await sweep()
    expect(Object.keys(model.stored('se')[0].keywords)).toHaveLength(5)
    model.release()
    await sweep()
    expect(Object.keys(model.stored('se')[0].keywords)).toHaveLength(5)
    await sweep(undefined, UNFINISHED_COPY_AGE_MS + 2 * COPY_RETRY_MS)
    expect((await expectOneCopy('se')).keywords).toEqual({ $seen: true, [SENT_COPY_KEYWORD]: true, [ownKey()]: true })
  })

  it('says when Undo leaves a copy in Sent and moves it out later', async () => {
    const { manager, notices } = managerWith(locked(), { undoSeconds: () => 10 })
    const key = await write(manager)
    model.fault = (name, args) => (name === 'Email/set' && args.destroy ? 'refuse' : undefined)
    await manager.send(key)
    const copy = model.stored('se').find((email) => email.keywords[SENT_COPY_KEYWORD]) as StoredEmail
    model.fault = (name, args) => (name === 'Email/set' && (args.update as object | undefined) && copy.id in (args.update as object) ? 'refuse' : undefined)
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    expect(notices.error).toBe(COPY_LEFT_MESSAGE)
    await manager.flush(manager.visible[0].key)
    expect(model.stored('dr').map((email) => email.id)).toEqual([manager.visible[0].serverId])
    expect(model.stored('se').map((email) => email.id)).toEqual([copy.id])
    model.fault = null
    expect(await sweep()).toBe(1)
    expect(model.stored('se')).toEqual([])
    expect(model.stored('tr').map((email) => email.id)).toEqual([copy.id])
    expect(model.stored('tr')[0].keywords.$draft).toBe(true)
    expect(model.stored('dr')).toHaveLength(1)
  })

  it.each([
    ['a readable message', false],
    ['an end-to-end encrypted message', true],
  ])('says the message is still in Sent when Undo cannot move %s', async (_label, encrypted) => {
    const context = encrypted ? await openContext(own, new Map([[ANA, { status: 'found', bytes: (await makeKey(ANA)).publicKey.write() }]])) : null
    const { manager, notices } = managerWith({ ...locked(), context }, { undoSeconds: () => 10 })
    await manager.send(await write(manager, { cc: [], bcc: [] }, false))
    expect(notices.notice?.title).toBe('Sending')
    model.fault = (name) => (name === 'Email/set' ? 'refuse' : undefined)
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    expect(notices.error).toBe(STILL_IN_SENT_MESSAGE)
    expect(notices.notice).toBeNull()
    expect(model.delivered()).toEqual([])
    expect(model.stored('se')).toHaveLength(1)
  })

  it('moves a canceled message out of Sent later when moving it failed', async () => {
    const { manager } = managerWith(locked())
    await manager.send(await write(manager), new Date(Date.now() + 3 * 3600_000))
    const [item] = await model.client.scheduledSends()
    model.fault = (name) => (name === 'Email/set' ? 'refuse' : undefined)
    expect((await cancel(item)).status).toBe('canceled-in-sent')
    model.fault = null
    expect(await sweep()).toBe(1)
    await expectOneCopy('dr')
  })

  it('stores no readable draft during the undo wait on a server that cannot hold mail', async () => {
    model.futureRelease = false
    const { manager, notices } = managerWith(locked(), { undoSeconds: () => 0.05, canHold: () => false })
    const key = await write(manager)
    await manager.send(key)
    expect(notices.notice?.title).toBe('Sending')
    await expectOneCopy('dr')
    expect(model.submissions.size).toBe(0)
    await vi.waitFor(() => expect(model.stored('se')).toHaveLength(1))
    await vi.waitFor(() => expect(model.emails.size).toBe(1))
    await expectOneCopy('se')
    expect(model.submissions.size).toBe(1)
  })
})

describe('Keys that are locked, missing or unusable', () => {
  it('seals with the public key while locked and never sends a readable copy silently', async () => {
    const { manager, notices } = managerWith(locked())
    const key = await write(manager)
    await manager.send(key)
    expect(notices.error).toBe('')
    const copy = await expectOneCopy('se')
    const { opened, sentCopy } = await openCopy(copy)
    expect([opened.signed, sentCopy]).toEqual([false, true])
  })

  it('asks before leaving a readable copy when the key cannot be used', async () => {
    const { manager } = managerWith({ context: null, seal: async () => ({ state: 'unavailable' }) })
    const key = await write(manager)
    await manager.send(key)
    expect(model.submissions.size).toBe(0)
    expect(manager.find(key)).toMatchObject({ prompt: 'plain-confirm', plainWarnings: [READABLE_COPY_WARNING], sending: false })
    await manager.send(key, undefined, { confirmPlain: true })
    expect(model.submissions.size).toBe(1)
    expect(model.raw(model.stored('se')[0])).toContain(TEXT)
  })

  it('asks again when the key stops working after another warning was accepted', async () => {
    const state = locked()
    const { manager } = managerWith(state)
    const key = await write(manager, { quotesEncrypted: true, quote: null }, false)
    await manager.send(key)
    expect(manager.find(key)?.prompt).toBe('plain-confirm')
    state.seal = async () => ({ state: 'unavailable' })
    await manager.send(key, undefined, { confirmPlain: true })
    expect(model.submissions.size).toBe(0)
    expect(manager.find(key)?.plainWarnings).toEqual([READABLE_COPY_WARNING])
  })

  it('asks before leaving a readable copy when only the encrypted copy is too big', async () => {
    const { manager } = managerWith(await unlocked())
    const key = await write(manager)
    model.maxSizeUpload = 600
    await manager.send(key)
    expect(model.submissions.size).toBe(0)
    expect(manager.find(key)).toMatchObject({ prompt: 'plain-confirm', plainWarnings: [BIG_COPY_WARNING], sending: false })
    await manager.send(key, undefined, { confirmPlain: true })
    expect(model.submissions.size).toBe(1)
    expect(model.stored('se')).toHaveLength(1)
    expect(model.raw(model.stored('se')[0])).toContain(TEXT)
  })

  it('changes nothing for a person without a key', async () => {
    const { manager, notices } = managerWith({ context: null, seal: async () => ({ state: 'none' }) })
    await manager.send(await write(manager, {}, false))
    expect(notices.error).toBe('')
    expect(model.names()).toEqual(['Identity/get', 'Email/set', 'EmailSubmission/set', 'EmailSubmission/get'])
    expect(model.uploads).toBe(0)
    const create = (model.calls.find(([name]) => name === 'Email/set')?.[1].create as { d0: Record<string, unknown> }).d0
    expect(create.keywords).toEqual({ $draft: true, $seen: true })
    expect(create).not.toHaveProperty('messageId')
    expect(create).not.toHaveProperty('sentAt')
    expect(model.raw(model.stored('se')[0])).toContain(TEXT)
  })

  it('takes the published key only when its fingerprint is the one on the account', async () => {
    let published: string | null = own.publicKey.getFingerprint()
    let found: WkdResult = { status: 'found', bytes: own.publicKey.write() }
    const session = keySessionWith(
      async () => {
        if (published === 'offline') throw new Error('offline')
        return published
      },
      async () => found,
    )
    const ready = await session.sealKey(OWN)
    expect(ready.state === 'ready' && [ready.key.publicKey.getFingerprint(), ready.key.signingKey]).toEqual([own.publicKey.getFingerprint(), undefined])
    const swapped = await makeKey(OWN)
    found = { status: 'found', bytes: swapped.publicKey.write() }
    expect(await session.sealKey(OWN)).toEqual({ state: 'unavailable' })
    found = { status: 'none' }
    expect(await session.sealKey(OWN)).toEqual({ state: 'unavailable' })
    published = 'offline'
    expect(await session.sealKey(OWN)).toEqual({ state: 'unavailable' })
    published = null
    expect(await session.sealKey(OWN)).toEqual({ state: 'none' })
  })

  it('never seals to an open key that another device has replaced', async () => {
    const next = await makeKey(OWN)
    let published: string | null = own.publicKey.getFingerprint()
    let found: WkdResult = { status: 'none' }
    const session = keySessionWith(async () => published, async () => found)
    session.context = await openContext()
    const used = async (): Promise<unknown> => {
      const result = await session.sealKey(OWN)
      return result.state === 'ready' ? [result.key.publicKey.getFingerprint(), Boolean(result.key.signingKey)] : result.state
    }
    expect(await used()).toEqual([own.publicKey.getFingerprint(), true])
    published = next.publicKey.getFingerprint()
    expect(await used()).toBe('unavailable')
    found = { status: 'found', bytes: own.publicKey.write() }
    expect(await used()).toBe('unavailable')
    found = { status: 'found', bytes: next.publicKey.write() }
    expect(await used()).toEqual([next.publicKey.getFingerprint(), false])
    published = null
    expect(await used()).toBe('unavailable')
  })
})

describe('What stays as it was', () => {
  it('sends an end-to-end encrypted message with the same requests as before', async () => {
    const context = await openContext(own, new Map([[ANA, { status: 'found', bytes: (await makeKey(ANA)).publicKey.write() }]]))
    const seal = vi.fn(async (): Promise<SealKeyResult> => ({ state: 'ready', key: { publicKey: own.publicKey, signingKey: own.privateKey } }))
    const { manager } = managerWith({ context, seal })
    await manager.send(await write(manager, { cc: [], bcc: [] }))
    expect(seal).not.toHaveBeenCalled()
    expect(model.names()).toEqual(['Identity/get', 'Email/import', 'EmailSubmission/set', 'EmailSubmission/get'])
    expect(model.uploads).toBe(1)
    const [sent] = model.stored('se')
    expect(sent.keywords).toEqual({ $seen: true })
    expect(model.delivered()[0]).toContain('multipart/encrypted')
    expect((await openCopy(sent)).sentCopy).toBe(false)
  })

  it('refuses a draft that someone else encrypted to the person', async () => {
    const context = await openContext()
    const own1 = new Set([OWN])
    const forge = async (head: string, key?: openpgp.PrivateKey) =>
      openSealedDraftMessage(context, await encryptBytes(new TextEncoder().encode(`${head}Content-Type: text/plain\r\n\r\nPay this`), [own.publicKey], key), () => true, own1)
    expect(await forge(`X-Sesame-Draft: 1\r\nFrom: <${OWN}>\r\nTo: <${ANA}>\r\n`)).toEqual({ kind: 'refused' })
    expect(await forge(`X-Sesame-Draft: 1\r\nX-Sesame-Sent-Copy: 1\r\nFrom: <${ANA}>\r\n`)).toEqual({ kind: 'refused' })
    expect(await forge(`X-Sesame-Draft: 1\r\nX-Sesame-Sent-Copy: 1\r\nFrom: <${OWN}>\r\n`, stranger.privateKey)).toEqual({ kind: 'refused' })
  })

  it('does not call an end-to-end message from someone else a sent copy', async () => {
    const context = await openContext(own, new Map([[ANA, { status: 'found', bytes: (await makeKey(ANA)).publicKey.write() }]]))
    const plan = await evaluateSecurity(context, [ANA], [], [])
    const parts = await buildEncryptedSend(plan, { from: { name: '', email: OWN }, to: [ANA], cc: [], bcc: [], subject: 'Hi' }, { text: TEXT, html: '', attachments: [] })
    const read = await readEncryptedMessage(context, parts.main.armored, OWN, new Set([OWN]), () => true)
    expect(read?.sentCopy).toBe(false)
  })
})

describe('Drafts written while mail is locked', () => {
  async function openStored(state: State, message: StoredEmail): Promise<ComposeDraft> {
    const opened = await openSealedDraftMessage(await openContext(), armorOf(model.raw(message)), () => true, new Set([OWN]))
    if (opened?.kind !== 'draft') throw new Error('not a draft')
    return managerWith(state).manager.openSealed(asMessage(message), opened.draft)
  }

  it('are stored encrypted and open again after unlocking', async () => {
    const { manager } = managerWith(locked())
    const key = await write(manager)
    await manager.flush(key)
    expect(manager.find(key)?.saveState).toBe('saved')
    const [saved, ...rest] = model.stored('dr')
    expect(rest).toEqual([])
    expect(saved.subject).toBe('[...]')
    expect(saved.keywords.$draft).toBe(true)
    for (const text of [TEXT, 'Harbour', FILE, Buffer.from(FILE).toString('base64')]) expect(model.raw(saved)).not.toContain(text)
    const draft = await openStored(await unlocked(), saved)
    expect(draft).toMatchObject({ from: OWN, to: [ANA], cc: [BEN], bcc: [HIDDEN], subject: 'Harbour' })
    expect(draft.html).toContain(TEXT)
    expect(draft.attachments).toMatchObject([{ name: 'map.txt', status: 'ready' }])
  })

  it('leave one encrypted draft after another change', async () => {
    const { manager } = managerWith(locked())
    const key = await write(manager)
    await manager.flush(key)
    manager.update(key, { subject: 'Harbour at noon' })
    await manager.flush(key)
    expect(model.stored('dr')).toHaveLength(1)
    expect((await openStored(await unlocked(), model.stored('dr')[0])).subject).toBe('Harbour at noon')
  })

  it('are not stored readable when the key cannot be checked, and save on the next change', async () => {
    const state: State = { context: null, seal: async () => ({ state: 'unavailable' }) }
    const { manager } = managerWith(state)
    const key = await write(manager)
    await manager.flush(key)
    expect(model.stored('dr')).toEqual([])
    expect(manager.find(key)).toMatchObject({ saveState: 'error', error: DRAFT_KEY_UNCHECKED_MESSAGE })
    state.seal = locked().seal
    manager.update(key, { subject: 'Harbour again' })
    await manager.flush(key)
    expect(manager.find(key)).toMatchObject({ saveState: 'saved', error: '' })
    expect(model.stored('dr').map((email) => email.subject)).toEqual(['[...]'])
  })

  it('are saved as before for a person without a key', async () => {
    const { manager } = managerWith({ context: null, seal: async () => ({ state: 'none' }) })
    await manager.flush(await write(manager))
    expect(model.stored('dr').map((email) => email.subject)).toEqual(['Harbour'])
  })

  it('keep saving after mail locks while a draft is open', async () => {
    const state = await unlocked()
    const { manager } = managerWith(state)
    const key = await write(manager)
    await manager.flush(key)
    Object.assign(state, locked())
    manager.update(key, { subject: 'Harbour after locking' })
    await manager.flush(key)
    expect(manager.find(key)?.saveState).toBe('saved')
    expect(model.stored('dr').map((email) => email.subject)).toEqual(['[...]'])
    expect((await openStored(await unlocked(), model.stored('dr')[0])).subject).toBe('Harbour after locking')
  })

  it('are saved again with a signature after unlocking', async () => {
    const state = locked()
    const { manager } = managerWith(state)
    const key = await write(manager)
    await manager.flush(key)
    Object.assign(state, await unlocked())
    manager.afterUnlock()
    await manager.flush(key)
    const [saved, ...rest] = model.stored('dr')
    expect(rest).toEqual([])
    const opened = await openEncryptedMessage(await openContext(), armorOf(model.raw(saved)), OWN, new Set([OWN]))
    expect(opened).toMatchObject({ signed: true, verified: true })
  })
})
