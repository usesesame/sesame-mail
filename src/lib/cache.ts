import type * as OpenPGP from 'openpgp'
import { isSafeId, type JmapMailboxRecord } from './mailboxes'
import { decryptBytes, encryptBytes } from './pgp'
import type { PageState, SyncPersistence, SyncSnapshot, SyncStates } from './sync'
import type { MailMessage } from './types'
import { LOCKED_PREVIEW } from './types'

export const CACHE_SCHEMA = 2
export const SEGMENT_COUNT = 128
export const BODY_BUDGET_BYTES = 64 * 1024 * 1024
export const MAX_CACHE_FAILURES = 3
const DB_PREFIX = 'sesame-mail-cache-'
const HEADER_KEY = 'header'
const RECORDS = 'records'
const META = 'meta'
const MAX_WRAPPED_BYTES = 16 * 1024
const OPEN_TIMEOUT_MS = 5000
const encoder = new TextEncoder()
const decoder = new TextDecoder()

export interface SealedRecord {
  iv: Uint8Array
  data: Uint8Array
}

export interface CacheHeader {
  schema: number
  wrapped: string
}

export interface CacheDb {
  readHeader(): Promise<CacheHeader | null>
  writeHeader(header: CacheHeader): Promise<void>
  read(names: string[]): Promise<Map<string, SealedRecord>>
  commit(puts: Map<string, SealedRecord>, deletes: string[]): Promise<void>
  clearRecords(): Promise<void>
  clearMail(): Promise<void>
  close(): void
}

export interface CacheBodyIndexEntry {
  size: number
  at: number
}

interface StateRecord {
  v: number
  states: SyncStates
  pages: Record<string, PageState>
  mailboxes: JmapMailboxRecord[]
  bodies: Array<[string, number, number]>
}

interface BodyRecord {
  id: string
  blobId: string
  textBody: string
  htmlBody?: string
  preview: string
  pgpArmor?: string
  pgpBlobId?: string
  attachments?: MailMessage['attachments']
  security: MailMessage['security']
}

export class CacheClosedError extends Error {
  constructor() {
    super('Mail cache is closed.')
    this.name = 'CacheClosedError'
  }
}

export function normalizeCacheAccount(address: string): string {
  return address.trim().toLowerCase()
}

export async function cacheName(origin: string, account: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', encoder.encode(`sesame-mail-cache\n${origin}\n${normalizeCacheAccount(account)}`))
  return DB_PREFIX + hex(new Uint8Array(digest))
}

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function base64url(bytes: Uint8Array): string {
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replace(/=+$/, '')
}

function fromBase64(text: string): Uint8Array | null {
  try {
    const raw = atob(text)
    return Uint8Array.from(raw, (char) => char.charCodeAt(0))
  } catch {
    return null
  }
}

export function segmentOf(id: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < id.length; i += 1) {
    hash ^= id.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193)
  }
  return (hash >>> 0) % SEGMENT_COUNT
}

interface CacheKeys {
  aes: CryptoKey
  names: CryptoKey
}

async function deriveKeys(raw: Uint8Array): Promise<CacheKeys> {
  const base = await crypto.subtle.importKey('raw', raw as BufferSource, 'HKDF', false, ['deriveKey'])
  const salt = encoder.encode('sesame-mail-cache')
  const aes = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('records') },
    base,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  )
  const names = await crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: encoder.encode('names') },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign'],
  )
  return { aes, names }
}

async function wrapKey(raw: Uint8Array, account: string, key: OpenPGP.PrivateKey): Promise<string> {
  const payload = JSON.stringify({ v: CACHE_SCHEMA, kind: 'mail-cache', account: normalizeCacheAccount(account), key: base64url(raw) })
  return encryptBytes(encoder.encode(payload), [key.toPublic()], key)
}

async function unwrapKey(wrapped: string, account: string, key: OpenPGP.PrivateKey): Promise<Uint8Array | null> {
  if (wrapped.length > MAX_WRAPPED_BYTES) return null
  try {
    const own = key.toPublic()
    const result = await decryptBytes(wrapped, key, own)
    if (!result.verified || result.signerFingerprint !== own.getFingerprint().toUpperCase()) return null
    const payload = JSON.parse(decoder.decode(result.data)) as { v?: unknown; kind?: unknown; account?: unknown; key?: unknown }
    if (payload.v !== CACHE_SCHEMA || payload.kind !== 'mail-cache' || payload.account !== normalizeCacheAccount(account)) return null
    if (typeof payload.key !== 'string') return null
    const raw = fromBase64(payload.key.replaceAll('-', '+').replaceAll('_', '/'))
    return raw && raw.length === 32 ? raw : null
  } catch {
    return null
  }
}

