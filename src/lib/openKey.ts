const DB_NAME = 'sesame-mail-open-key'
const STORE = 'keys'
const RECORD = 'current'

interface OpenKeyRecord {
  v: 1
  wrap: CryptoKey
  iv: Uint8Array<ArrayBuffer>
  sealed: ArrayBuffer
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
  private queue: Promise<unknown> = Promise.resolve()
  private readonly factory: () => IDBFactory | undefined

  constructor(factory: () => IDBFactory | undefined = () => globalThis.indexedDB) {
    this.factory = factory
  }

  get token(): number {
    return this.epoch
  }

  save(account: string, fingerprint: string, armoredKey: string): Promise<boolean> {
    const mine = this.epoch
    return this.enqueue(async () => {
      if (mine !== this.epoch) return false
      const wrap = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
      const iv = crypto.getRandomValues(new Uint8Array(12))
      const sealed = await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv, additionalData: boundTo(account, fingerprint) },
        wrap,
        new TextEncoder().encode(armoredKey),
      )
      if (mine !== this.epoch) return false
      const record: OpenKeyRecord = { v: 1, wrap, iv, sealed }
      await this.run('readwrite', (store) => store.put(record, RECORD))
      return true
    }, false)
  }

  load(account: string, fingerprint: string): Promise<string | null> {
    const mine = this.epoch
    return this.enqueue(async () => {
      const record = (await this.run('readonly', (store) => store.get(RECORD))) as OpenKeyRecord | undefined
      if (!record) return null
      try {
        const data = await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: record.iv, additionalData: boundTo(account, fingerprint) },
          record.wrap,
          record.sealed,
        )
        return mine === this.epoch ? new TextDecoder().decode(data) : null
      } catch {
        await this.run('readwrite', (store) => store.delete(RECORD))
        return null
      }
    }, null)
  }

  clear(): Promise<boolean> {
    this.epoch += 1
    return this.enqueue(async () => {
      await this.run('readwrite', (store) => store.delete(RECORD))
      return true
    }, false)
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
