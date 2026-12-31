// @vitest-environment node
import { JSDOM } from 'jsdom'
import * as openpgp from 'openpgp'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { MailboxFullError, REPLACES_PREFIX, type OlderMailResult } from '../src/lib/olderMail'
import { OlderMailRunner } from '../src/lib/olderMailRun.svelte'
import { parseMime } from '../src/lib/mime'
import { decryptBytes } from '../src/lib/pgp'
import { COPY_PENDING_KEYWORD } from '../src/lib/sentCopies'
import { SessionGuard } from '../src/lib/sessionGuard'
import { SendingModel, type StoredEmail } from './support/sendingModel'

const RECEIVED = '2026-03-04T05:06:07.000Z'
const MARKED = expect.arrayContaining([expect.stringContaining(REPLACES_PREFIX)])

let own: { privateKey: openpgp.PrivateKey; publicKey: openpgp.PublicKey }
let model: SendingModel

function plain(name: string, options: { type?: string | null; body?: string } = {}): string {
  const type = options.type === undefined ? 'text/plain; charset=utf-8' : options.type
  return [
    'From: "Ana" <ana@elsewhere.example.test>',
    'To: <mira@mail.example.test>',
    `Subject: Harbour ${name}`,
    `Message-ID: <${name}@elsewhere.example.test>`,
    'Date: Wed, 04 Mar 2026 05:06:07 +0000',
    'MIME-Version: 1.0',
    ...(type ? [`Content-Type: ${type}`] : []),
    '',
    options.body ?? `Meet at ${name}`,
    '',
  ].join('\r\n')
}

function withFile(name: string, file: string): string {
  const body = [
    '--edge', 'Content-Type: text/plain; charset=utf-8', '', `Map for ${name}`,
    '--edge', 'Content-Type: application/pdf; name="map.pdf"', 'Content-Disposition: attachment; filename="map.pdf"', 'Content-Transfer-Encoding: base64', '', Buffer.from(file).toString('base64'),
    '--edge--',
  ].join('\r\n')
  return plain(name, { type: 'multipart/mixed; boundary="edge"', body })
}

async function asEngine(raw: string, change: (inner: string) => string = (inner) => inner): Promise<string> {
  const split = raw.indexOf('\r\n\r\n')
  const head = raw.slice(0, split)
  const lines = head.split('\r\n')
  const type = lines.find((line) => line.startsWith('Content-Type: '))?.slice(14) ?? 'text/plain'
  if (type.startsWith('multipart/encrypted')) return raw
  const subject = lines.find((line) => line.startsWith('Subject: ')) ?? ''
  const signed = type.startsWith('multipart/signed')
  const inner = signed ? `Content-Type: ${type}${raw.slice(split)}` : change(`${subject}\r\nContent-Type: ${type}; hp="cipher"${type.startsWith('text/html') ? `\r\n${raw.slice(split)}` : raw.slice(split)}`)
  const armored = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: new TextEncoder().encode(inner) }), encryptionKeys: own.publicKey })
  const outer = lines.filter((line) => !/^(Content-Type|MIME-Version): /.test(line) && (signed || !line.startsWith('Subject: ')))
  return [...outer, ...(signed ? [] : ['Subject: [...]']), 'MIME-Version: 1.0', 'Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary="sealed"', '', '--sealed', 'Content-Type: application/pgp-encrypted', '', 'Version: 1', '--sealed', 'Content-Type: application/octet-stream', '', armored, '--sealed--', ''].join('\r\n')
}

async function encrypt(key: () => openpgp.PrivateKey | null = () => own.privateKey): Promise<OlderMailResult> {
  return model.client.encryptOlderMail({ key, onprogress: () => {} })
}

async function contentOf(email: StoredEmail) {
  const armored = model.raw(email).match(/-----BEGIN PGP MESSAGE-----[\s\S]*-----END PGP MESSAGE-----/)?.[0]
  return armored ? parseMime((await decryptBytes(armored, own.privateKey)).data) : null
}

beforeAll(async () => {
  const { window } = new JSDOM('')
  Object.assign(globalThis, { DOMParser: window.DOMParser, Node: window.Node })
  own = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'mira@mail.example.test' }], format: 'object' })
})

beforeEach(() => {
  model = new SendingModel()
  model.encryptImport = (raw) => asEngine(raw)
})