export function holdsDecryptedText(message: MailMessage): boolean {
  return Boolean(message.pgpArmor || message.pgpBlobId || message.security.encrypted) && message.security.decrypted
}

function stripBody(message: MailMessage): MailMessage {
  const meta: MailMessage = { ...message, subject: message.outerSubject ?? message.subject, textBody: '', bodyLoaded: false }
  delete meta.outerSubject
  delete meta.htmlBody
  delete meta.pgpArmor
  delete meta.decryptedAttachments
  return meta
}

function lockedMetadata(message: MailMessage): MailMessage {
  const meta: MailMessage = {
    ...stripBody(message),
    subject: message.outerSubject ?? message.subject,
    preview: LOCKED_PREVIEW,
    security: { encrypted: false, decrypted: false, signed: false, verified: false },
  }
  delete meta.outerSubject
  return meta
}

function bodyOf(message: MailMessage): BodyRecord | null {
  if (!message.bodyLoaded || !message.blobId) return null
  return {
    id: message.id,
    blobId: message.blobId,
    textBody: message.textBody,
    htmlBody: message.htmlBody,
    preview: message.preview,
    pgpArmor: message.pgpArmor,
    pgpBlobId: message.pgpBlobId,
    attachments: message.attachments,
    security: message.security,
  }
}

function isMessage(value: unknown): value is MailMessage {
  if (!value || typeof value !== 'object') return false
  const record = value as Partial<MailMessage>
  return (
    typeof record.id === 'string' &&
    isSafeId(record.id) &&
    typeof record.receivedAt === 'string' &&
    typeof record.subject === 'string' &&
    typeof record.unread === 'boolean' &&
    Boolean(record.from && typeof record.from === 'object') &&
    Array.isArray(record.to) &&
    Boolean(record.security && typeof record.security === 'object')
  )
}

export class MailCache implements SyncPersistence {
  private readonly db: CacheDb
  private keys: CacheKeys | null
  private readonly segments: Array<Map<string, MailMessage>>
  private readonly bodyIndex: Map<string, CacheBodyIndexEntry>
  private readonly nameMemo = new Map<string, string>()
  private readonly budget: number
  private closed = false
  private failures = 0
  private chain: Promise<unknown> = Promise.resolve()
  private snapshotMailboxes: JmapMailboxRecord[] = []
  readonly snapshot: SyncSnapshot | null

  constructor(input: { db: CacheDb; keys: CacheKeys; segments: Array<Map<string, MailMessage>>; bodyIndex: Map<string, CacheBodyIndexEntry>; snapshot: SyncSnapshot | null; budget: number }) {
    this.db = input.db
    this.keys = input.keys
    this.segments = input.segments
    this.bodyIndex = input.bodyIndex
    this.snapshot = input.snapshot
    this.budget = input.budget
  }

  get isOpen(): boolean {
    return !this.closed
  }

  get disabled(): boolean {
    return this.failures >= MAX_CACHE_FAILURES
  }

  get bodyBytes(): number {
    let total = 0
    for (const entry of this.bodyIndex.values()) total += entry.size
    return total
  }

  hasBody(id: string): boolean {
    return this.bodyIndex.has(id)
  }

  close(): void {
    if (this.closed) return
    this.closed = true
    this.keys = null
    for (const segment of this.segments) segment.clear()
    this.bodyIndex.clear()
    this.nameMemo.clear()
    this.db.close()
  }

  private requireKeys(): CacheKeys {
    if (this.closed || !this.keys) throw new CacheClosedError()
    return this.keys
  }

  async recordName(label: string): Promise<string> {
    const memo = this.nameMemo.get(label)
    if (memo) return memo
    const keys = this.requireKeys()
    const mac = await crypto.subtle.sign('HMAC', keys.names, encoder.encode(label))
    const name = base64url(new Uint8Array(mac).slice(0, 24))
    if (!this.closed) this.nameMemo.set(label, name)
    return name
  }

  private async seal(name: string, value: unknown): Promise<SealedRecord> {
    const keys = this.requireKeys()
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt(
      { name: 'AES-GCM', iv, additionalData: encoder.encode(`sesame-mail-cache/${CACHE_SCHEMA}/${name}`) },
      keys.aes,
      encoder.encode(JSON.stringify(value)),
    )
    return { iv, data: new Uint8Array(data) }
  }

