const DB_NAME = 'sesame-mail-open-key'
const STORE = 'keys'
const RECORD = 'current'

const TAB_ITEM = 'sesame-mail.open-key'
const TAB_ID = /^[0-9a-f]{32}$/

export const TAB_RETURN_MS = 2 * 60 * 1000
export const TAB_SEEN_EVERY_MS = 30 * 1000

export type KeepKey = 'browser' | 'tab'

interface OpenKeyRecord {
  v: 1
  wrap: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  sealed?: ArrayBuffer
}

interface TabCopy {
  id: string
  sealed: string
  seenAt: number
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function fromHex(text: string): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(Math.floor(text.length / 2))
  for (let i = 0; i < bytes.length; i += 1) bytes[i] = Number.parseInt(text.slice(i * 2, i * 2 + 2), 16)
  return bytes
}

function finished<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result)
    request.onerror = () => reject(request.error ?? new Error('The key store failed.'))
  })
}

function openDb(factory: IDBFactory): Promise<IDBDatabase> {
  const request = factory.open(DB_NAME, 1)
  request.onupgradeneeded = () => request.result.createObjectStore(STORE)
  return finished(request)
}

function boundTo(account: string, fingerprint: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(`sesame-mail-open-key\n${account.trim().toLowerCase()}\n${fingerprint.replace(/\s+/g, '').toUpperCase()}`)
}

export class OpenKeyStore {
  private epoch = 0
  private held = ''
  private queue: Promise<unknown> = Promise.resolve()
  private readonly factory: () => IDBFactory | undefined
  private readonly tab: () => Storage | undefined
  private readonly now: () => number

  constructor(
    factory: () => IDBFactory | undefined = () => globalThis.indexedDB,
    tab: () => Storage | undefined = () => globalThis.sessionStorage,
    now: () => number = () => Date.now(),
  ) {
    this.factory = factory
    this.tab = tab
    this.now = now
  }

  get token(): number {
    return this.epoch
  }

  save(account: string, fingerprint: string, armoredKey: string, keep: KeepKey): Promise<boolean> {
    const mine = this.epoch
    return this.enqueue(async () => {
      if (mine !== this.epoch) return false
      const tab = keep === 'tab' ? this.tab() : undefined
      if (keep === 'tab' && !tab) return false
      const wrap = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const sealed = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: boundTo(account, fingerprint) },
        wrap,
        new TextEncoder().encode(armoredKey),
      )
      if (mine !== this.epoch) return false
      if (tab) {
        const id = toHex(crypto.getRandomValues(new Uint8Array(16)))
        await this.put(`tab:${id}`, { v: 1, wrap, iv })
        if (mine !== this.epoch) return false
        this.forgetTab()
        this.writeTab({ id, sealed: toHex(new Uint8Array(sealed)), seenAt: this.now() })
        this.held = id
        return true
      }
      await this.put(RECORD, { v: 1, wrap, iv, sealed })
      return true
    }, false)
  }

  load(account: string, fingerprint: string, keep: KeepKey): Promise<string | null> {
    const mine = this.epoch
    return this.enqueue(async () => {
      const tab = keep === 'tab' ? this.readTab() : null
      if (keep === 'tab' && !tab) return null
      const name = tab ? `tab:${tab.id}` : RECORD
      try {
        if (tab && Math.abs(this.now() - tab.seenAt) > TAB_RETURN_MS) throw new Error('The tab was closed.')
        const record = (await this.run('readonly', (store) => store.get(name))) as OpenKeyRecord | undefined
        const sealed = tab ? fromHex(tab.sealed) : record?.sealed
        if (!record || !sealed) throw new Error('No key is kept.')
        const data = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: record.iv, additionalData: boundTo(account, fingerprint) },
          record.wrap,
          sealed,
        )
        if (mine !== this.epoch) return null
        if (tab) {
          this.held = tab.id
          this.writeTab({ ...tab, seenAt: this.now() })
        }
        return new TextDecoder().decode(data)
      } catch {
        if (tab) this.removeTab()
        await this.run('readwrite', (store) => store.delete(name))
        return null
      }
    }, null)
  }

  stillOpen(): void {
    const tab = this.readTab()
    if (!tab || tab.id !== this.held) return
    try {
      this.writeTab({ ...tab, seenAt: this.now() })
    } catch {
      return
    }
  }

  clear(): Promise<boolean> {
    this.epoch += 1
    this.held = ''
    this.removeTab()
    return this.enqueue(async () => {
      this.removeTab()
      await this.run('readwrite', (store) => store.clear())
      return true
    }, false)
  }

  private put(name: string, record: OpenKeyRecord): Promise<unknown> {
    return this.run('readwrite', (store) => store.put(record, name))
  }

  private forgetTab(): void {
    const old = this.readTab()
    if (old) void this.run('readwrite', (store) => store.delete(`tab:${old.id}`)).catch(() => undefined)
  }

  private readTab(): TabCopy | null {
    try {
      const value = JSON.parse(this.tab()?.getItem(TAB_ITEM) ?? 'null') as Partial<TabCopy> | null
      if (!value || typeof value.id !== 'string' || !TAB_ID.test(value.id) || typeof value.sealed !== 'string') return null
      if (typeof value.seenAt !== 'number') return null
      return { id: value.id, sealed: value.sealed, seenAt: value.seenAt }
    } catch {
      return null
    }
  }

  private writeTab(copy: TabCopy): void {
    this.tab()?.setItem(TAB_ITEM, JSON.stringify(copy))
  }

  private removeTab(): void {
    try {
      this.tab()?.removeItem(TAB_ITEM)
    } catch {
      return
    }
  }

  private enqueue<T>(work: () => Promise<T>, fallback: T): Promise<T> {
    const result = this.queue.then(work).catch(() => fallback)
    this.queue = result
    return result
  }

  private async run<T>(mode: IDBTransactionMode, act: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const factory = this.factory()
    if (!factory) throw new Error('The key store is not available.')
    const db = await openDb(factory)
    try {
      const transaction = db.transaction(STORE, mode)
      const done = new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve()
        transaction.onabort = () => reject(transaction.error ?? new Error('The key store failed.'))
      })
      const [value] = await Promise.all([finished(act(transaction.objectStore(STORE))), done])
      return value
    } finally {
      db.close()
    }
  }
}