describe('encrypting older mail', () => {
  it('replaces each readable message and keeps its folders, flags, date and files', async () => {
    model.store(withFile('pier', 'harbour map 5522'), 'in', { $seen: true, $flagged: true, $hasnoattachment: true }, RECEIVED)
    model.store(plain('quay', { type: null }), 'se', {}, RECEIVED)
    expect(await encrypt()).toEqual({ encrypted: 2, left: 0, stopped: false })
    expect(model.emails.size).toBe(2)
    const [pier] = model.stored('in')
    expect(pier).toMatchObject({ mailboxIds: { in: true }, keywords: { $seen: true, $flagged: true, $hasattachment: true }, receivedAt: RECEIVED, subject: '[...]' })
    expect(Object.keys(pier.keywords)).toHaveLength(3)
    expect(model.raw(pier)).not.toContain('Map for pier')
    const opened = await contentOf(pier)
    expect(opened).toMatchObject({ protectedSubject: 'Harbour pier', text: expect.stringContaining('Map for pier') })
    expect(new TextDecoder().decode(opened?.attachments[0].bytes)).toBe('harbour map 5522')
    expect((await contentOf(model.stored('se')[0]))?.text).toContain('Meet at quay')
    expect(await encrypt()).toEqual({ encrypted: 0, left: 0, stopped: false })
  })

  it('replaces formatted mail and mail the sender signed', async () => {
    model.store(plain('page', { type: 'text/html; charset=utf-8', body: '<p>Meet at page</p>' }), 'in', {}, RECEIVED)
    const signed = ['--sig', 'Content-Type: text/plain', '', 'Meet at signed', '--sig', 'Content-Type: application/pgp-signature', '', 'fictional', '--sig--'].join('\r\n')
    model.store(plain('signed', { type: 'multipart/signed; protocol="application/pgp-signature"; boundary="sig"', body: signed }), 'in', {}, RECEIVED)
    expect(await encrypt()).toEqual({ encrypted: 2, left: 0, stopped: false })
    expect(model.stored('in').map((email) => email.subject)).toEqual(['[...]', 'Harbour signed'])
  })

  it('goes through more mail than fits in one list', async () => {
    for (let index = 0; index < 203; index += 1) model.store(plain(`berth${index}`), 'in', {}, RECEIVED)
    expect((await encrypt()).encrypted).toBe(203)
    expect(model.emails.size).toBe(203)
  }, 60_000)

  it.each([
    ['text', (inner: string) => inner.replace('Map for', 'Mop for')],
    ['a file', (inner: string) => inner.replace(Buffer.from('harbour map 5522').toString('base64'), Buffer.from('harbour map 5523').toString('base64'))],
    ['the subject', (inner: string) => inner.replace('Harbour pier', 'Harbour')],
  ])('keeps the old message when the copy differs in %s', async (_name, change) => {
    const old = model.store(withFile('pier', 'harbour map 5522'), 'in', {}, RECEIVED)
    model.encryptImport = (raw) => asEngine(raw, change)
    expect(await encrypt()).toEqual({ encrypted: 0, left: 1, stopped: false })
    expect([...model.emails.keys()]).toEqual([old.id])
  })

  it('keeps the old message when the server stores the copy readable', async () => {
    const old = model.store(plain('pier'), 'in', {}, RECEIVED)
    model.encryptImport = null
    expect(await encrypt()).toMatchObject({ encrypted: 0, left: 1 })
    expect([...model.emails.keys()]).toEqual([old.id])
  })

  it('keeps the old message when the copy was made for another key', async () => {
    const old = model.store(plain('pier'), 'in', {}, RECEIVED)
    const { privateKey } = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ email: 'mira@mail.example.test' }], format: 'object' })
    expect(await encrypt(() => privateKey)).toMatchObject({ encrypted: 0, left: 1 })
    expect([...model.emails.keys()]).toEqual([old.id])
  })

  it('takes over a move and a star made while it was working', async () => {
    const old = model.store(plain('pier'), 'in', {}, RECEIVED)
    let moved = false
    model.between = async (name) => {
      if (name !== 'Email/set' || moved) return
      moved = true
      model.place(old.id, 'ar', { $flagged: true })
    }
    expect((await encrypt()).encrypted).toBe(1)
    expect([...model.emails.values()]).toMatchObject([{ mailboxIds: { ar: true }, keywords: { $flagged: true }, subject: '[...]' }])
    expect(model.stored('in')).toEqual([])
  })

  it('never leaves the mailbox without the message, wherever the connection drops', async () => {
    for (const fault of ['lose-request', 'lose-answer'] as const) {
      for (let dropAt = 0; dropAt < 12; dropAt += 1) {
        model = new SendingModel()
        model.encryptImport = (raw) => asEngine(raw)
        model.store(plain('pier'), 'in', { $seen: true }, RECEIVED)
        let calls = 0
        model.fault = () => (calls++ === dropAt ? fault : undefined)
        await encrypt().catch(() => undefined)
        expect(model.emails.size).toBeGreaterThan(0)
        model.fault = null
        await encrypt()
        expect(model.fewest).toBeGreaterThan(0)
        const left = [...model.emails.values()]
        expect(left).toHaveLength(1)
        expect(left[0]).toMatchObject({ subject: '[...]', keywords: { $seen: true }, receivedAt: RECEIVED })
        expect(Object.keys(left[0].keywords)).not.toEqual(MARKED)
      }
    }
  })

  it('keeps the copy when the old message disappears meanwhile', async () => {
    const old = model.store(plain('pier'), 'in', {}, RECEIVED)
    model.between = async (name) => void (name === 'Email/set' && model.remove(old.id))
    await encrypt()
    expect([...model.emails.values()]).toMatchObject([{ subject: '[...]' }])
  })

  it('leaves drafts, mail that is being sent and mail that is already encrypted alone', async () => {
    const sealed = await asEngine(plain('sealed'))
    const waiting = model.store(plain('waiting'), 'se', {}, RECEIVED)
    model.submissions.set('sub1', { id: 'sub1', emailId: waiting.id, undoStatus: 'pending', sendAt: RECEIVED, envelope: { mailFrom: {}, rcptTo: [] }, delivered: '', refused: [] })
    model.store(plain('draft'), 'dr', { $draft: true }, RECEIVED)
    model.store(plain('unfinished'), 'se', { [COPY_PENDING_KEYWORD]: true }, RECEIVED)
    model.store(sealed, 'in', {}, RECEIVED)
    model.store(plain('inline', { body: '-----BEGIN PGP MESSAGE-----\r\nfictional\r\n-----END PGP MESSAGE-----' }), 'in', {}, RECEIVED)
    const before = [...model.emails.keys()]
    expect(await encrypt()).toEqual({ encrypted: 0, left: 0, stopped: false })
    expect([...model.emails.keys()]).toEqual(before)
    expect(model.names()).not.toContain('Email/import')
  })

  it('stops before the next message when mail is locked', async () => {
    model.store(plain('pier'), 'in', {}, RECEIVED)
    model.store(plain('quay'), 'in', {}, RECEIVED)
    let asked = 0
    expect(await encrypt(() => ((asked += 1) === 1 ? own.privateKey : null))).toEqual({ encrypted: 1, left: 0, stopped: true })
    expect([...model.emails.values()].map((email) => email.subject)).toEqual(['Harbour quay', '[...]'])
  })

  it('stops when the mailbox is full and deletes nothing', async () => {
    const old = model.store(plain('pier'), 'in', {}, RECEIVED)
    model.fault = (name) => (name === 'Email/import' ? 'full' : undefined)
    await expect(encrypt()).rejects.toBeInstanceOf(MailboxFullError)
    expect([...model.emails.keys()]).toEqual([old.id])
  })
})

