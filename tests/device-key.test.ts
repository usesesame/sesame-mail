// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { deviceKeyName, forgetDeviceKey, hasDeviceKey, openDeviceKey, saveDeviceKey } from '../src/lib/deviceKey'

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
    removeItem: (key: string) => void items.delete(key),
  }
}

const ARMOR = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nfictional protected key for ada.device@mail.example.test\n-----END PGP PRIVATE KEY BLOCK-----'

describe('key kept on this device', () => {
  it('stores the key sealed with its passphrase and opens it only with that passphrase and account', async () => {
    const storage = memoryStorage()
    expect(await saveDeviceKey(storage, 'Ada.Device@mail.example.test', ARMOR, 'fictional device passphrase')).toBe(true)
    const [[name, value]] = [...storage.items]
    expect(name).toBe(await deviceKeyName('ada.device@mail.example.test'))
    for (const text of [name, value]) {
      expect(text).not.toContain('ada.device')
      expect(text).not.toContain('fictional protected key')
    }
    expect(await hasDeviceKey(storage, 'ada.device@mail.example.test')).toBe(true)
    expect(await openDeviceKey(storage, 'ada.device@mail.example.test', 'wrong fictional words')).toBeNull()
    expect(await openDeviceKey(storage, 'other@mail.example.test', 'fictional device passphrase')).toBeNull()
    expect(await openDeviceKey(storage, 'ada.device@mail.example.test', 'fictional device passphrase')).toBe(ARMOR)
  }, 20_000)

  it('refuses a stored copy moved from another account', async () => {
    const storage = memoryStorage()
    await saveDeviceKey(storage, 'grace@mail.example.test', ARMOR, 'fictional device passphrase')
    const sealed = storage.getItem(await deviceKeyName('grace@mail.example.test'))!
    storage.setItem(await deviceKeyName('ada@mail.example.test'), sealed)
    expect(await openDeviceKey(storage, 'ada@mail.example.test', 'fictional device passphrase')).toBeNull()
  }, 20_000)

  it('forgets the key and ignores an oversized entry', async () => {
    const storage = memoryStorage()
    await saveDeviceKey(storage, 'ada@mail.example.test', ARMOR, 'fictional device passphrase')
    await forgetDeviceKey(storage, 'ada@mail.example.test')
    expect(await hasDeviceKey(storage, 'ada@mail.example.test')).toBe(false)
    storage.setItem(await deviceKeyName('ada@mail.example.test'), 'x'.repeat(200_000))
    expect(await hasDeviceKey(storage, 'ada@mail.example.test')).toBe(false)
    expect(await saveDeviceKey(storage, 'ada@mail.example.test', 'x'.repeat(70_000), 'fictional device passphrase')).toBe(false)
  }, 20_000)
})
