import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { OpenKeyStore, TAB_RETURN_MS } from '../src/lib/openKey'

const ACCOUNT = 'ada.open@mail.example.test'
const PRINT = 'A1B2 C3D4 E5F6'
const KEY = 'fictional open key text'

function raw(factory: IDBFactory): Promise<Record<string, unknown> | undefined> {
  return new Promise((resolve, reject) => {
    const request = factory.open('sesame-mail-open-key', 1)
    request.onerror = () => reject(request.error)
    request.onupgradeneeded = () => request.result.createObjectStore('keys')
    request.onsuccess = () => {
      const read = request.result.transaction('keys').objectStore('keys').get('current')
      read.onsuccess = () => {
        request.result.close()
        resolve(read.result as Record<string, unknown> | undefined)
      }
    }
  })
}

describe('the key kept open in this browser', () => {
  it('returns the key to a later page, sealed by a browser key that cannot be exported', async () => {
    const factory = new IDBFactory()
    expect(await new OpenKeyStore(() => factory).save(ACCOUNT, PRINT, KEY, 'browser')).toBe(true)
    expect(await new OpenKeyStore(() => factory).load(ACCOUNT.toUpperCase(), 'a1b2c3d4e5f6', 'browser')).toBe(KEY)
    const record = await raw(factory)
    expect((record?.wrap as CryptoKey).extractable).toBe(false)
    await expect(crypto.subtle.exportKey('raw', record?.wrap as CryptoKey)).rejects.toThrow()
    expect(new TextDecoder().decode(record?.sealed as ArrayBuffer)).not.toContain('fictional')
  })

  it.each([
    ['another account', 'other@mail.example.test', PRINT],
    ['another published key', ACCOUNT, 'FFFF C3D4 E5F6'],
  ])('refuses and removes the key for %s', async (_name, account, print) => {
    const factory = new IDBFactory()
    const store = new OpenKeyStore(() => factory)
    await store.save(ACCOUNT, PRINT, KEY, 'browser')
    expect(await store.load(account, print, 'browser')).toBeNull()
    expect(await raw(factory)).toBeUndefined()
  })

  it('removes a damaged record', async () => {
    const factory = new IDBFactory()
    const store = new OpenKeyStore(() => factory)
    await store.save(ACCOUNT, PRINT, KEY, 'browser')
    const record = await raw(factory)
    new Uint8Array(record?.sealed as ArrayBuffer)[0] ^= 1
    await new Promise<void>((resolve) => {
      const request = factory.open('sesame-mail-open-key', 1)
      request.onsuccess = () => {
        const transaction = request.result.transaction('keys', 'readwrite')
        transaction.objectStore('keys').put(record, 'current')
        transaction.oncomplete = () => { request.result.close(); resolve() }
      }
    })
    expect(await store.load(ACCOUNT, PRINT, 'browser')).toBeNull()
    expect(await raw(factory)).toBeUndefined()
  })

  it('does not bring a key back when a clear follows a save or a load that has not finished', async () => {
    const factory = new IDBFactory()
    const store = new OpenKeyStore(() => factory)
    const saving = store.save(ACCOUNT, PRINT, KEY, 'browser')
    await store.clear()
    expect(await saving).toBe(false)
    expect(await raw(factory)).toBeUndefined()
    await store.save(ACCOUNT, PRINT, KEY, 'browser')
    const loading = store.load(ACCOUNT, PRINT, 'browser')
    await store.clear()
    expect(await loading).toBeNull()
    expect(await raw(factory)).toBeUndefined()
  })

  it('reports a blocked browser store without failing', async () => {
    const store = new OpenKeyStore(() => undefined)
    expect(await store.save(ACCOUNT, PRINT, KEY, 'browser')).toBe(false)
    expect(await store.load(ACCOUNT, PRINT, 'browser')).toBeNull()
    expect(await store.clear()).toBe(false)
  })
})