  async unseal<T>(name: string, record: SealedRecord | undefined): Promise<T | null> {
    if (!record) return null
    const keys = this.requireKeys()
    try {
      const plain = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: record.iv as BufferSource, additionalData: encoder.encode(`sesame-mail-cache/${CACHE_SCHEMA}/${name}`) },
        keys.aes,
        record.data as BufferSource,
      )
      return JSON.parse(decoder.decode(plain)) as T
    } catch {
      return null
    }
  }

  write(input: Parameters<SyncPersistence['write']>[0]): Promise<void> {
    const run = this.chain.then(() => this.writeNow(input))
    this.chain = run.catch(() => undefined)
    return run
  }

  private async writeNow(input: Parameters<SyncPersistence['write']>[0]): Promise<void> {
    this.requireKeys()
    if (this.disabled) return
    const touched = new Set<number>()
    const bodyPuts = new Map<string, BodyRecord>()
    const bodyDeletes = new Set<string>()
    for (const message of input.upserts) {
      const index = segmentOf(message.id)
      touched.add(index)
      if (holdsDecryptedText(message)) {
        this.segments[index].set(message.id, lockedMetadata(message))
        continue
      }
      this.segments[index].set(message.id, stripBody(message))
      const body = bodyOf(message)
      if (body) {
        bodyPuts.set(message.id, body)
        bodyDeletes.delete(message.id)
        this.bodyIndex.set(message.id, { size: JSON.stringify(body).length * 2, at: Date.parse(message.receivedAt) || 0 })
      }
    }
    for (const id of input.removals) {
      const index = segmentOf(id)
      if (this.segments[index].delete(id)) touched.add(index)
      if (this.bodyIndex.delete(id)) bodyDeletes.add(id)
      bodyPuts.delete(id)
    }
    for (const [id, entry] of this.bodyIndex) {
      const meta = this.segments[segmentOf(id)].get(id)
      if (!meta) {
        this.bodyIndex.delete(id)
        bodyDeletes.add(id)
        bodyPuts.delete(id)
      } else if (!Number.isFinite(entry.at)) entry.at = 0
    }
    for (const id of this.evict()) {
      bodyDeletes.add(id)
      bodyPuts.delete(id)
    }
    const puts = new Map<string, SealedRecord>()
    for (const index of touched) {
      const name = await this.recordName(`segment:${index}`)
      puts.set(name, await this.seal(name, [...this.segments[index].values()]))
    }
    for (const [id, body] of bodyPuts) {
      const name = await this.recordName(`body:${id}`)
      puts.set(name, await this.seal(name, body))
    }
    const deletes: string[] = []
    for (const id of bodyDeletes) deletes.push(await this.recordName(`body:${id}`))
    const stateName = await this.recordName('state')
    const previous = this.snapshotMailboxes
    const state: StateRecord = {
      v: CACHE_SCHEMA,
      states: input.states,
      pages: input.pages,
      mailboxes: input.mailboxes ?? previous,
      bodies: [...this.bodyIndex].map(([id, entry]) => [id, entry.size, entry.at]),
    }
    puts.set(stateName, await this.seal(stateName, state))
    this.requireKeys()
    try {
      await this.db.commit(puts, deletes)
      this.snapshotMailboxes = state.mailboxes
      this.failures = 0
    } catch (err) {
      this.failures += 1
      throw err
    }
  }

  setMailboxesBaseline(mailboxes: JmapMailboxRecord[]): void {
    this.snapshotMailboxes = mailboxes
  }

  reload(): Promise<SyncSnapshot | null> {
    const run = this.chain.then(async () => {
      this.requireKeys()
      for (const segment of this.segments) segment.clear()
      this.bodyIndex.clear()
      const snapshot = await load(this, this.db, this.segments, this.bodyIndex)
      this.requireKeys()
      if (!snapshot) {
        for (const segment of this.segments) segment.clear()
        this.bodyIndex.clear()
        await this.db.clearMail()
      }
      this.setMailboxesBaseline(snapshot?.mailboxes ?? [])
      return snapshot
    })
    this.chain = run.catch(() => undefined)
    return run
  }

  private evict(): string[] {
    let total = this.bodyBytes
    if (total <= this.budget) return []
    const ordered = [...this.bodyIndex].sort((a, b) => a[1].at - b[1].at)
    const removed: string[] = []
    for (const [id, entry] of ordered) {
      if (total <= this.budget) break
      this.bodyIndex.delete(id)
      total -= entry.size
      removed.push(id)
    }
    return removed
  }

  async readBodies(messages: MailMessage[]): Promise<Map<string, Partial<MailMessage>>> {
    const out = new Map<string, Partial<MailMessage>>()
    const wanted = messages.filter((message) => this.bodyIndex.has(message.id) && message.blobId)
    if (!wanted.length || this.closed) return out
    const names = new Map<string, MailMessage>()
    for (const message of wanted) names.set(await this.recordName(`body:${message.id}`), message)
    const records = await this.db.read([...names.keys()])
    for (const [name, message] of names) {
      const body = await this.unseal<BodyRecord>(name, records.get(name))
      if (!body || body.id !== message.id || body.blobId !== message.blobId || typeof body.textBody !== 'string') {
        this.bodyIndex.delete(message.id)
        continue
      }
      out.set(message.id, {
        textBody: body.textBody,
        htmlBody: body.htmlBody,
        preview: body.preview,
        pgpArmor: body.pgpArmor,
        pgpBlobId: body.pgpBlobId,
        attachments: body.attachments,
        security: body.security,
        bodyLoaded: true,
      })
    }
    return out
  }
}

