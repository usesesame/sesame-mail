import { IDBFactory } from 'fake-indexeddb'
import { describe, expect, it } from 'vitest'
import { OpenKeyStore } from '../src/lib/openKey'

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
    expect(await new OpenKeyStore(() => factory).save(ACCOUNT, PRINT, KEY)).toBe(true)
    expect(await new OpenKeyStore(() => factory).load(ACCOUNT.toUpperCase(), 'a1b2c3d4e5f6')).toBe(KEY)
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
    await store.save(ACCOUNT, PRINT, KEY)
    expect(await store.load(account, print)).toBeNull()
    expect(await raw(factory)).toBeUndefined()
  })

  it('removes a damaged record', async () => {
    const factory = new IDBFactory()
    const store = new OpenKeyStore(() => factory)
    await store.save(ACCOUNT, PRINT, KEY)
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
    expect(await store.load(ACCOUNT, PRINT)).toBeNull()
    expect(await raw(factory)).toBeUndefined()
  })

  it('does not bring a key back when a clear follows a save or a load that has not finished', async () => {
    const factory = new IDBFactory()
    const store = new OpenKeyStore(() => factory)
    const saving = store.save(ACCOUNT, PRINT, KEY)
    await store.clear()
    expect(await saving).toBe(false)
    expect(await raw(factory)).toBeUndefined()
    await store.save(ACCOUNT, PRINT, KEY)
    const loading = store.load(ACCOUNT, PRINT)
    await store.clear()
    expect(await loading).toBeNull()
    expect(await raw(factory)).toBeUndefined()
  })

  it('reports a blocked browser store without failing', async () => {
    const store = new OpenKeyStore(() => undefined)
    expect(await store.save(ACCOUNT, PRINT, KEY)).toBe(false)
    expect(await store.load(ACCOUNT, PRINT)).toBeNull()
    expect(await store.clear()).toBe(false)
  })
})