describe('the key kept open for one tab', () => {
  function tab(start: Record<string, string> = {}): Storage {
    const items = new Map(Object.entries(start))
    return {
      get length() { return items.size },
      clear: () => items.clear(),
      key: (index: number) => [...items.keys()][index] ?? null,
      getItem: (name: string) => items.get(name) ?? null,
      setItem: (name: string, value: string) => { items.set(name, value) },
      removeItem: (name: string) => { items.delete(name) },
    }
  }

  it('needs both the tab and the browser to give the key back', async () => {
    const factory = new IDBFactory()
    const mine = tab()
    expect(await new OpenKeyStore(() => factory, () => mine).save(ACCOUNT, PRINT, KEY, 'tab')).toBe(true)
    expect(await raw(factory)).toBeUndefined()
    expect(mine.getItem('sesame-mail.open-key')).not.toContain('fictional')
    expect(await new OpenKeyStore(() => factory, () => tab()).load(ACCOUNT, PRINT, 'tab')).toBeNull()
    expect(await new OpenKeyStore(() => factory, () => mine).load(ACCOUNT, PRINT, 'tab')).toBe(KEY)
    expect(await new OpenKeyStore(() => new IDBFactory(), () => mine).load(ACCOUNT, PRINT, 'tab')).toBeNull()
    expect(mine.length).toBe(0)
  })

  it('keeps two tabs apart until mail is locked, which ends both', async () => {
    const factory = new IDBFactory()
    const [one, two] = [tab(), tab()]
    const first = new OpenKeyStore(() => factory, () => one)
    const second = new OpenKeyStore(() => factory, () => two)
    await first.save(ACCOUNT, PRINT, KEY, 'tab')
    await second.save(ACCOUNT, PRINT, KEY, 'tab')
    expect(await first.load(ACCOUNT, PRINT, 'tab')).toBe(KEY)
    expect(await second.load(ACCOUNT, PRINT, 'tab')).toBe(KEY)
    await first.clear()
    expect(one.length).toBe(0)
    expect(await second.load(ACCOUNT, PRINT, 'tab')).toBeNull()
  })

  it.each([
    ['a quick reload', TAB_RETURN_MS, true],
    ['a tab reopened later', TAB_RETURN_MS + 1, false],
    ['a clock moved back', -TAB_RETURN_MS - 1, false],
  ])('after %s', async (_name, away, open) => {
    const factory = new IDBFactory()
    const mine = tab()
    let now = 1_000_000_000
    const page = () => new OpenKeyStore(() => factory, () => mine, () => now)
    const first = page()
    await first.save(ACCOUNT, PRINT, KEY, 'tab')
    now += TAB_RETURN_MS * 10
    first.stillOpen()
    now += away
    const next = page()
    next.stillOpen()
    expect(await next.load(ACCOUNT, PRINT, 'tab')).toBe(open ? KEY : null)
    now += TAB_RETURN_MS * 10
    next.stillOpen()
    expect(await page().load(ACCOUNT, PRINT, 'tab')).toBe(open ? KEY : null)
    expect(mine.length).toBe(open ? 1 : 0)
  })

  it('refuses an old copy even when the browser shut down without telling the page', async () => {
    const factory = new IDBFactory()
    const mine = tab()
    let now = 1_000_000_000
    await new OpenKeyStore(() => factory, () => mine, () => now).save(ACCOUNT, PRINT, KEY, 'tab')
    now += TAB_RETURN_MS + 1
    expect(await new OpenKeyStore(() => factory, () => mine, () => now).load(ACCOUNT, PRINT, 'tab')).toBeNull()
    expect(mine.length).toBe(0)
  })

  it('refuses a copy that does not say when it was last open', async () => {
    const factory = new IDBFactory()
    const mine = tab()
    await new OpenKeyStore(() => factory, () => mine).save(ACCOUNT, PRINT, KEY, 'tab')
    const copy = JSON.parse(mine.getItem('sesame-mail.open-key') ?? '{}') as Record<string, unknown>
    delete copy.seenAt
    mine.setItem('sesame-mail.open-key', JSON.stringify(copy))
    expect(await new OpenKeyStore(() => factory, () => mine).load(ACCOUNT, PRINT, 'tab')).toBeNull()
  })

  it.each(['tab', 'browser'] as const)('keeps nothing when a clear arrives while the %s copy is being written', async (keep) => {
    const factory = new IDBFactory()
    const mine = tab()
    let clearing: Promise<boolean> | undefined
    const store: OpenKeyStore = new OpenKeyStore(() => {
      clearing ??= store.clear()
      return factory
    }, () => mine)
    await store.save(ACCOUNT, PRINT, KEY, keep)
    expect(await clearing).toBe(true)
    expect(mine.length).toBe(0)
    expect(await raw(factory)).toBeUndefined()
  })

  it.each(['not json', '{}', '{"id":"../current","sealed":"00"}', '{"id":"0123456789abcdef0123456789abcdef","sealed":"zz"}'])('ignores a damaged tab copy: %s', async (text) => {
    const factory = new IDBFactory()
    const store = new OpenKeyStore(() => factory, () => tab({ 'sesame-mail.open-key': text }))
    expect(await store.load(ACCOUNT, PRINT, 'tab')).toBeNull()
  })

  it('leaves nothing in the tab when a clear follows a save', async () => {
    const factory = new IDBFactory()
    const mine = tab()
    const store = new OpenKeyStore(() => factory, () => mine)
    const saving = store.save(ACCOUNT, PRINT, KEY, 'tab')
    await store.clear()
    expect(await saving).toBe(false)
    expect(mine.length).toBe(0)
  })
})
