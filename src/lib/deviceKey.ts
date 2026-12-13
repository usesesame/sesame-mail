import { decryptWithPassphrase, encryptWithPassphrase } from './pgp'

export const MAX_DEVICE_KEY_BYTES = 64 * 1024
const PREFIX = 'sesame-mail:device-key:'

export type DeviceKeyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>

function normalize(account: string): string {
  return account.trim().toLowerCase()
}

export async function deviceKeyName(account: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(`sesame-mail-device-key\n${normalize(account)}`))
  return PREFIX + Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')
}

function read(storage: DeviceKeyStorage, name: string): string | null {
  try {
    const value = storage.getItem(name)
    return value && value.length <= MAX_DEVICE_KEY_BYTES * 2 ? value : null
  } catch {
    return null
  }
}

export async function hasDeviceKey(storage: DeviceKeyStorage, account: string): Promise<boolean> {
  if (!account) return false
  return read(storage, await deviceKeyName(account)) !== null
}

export async function saveDeviceKey(storage: DeviceKeyStorage, account: string, armoredPrivateKey: string, passphrase: string): Promise<boolean> {
  if (!account || armoredPrivateKey.length > MAX_DEVICE_KEY_BYTES) return false
  const sealed = await encryptWithPassphrase(JSON.stringify({ v: 1, account: normalize(account), key: armoredPrivateKey }), passphrase)
  try {
    storage.setItem(await deviceKeyName(account), sealed)
    return true
  } catch {
    return false
  }
}

export async function openDeviceKey(storage: DeviceKeyStorage, account: string, passphrase: string): Promise<string | null> {
  if (!account) return null
  const sealed = read(storage, await deviceKeyName(account))
  if (!sealed) return null
  try {
    const payload = JSON.parse(await decryptWithPassphrase(sealed, passphrase)) as { v?: unknown; account?: unknown; key?: unknown }
    if (payload.v !== 1 || payload.account !== normalize(account) || typeof payload.key !== 'string') return null
    return payload.key
  } catch {
    return null
  }
}

export async function forgetDeviceKey(storage: DeviceKeyStorage, account: string): Promise<void> {
  if (!account) return
  try {
    storage.removeItem(await deviceKeyName(account))
  } catch {
    return
  }
}
