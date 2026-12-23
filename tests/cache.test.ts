// @vitest-environment node
import { beforeAll, describe, expect, it } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import type * as OpenPGP from 'openpgp'
import {
  CACHE_SCHEMA,
  CacheClosedError,
  MAX_CACHE_FAILURES,
  cacheName,
  deleteMailCache,
  openIndexedDb,
  openMailCache,
  requestWriterLock,
  segmentOf,
  type CacheDb,
} from '../src/lib/cache'
import { encryptBytes, generateLocalKeyPair, unlockPrivateKey } from '../src/lib/pgp'
import type { PageState, SyncStates } from '../src/lib/sync'
import type { MailMessage } from '../src/lib/types'

const ORIGIN = 'https://mail.example.test'
const ACCOUNT = 'ada@mail.example.test'
let ada: OpenPGP.PrivateKey
let eve: OpenPGP.PrivateKey

async function makeKey(name: string, email: string): Promise<OpenPGP.PrivateKey> {
  const pair = await generateLocalKeyPair(name, email, 'fictional cache passphrase')
  return unlockPrivateKey(pair.privateKeyArmored, 'fictional cache passphrase')
}

beforeAll(async () => {
  ada = await makeKey('Ada', ACCOUNT)
  eve = await makeKey('Eve', 'eve@mail.example.test')
}, 30_000)

function message(id: string, overrides: Partial<MailMessage> = {}): MailMessage {
  return {
    id,
    mailbox: 'inbox',
    mailboxIds: ['a'],
    unread: true,
    from: { name: 'Grace Fictional', email: 'grace.secret@mail.example.test' },
    to: [{ name: 'Ada', email: ACCOUNT }],
    messageId: [`unique-message-id-${id}@mail.example.test`],
    receivedAt: new Date(Date.UTC(2026, 11, 1) + Number(id.replace(/\D/g, '') || 0) * 60_000).toISOString(),
    subject: `Quarterly plan for lighthouse ${id}`,
    preview: `Preview words lighthouse ${id}`,
    textBody: '',
    blobId: `blob${id}`,
    bodyLoaded: false,
    security: { encrypted: false, decrypted: false, signed: false, verified: false },
    ...overrides,
  }
}

function withBody(id: string, text: string): MailMessage {
  return message(id, { textBody: text, htmlBody: `<p>${text}</p>`, bodyLoaded: true })
}

const states: SyncStates = { email: 'email-state-1', mailbox: 'mailbox-state-1' }
const pages: Record<string, PageState> = { a: { complete: false, oldest: 'm1' } }
const mailboxes = [{ id: 'a', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 3, unreadEmails: 1 }]

async function rawDump(factory: IDBFactory, name: string): Promise<string> {
  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const req = factory.open(name)
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error)
  })
  const parts: string[] = []
  for (const storeName of Array.from(db.objectStoreNames)) {
    const tx = db.transaction(storeName, 'readonly')
    const store = tx.objectStore(storeName)
    const [keys, values] = await Promise.all([
      new Promise<IDBValidKey[]>((resolve) => {
        const req = store.getAllKeys()
        req.onsuccess = () => resolve(req.result)
      }),
      new Promise<unknown[]>((resolve) => {
        const req = store.getAll()
        req.onsuccess = () => resolve(req.result)
      }),
    ])
    for (const key of keys) parts.push(String(key))
    for (const value of values) {
      if (value && typeof value === 'object' && 'data' in value) {
        const record = value as { iv: Uint8Array; data: Uint8Array }
        parts.push(new TextDecoder('latin1').decode(record.data), new TextDecoder('latin1').decode(record.iv))
      } else parts.push(JSON.stringify(value))
    }
  }
  db.close()
  return parts.join('\n')
}

async function open(factory: IDBFactory, key = ada, extra: { budget?: number; account?: string } = {}) {
  return openMailCache({ origin: ORIGIN, account: extra.account ?? ACCOUNT, key, factory, budget: extra.budget })
}