export interface OpenCacheInput {
  origin: string
  account: string
  key: OpenPGP.PrivateKey
  factory?: IDBFactory | null
  budget?: number
  openDb?: (name: string) => Promise<CacheDb>
}

export async function openMailCache(input: OpenCacheInput): Promise<MailCache | null> {
  const name = await cacheName(input.origin, input.account)
  let db: CacheDb
  try {
    db = input.openDb ? await input.openDb(name) : await openIndexedDb(name, input.factory ?? globalThis.indexedDB)
  } catch {
    return null
  }
  try {
    return await prepare(db, input)
  } catch {
    db.close()
    return null
  }
}

async function prepare(db: CacheDb, input: OpenCacheInput): Promise<MailCache> {
  const header = await db.readHeader()
  let raw: Uint8Array | null = null
  if (header && header.schema === CACHE_SCHEMA && typeof header.wrapped === 'string') raw = await unwrapKey(header.wrapped, input.account, input.key)
  let fresh = false
  if (!raw) {
    await db.clearRecords()
    raw = crypto.getRandomValues(new Uint8Array(32))
    await db.writeHeader({ schema: CACHE_SCHEMA, wrapped: await wrapKey(raw, input.account, input.key) })
    fresh = true
  }
  const keys = await deriveKeys(raw)
  raw.fill(0)
  const segments = Array.from({ length: SEGMENT_COUNT }, () => new Map<string, MailMessage>())
  const bodyIndex = new Map<string, CacheBodyIndexEntry>()
  const cache = new MailCache({ db, keys, segments, bodyIndex, snapshot: null, budget: input.budget ?? BODY_BUDGET_BYTES })
  if (fresh) return cache
  const snapshot = await load(cache, db, segments, bodyIndex)
  if (!snapshot) {
    for (const segment of segments) segment.clear()
    bodyIndex.clear()
    return new MailCache({ db, keys, segments, bodyIndex, snapshot: null, budget: input.budget ?? BODY_BUDGET_BYTES })
  }
  const loaded = new MailCache({ db, keys, segments, bodyIndex, snapshot, budget: input.budget ?? BODY_BUDGET_BYTES })
  loaded.setMailboxesBaseline(snapshot.mailboxes)
  return loaded
}

async function load(
  cache: MailCache,
  db: CacheDb,
  segments: Array<Map<string, MailMessage>>,
  bodyIndex: Map<string, CacheBodyIndexEntry>,
): Promise<SyncSnapshot | null> {
  const nameOf = (label: string) => cache.recordName(label)
  const stateName = await nameOf('state')
  const segmentNames: string[] = []
  for (let i = 0; i < SEGMENT_COUNT; i += 1) segmentNames.push(await nameOf(`segment:${i}`))
  const records = await db.read([stateName, ...segmentNames])
  if (!records.has(stateName)) return null
  const state = await cache.unseal<StateRecord>(stateName, records.get(stateName))
  if (!state || state.v !== CACHE_SCHEMA || !state.states || typeof state.states.email !== 'string' || !Array.isArray(state.bodies)) return null
  const messages: MailMessage[] = []
  for (let i = 0; i < SEGMENT_COUNT; i += 1) {
    const record = records.get(segmentNames[i])
    if (!record) continue
    const list = await cache.unseal<unknown[]>(segmentNames[i], record)
    if (!Array.isArray(list)) return null
    for (const item of list) {
      if (!isMessage(item) || segmentOf(item.id) !== i) return null
      segments[i].set(item.id, item)
      messages.push(item)
    }
  }
  for (const entry of state.bodies) {
    if (!Array.isArray(entry) || typeof entry[0] !== 'string' || typeof entry[1] !== 'number' || typeof entry[2] !== 'number') continue
    if (segments[segmentOf(entry[0])].has(entry[0])) bodyIndex.set(entry[0], { size: entry[1], at: entry[2] })
  }
  return {
    states: { email: state.states.email, mailbox: typeof state.states.mailbox === 'string' ? state.states.mailbox : '' },
    pages: state.pages && typeof state.pages === 'object' ? state.pages : {},
    mailboxes: Array.isArray(state.mailboxes) ? state.mailboxes : [],
    messages,
  }
}