describe('the older mail button', () => {
  function runner(locks?: LockManager) {
    const refresh = vi.fn(async () => undefined)
    const guard = new SessionGuard()
    return { older: new OlderMailRunner({ client: () => model.client, key: () => own.privateKey, guard, refresh, locks }), guard, refresh }
  }

  it('says how much was encrypted and refreshes the list', async () => {
    model.store(plain('pier'), 'in', {}, RECEIVED)
    const { older, refresh } = runner()
    await older.start()
    expect([older.running, older.outcome]).toEqual([false, 'Encrypted 1 message.'])
    expect(refresh).toHaveBeenCalledOnce()
    await older.start()
    expect(older.outcome).toBe('No older mail was left to encrypt.')
  })

  it('stops when asked', async () => {
    model.store(plain('pier'), 'in', {}, RECEIVED)
    model.store(plain('quay'), 'in', {}, RECEIVED)
    const { older } = runner()
    model.between = async (name) => void (name === 'Email/import' && older.stop())
    await older.start()
    expect(older.outcome).toBe('Stopped. Encrypted 1 message so far.')
  })

  it('does nothing while another tab is busy with it', async () => {
    model.store(plain('pier'), 'in', {}, RECEIVED)
    const { older } = runner({ request: async (_name: string, _options: LockOptions, run: (lock: Lock | null) => unknown) => run(null) } as unknown as LockManager)
    await older.start()
    expect(older.outcome).toBe('Another tab is already doing this.')
    expect(model.names()).toEqual([])
  })

  it('stops and shows nothing after signing out', async () => {
    model.store(plain('pier'), 'in', {}, RECEIVED)
    model.store(plain('quay'), 'in', {}, RECEIVED)
    const { older, guard, refresh } = runner()
    model.between = async (name) => {
      if (name !== 'Email/import') return
      guard.invalidate()
      older.reset()
    }
    await older.start()
    expect([older.running, older.outcome, older.progress]).toEqual([false, '', null])
    expect(refresh).not.toHaveBeenCalled()
    expect(model.names().filter((name) => name === 'Email/import')).toHaveLength(1)
  })
})