describe('encrypted mail cache', () => {
  it('stores and reloads metadata, states, pages and bodies', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    expect(cache).not.toBeNull()
    expect(cache!.snapshot).toBeNull()
    await cache!.write({ upserts: [message('m1'), withBody('m2', 'Body two')], removals: [], mailboxes, states, pages })
    cache!.close()
    const again = await open(factory)
    expect(again!.snapshot!.states).toEqual(states)
    expect(again!.snapshot!.pages).toEqual(pages)
    expect(again!.snapshot!.mailboxes).toEqual(mailboxes)
    expect(again!.snapshot!.messages.map((item) => item.id).sort()).toEqual(['m1', 'm2'])
    expect(again!.snapshot!.messages.every((item) => !item.bodyLoaded && item.textBody === '')).toBe(true)
    const stored = again!.snapshot!.messages.find((item) => item.id === 'm2')!
    const bodies = await again!.readBodies([stored])
    expect(bodies.get('m2')).toMatchObject({ textBody: 'Body two', htmlBody: '<p>Body two</p>', bodyLoaded: true })
    again!.close()
  })

  it('keeps subjects, bodies, addresses and message ids unreadable at rest', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    await cache!.write({ upserts: [withBody('secretmessage7', 'Meet at the harbour gate')], removals: [], mailboxes, states, pages })
    cache!.close()
    const dump = await rawDump(factory, await cacheName(ORIGIN, ACCOUNT))
    for (const secret of ['lighthouse', 'harbour gate', 'grace.secret', 'unique-message-id', 'Grace Fictional', ACCOUNT, 'secretmessage7', 'email-state-1', 'Inbox']) {
      expect(dump).not.toContain(secret)
    }
  })

  it('never writes decrypted text or a decrypted preview', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    const decrypted = message('m3', {
      subject: 'Inner plan 4471',
      outerSubject: '[...]',
      textBody: 'Decrypted secret words',
      preview: 'Decrypted secret words',
      bodyLoaded: true,
      security: { encrypted: true, decrypted: true, signed: false, verified: false },
    })
    await cache!.write({ upserts: [decrypted], removals: [], mailboxes, states, pages })
    cache!.close()
    expect(await rawDump(factory, await cacheName(ORIGIN, ACCOUNT))).not.toContain('Decrypted secret')
    const again = await open(factory)
    const stored = again!.snapshot!.messages[0]
    expect(stored.preview).toBe('Encrypted message')
    expect(stored.subject).toBe('[...]')
    expect(stored.outerSubject).toBeUndefined()
    expect(stored.security.decrypted).toBe(false)
    expect(await again!.readBodies([stored])).toEqual(new Map())
    again!.close()
  })

  it('stores only the outer subject of a sealed draft made on this device', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    const sealed = message('m4', {
      subject: 'Draft plan 3390',
      outerSubject: '[...]',
      pgpArmor: '-----BEGIN PGP MESSAGE-----',
      security: { encrypted: true, decrypted: false, signed: false, verified: false },
    })
    await cache!.write({ upserts: [sealed], removals: [], mailboxes, states, pages })
    cache!.close()
    const again = await open(factory)
    const stored = again!.snapshot!.messages[0]
    expect(stored.subject).toBe('[...]')
    expect(stored.outerSubject).toBeUndefined()
    again!.close()
  })

  it('saves later moves and read marks of a decrypted message with the state that carries them', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    const decrypted = (overrides: Partial<MailMessage>) =>
      message('m3', {
        textBody: 'Decrypted secret words',
        preview: 'Decrypted secret words',
        bodyLoaded: true,
        security: { encrypted: true, decrypted: true, signed: false, verified: false },
        ...overrides,
      })
    await cache!.write({ upserts: [decrypted({})], removals: [], mailboxes, states, pages })
    const later = { email: 'email-state-2', mailbox: 'mailbox-state-2' }
    await cache!.write({ upserts: [decrypted({ mailboxIds: ['b'], unread: false, keywords: ['$flagged'] })], removals: [], mailboxes, states: later, pages })
    cache!.close()
    expect(await rawDump(factory, await cacheName(ORIGIN, ACCOUNT))).not.toContain('Decrypted secret')
    const again = await open(factory)
    expect(again!.snapshot!.states).toEqual(later)
    const stored = again!.snapshot!.messages[0]
    expect(stored.mailboxIds).toEqual(['b'])
    expect(stored.unread).toBe(false)
    expect(stored.preview).toBe('Encrypted message')
    again!.close()
  })

  it('keeps plain mail bodies and their readable state', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    const plain = message('m4', { textBody: 'Plain words', bodyLoaded: true, security: { encrypted: false, decrypted: true, signed: false, verified: false } })
    await cache!.write({ upserts: [plain], removals: [], mailboxes, states, pages })
    cache!.close()
    const again = await open(factory)
    const stored = again!.snapshot!.messages[0]
    expect(stored.security.decrypted).toBe(true)
    expect(stored.preview).toBe(plain.preview)
    expect((await again!.readBodies([stored])).get('m4')).toMatchObject({ textBody: 'Plain words' })
    again!.close()
  })

  it('rebuilds when the wrapped key does not open with the unlocked key', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    await cache!.write({ upserts: [message('m1')], removals: [], mailboxes, states, pages })
    cache!.close()
    const other = await open(factory, eve)
    expect(other).not.toBeNull()
    expect(other!.snapshot).toBeNull()
    other!.close()
    const back = await open(factory)
    expect(back!.snapshot).toBeNull()
    back!.close()
  })

  it('refuses a cache key planted by someone who only has the public key', async () => {
    const factory = new IDBFactory()
    const name = await cacheName(ORIGIN, ACCOUNT)
    const db = await openIndexedDb(name, factory)
    const planted = JSON.stringify({ v: CACHE_SCHEMA, kind: 'mail-cache', account: ACCOUNT, key: 'A'.repeat(43) })
    await db.writeHeader({ schema: CACHE_SCHEMA, wrapped: await encryptBytes(new TextEncoder().encode(planted), [ada.toPublic()], eve) })
    db.close()
    const cache = await open(factory)
    expect(cache).not.toBeNull()
    expect(cache!.snapshot).toBeNull()
    const header = await headerOf(factory, name)
    expect(header!.wrapped).not.toContain(planted)
    cache!.close()
  })

  it('never opens a cache written for another account, even with the same key', async () => {
    let shared: CacheDb | null = null
    const factory = new IDBFactory()
    const openDb = async (name: string) => (shared ??= await openIndexedDb(name, factory))
    const first = await openMailCache({ origin: ORIGIN, account: ACCOUNT, key: ada, openDb })
    await first!.write({ upserts: [message('m1')], removals: [], mailboxes, states, pages })
    const keep = shared!
    shared = { ...keep, close() {} }
    const second = await openMailCache({ origin: ORIGIN, account: 'other@mail.example.test', key: ada, openDb })
    expect(second!.snapshot).toBeNull()
    expect(await cacheName(ORIGIN, ACCOUNT)).not.toBe(await cacheName(ORIGIN, 'other@mail.example.test'))
    expect(await cacheName(ORIGIN, ACCOUNT)).toBe(await cacheName(ORIGIN, ' ADA@mail.example.test '))
    keep.close()
  })

  it.each([1, CACHE_SCHEMA + 1])('rebuilds a cache from schema version %i', async (schema) => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    await cache!.write({ upserts: [message('m1')], removals: [], mailboxes, states, pages })
    cache!.close()
    const name = await cacheName(ORIGIN, ACCOUNT)
    const db = await openIndexedDb(name, factory)
    const header = await db.readHeader()
    await db.writeHeader({ ...header!, schema })
    db.close()
    const again = await open(factory)
    expect(again!.snapshot).toBeNull()
    again!.close()
  })

  it('drops the whole cache when a segment or the state is changed', async () => {
    for (const target of ['segment', 'state'] as const) {
      const factory = new IDBFactory()
      const cache = await open(factory)
      await cache!.write({ upserts: [message('m1'), message('m2')], removals: [], mailboxes, states, pages })
      const recordName = await cache!.recordName(target === 'state' ? 'state' : `segment:${segmentOf('m1')}`)
      cache!.close()
      const db = await openIndexedDb(await cacheName(ORIGIN, ACCOUNT), factory)
      const records = await db.read([recordName])
      const record = records.get(recordName)!
      record.data[5] ^= 1
      await db.commit(new Map([[recordName, record]]), [])
      db.close()
      const again = await open(factory)
      expect(again!.snapshot).toBeNull()
      const kept = await openIndexedDb(await cacheName(ORIGIN, ACCOUNT), factory)
      expect((await kept.read([recordName])).size).toBe(1)
      kept.close()
      expect(await again!.reload()).toBeNull()
      again!.close()
      const cleared = await openIndexedDb(await cacheName(ORIGIN, ACCOUNT), factory)
      expect((await cleared.read([recordName])).size).toBe(0)
      expect(await cleared.readHeader()).not.toBeNull()
      cleared.close()
      const reopened = await open(factory)
      await reopened!.write({ upserts: [message('m3')], removals: [], mailboxes, states, pages })
      reopened!.close()
      expect((await open(factory))!.snapshot!.messages.map((item) => item.id)).toEqual(['m3'])
    }
  })

  it('drops a body that was truncated or moved to another record name', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    await cache!.write({ upserts: [withBody('m1', 'One'), withBody('m2', 'Two')], removals: [], mailboxes, states, pages })
    const one = await cache!.recordName('body:m1')
    const two = await cache!.recordName('body:m2')
    cache!.close()
    const db = await openIndexedDb(await cacheName(ORIGIN, ACCOUNT), factory)
    const records = await db.read([one, two])
    await db.commit(
      new Map([
        [one, records.get(two)!],
        [two, { iv: records.get(two)!.iv, data: records.get(two)!.data.slice(0, 10) }],
      ]),
      [],
    )
    db.close()
    const again = await open(factory)
    const bodies = await again!.readBodies(again!.snapshot!.messages)
    expect(bodies.size).toBe(0)
    expect(again!.hasBody('m1')).toBe(false)
    again!.close()
  })

  it('ignores a cached body whose source changed', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    await cache!.write({ upserts: [withBody('m1', 'Old text')], removals: [], mailboxes, states, pages })
    const bodies = await cache!.readBodies([message('m1', { blobId: 'blobOther' })])
    expect(bodies.size).toBe(0)
    cache!.close()
  })

  it('removes destroyed messages and their bodies', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    await cache!.write({ upserts: [withBody('m1', 'One'), message('m2')], removals: [], mailboxes, states, pages })
    await cache!.write({ upserts: [], removals: ['m1'], mailboxes: null, states: { ...states, email: 'email-state-2' }, pages })
    cache!.close()
    const again = await open(factory)
    expect(again!.snapshot!.messages.map((item) => item.id)).toEqual(['m2'])
    expect(again!.snapshot!.mailboxes).toEqual(mailboxes)
    expect(again!.snapshot!.states.email).toBe('email-state-2')
    expect(again!.hasBody('m1')).toBe(false)
    again!.close()
  })

  it('evicts the oldest bodies first when over budget and keeps metadata', async () => {
    const factory = new IDBFactory()
    const text = 'x'.repeat(1000)
    const cache = await open(factory, ada, { budget: 9000 })
    await cache!.write({ upserts: [withBody('m1', text), withBody('m2', text), withBody('m3', text)], removals: [], mailboxes, states, pages })
    expect(cache!.bodyBytes).toBeLessThanOrEqual(9000)
    expect(cache!.hasBody('m1')).toBe(false)
    expect(cache!.hasBody('m3')).toBe(true)
    cache!.close()
    const again = await open(factory, ada, { budget: 9000 })
    expect(again!.snapshot!.messages).toHaveLength(3)
    again!.close()
  })

  it('stops writing and forgets its key after close', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    cache!.close()
    await expect(cache!.write({ upserts: [message('m1')], removals: [], mailboxes, states, pages })).rejects.toBeInstanceOf(CacheClosedError)
    expect(await cache!.readBodies([message('m1')])).toEqual(new Map())
    expect((cache as unknown as { keys: unknown }).keys).toBeNull()
  })

  it('works without IndexedDB and stops after repeated write failures', async () => {
    expect(await openMailCache({ origin: ORIGIN, account: ACCOUNT, key: ada, factory: null })).toBeNull()
    const throwing = { open() { throw new Error('blocked') } } as unknown as IDBFactory
    expect(await openMailCache({ origin: ORIGIN, account: ACCOUNT, key: ada, factory: throwing })).toBeNull()
    const factory = new IDBFactory()
    let commits = 0
    const openDb = async (name: string) => {
      const db = await openIndexedDb(name, factory)
      return {
        ...db,
        async commit() {
          commits += 1
          throw new DOMException('full', 'QuotaExceededError')
        },
      }
    }
    const cache = await openMailCache({ origin: ORIGIN, account: ACCOUNT, key: ada, openDb })
    for (let i = 0; i < MAX_CACHE_FAILURES; i += 1) {
      await expect(cache!.write({ upserts: [message('m1')], removals: [], mailboxes, states, pages })).rejects.toThrow()
    }
    expect(cache!.disabled).toBe(true)
    await cache!.write({ upserts: [message('m1')], removals: [], mailboxes, states, pages })
    expect(commits).toBe(MAX_CACHE_FAILURES)
    cache!.close()
  })

  it('deletes the account cache on sign out', async () => {
    const factory = new IDBFactory()
    const cache = await open(factory)
    await cache!.write({ upserts: [message('m1')], removals: [], mailboxes, states, pages })
    cache!.close()
    await deleteMailCache(ORIGIN, ACCOUNT, factory)
    const names = (await factory.databases()).map((entry) => entry.name)
    expect(names).not.toContain(await cacheName(ORIGIN, ACCOUNT))
  })
})

async function headerOf(factory: IDBFactory, name: string) {
  const db = await openIndexedDb(name, factory)
  const header = await db.readHeader()
  db.close()
  return header
}

describe('writer lock', () => {
  it('lets one tab write and hands over when it lets go', async () => {
    const queue: Array<() => Promise<void>> = []
    let busy = false
    const locks = {
      request(_name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>) {
        return new Promise<void>((resolve) => {
          const run = async () => {
            if (options.signal?.aborted) return resolve()
            busy = true
            await callback()
            busy = false
            resolve()
            queue.shift()?.()
          }
          if (busy) queue.push(run)
          else void run()
        })
      },
    } as unknown as LockManager
    const order: string[] = []
    const first = requestWriterLock('cache', () => order.push('first'), locks)
    await Promise.resolve()
    const second = requestWriterLock('cache', () => order.push('second'), locks)
    await Promise.resolve()
    expect(order).toEqual(['first'])
    first.release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(order).toEqual(['first', 'second'])
    second.release()
  })
})