function request<T>(req: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => reject(req.error ?? new Error('IndexedDB request failed.'))
  })
}

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve()
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB transaction failed.'))
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB transaction aborted.'))
  })
}

export function openIndexedDb(name: string, factory: IDBFactory | undefined): Promise<CacheDb> {
  if (!factory) return Promise.reject(new Error('IndexedDB is not available.'))
  return new Promise((resolve, reject) => {
    let settled = false
    const timer = setTimeout(() => {
      settled = true
      reject(new Error('IndexedDB did not open.'))
    }, OPEN_TIMEOUT_MS)
    let req: IDBOpenDBRequest
    try {
      req = factory.open(name, CACHE_SCHEMA)
    } catch (err) {
      clearTimeout(timer)
      reject(err)
      return
    }
    req.onupgradeneeded = () => {
      const db = req.result
      for (const store of Array.from(db.objectStoreNames)) db.deleteObjectStore(store)
      db.createObjectStore(META)
      db.createObjectStore(RECORDS)
    }
    req.onerror = () => {
      clearTimeout(timer)
      if (!settled) reject(req.error ?? new Error('IndexedDB did not open.'))
      settled = true
    }
    req.onsuccess = () => {
      clearTimeout(timer)
      const db = req.result
      if (settled) {
        db.close()
        return
      }
      settled = true
      db.onversionchange = () => db.close()
      resolve(indexedDbCache(db))
    }
  })
}

function indexedDbCache(db: IDBDatabase): CacheDb {
  return {
    async readHeader() {
      const tx = db.transaction(META, 'readonly')
      const value = (await request(tx.objectStore(META).get(HEADER_KEY))) as CacheHeader | undefined
      return value && typeof value === 'object' ? value : null
    },
    async writeHeader(header) {
      const tx = db.transaction(META, 'readwrite')
      tx.objectStore(META).put(header, HEADER_KEY)
      await done(tx)
    },
    async read(names) {
      const tx = db.transaction(RECORDS, 'readonly')
      const store = tx.objectStore(RECORDS)
      const values = await Promise.all(names.map((name) => request(store.get(name))))
      const out = new Map<string, SealedRecord>()
      names.forEach((name, i) => {
        const value = values[i] as { iv?: unknown; data?: unknown } | undefined
        if (value && value.iv instanceof Uint8Array && value.data instanceof Uint8Array) out.set(name, { iv: value.iv, data: value.data })
      })
      return out
    },
    async commit(puts, deletes) {
      const tx = db.transaction(RECORDS, 'readwrite')
      const store = tx.objectStore(RECORDS)
      for (const name of deletes) store.delete(name)
      for (const [name, record] of puts) store.put({ iv: record.iv, data: record.data }, name)
      await done(tx)
    },
    async clearRecords() {
      const tx = db.transaction([RECORDS, META], 'readwrite')
      tx.objectStore(RECORDS).clear()
      tx.objectStore(META).clear()
      await done(tx)
    },
    async clearMail() {
      const tx = db.transaction(RECORDS, 'readwrite')
      tx.objectStore(RECORDS).clear()
      await done(tx)
    },
    close() {
      db.close()
    },
  }
}

export async function deleteMailCache(origin: string, account: string, factory: IDBFactory | null | undefined = globalThis.indexedDB): Promise<void> {
  if (!factory) return
  const name = await cacheName(origin, account)
  await new Promise<void>((resolve) => {
    try {
      const req = factory.deleteDatabase(name)
      req.onsuccess = () => resolve()
      req.onerror = () => resolve()
      req.onblocked = () => resolve()
    } catch {
      resolve()
    }
  })
}

export interface WriterLock {
  release(): void
}

export function requestWriterLock(name: string, granted: () => void, locks: LockManager | undefined = globalThis.navigator?.locks): WriterLock {
  if (!locks) {
    queueMicrotask(granted)
    return { release() {} }
  }
  const controller = new AbortController()
  let releaseHeld: () => void = () => undefined
  const held = new Promise<void>((resolve) => {
    releaseHeld = resolve
  })
  locks
    .request(name, { mode: 'exclusive', signal: controller.signal }, async () => {
      if (controller.signal.aborted) return
      granted()
      await held
    })
    .catch(() => undefined)
  return {
    release() {
      controller.abort()
      releaseHeld()
    },
  }
}
