// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { MAX_KEY_FILE_BYTES, readKeyFile } from '../src/lib/keyFile'
import { exportOpenKey, generateLocalKeyPair, importOpenKey, unlockPrivateKey } from '../src/lib/pgp'

const BLOCK = '-----BEGIN PGP PRIVATE KEY BLOCK-----\n\nfictional\n-----END PGP PRIVATE KEY BLOCK-----'
const file = (text: string, size = text.length) => ({ size, text: async () => text })

describe('choosing a key file', () => {
  it('takes the private key out of the file', async () => {
    expect(await readKeyFile(file(`Saved from Sesame\r\n${BLOCK}\r\n`))).toBe(BLOCK)
  })

  it.each([
    ['a public key', file('-----BEGIN PGP PUBLIC KEY BLOCK-----\nx\n-----END PGP PUBLIC KEY BLOCK-----'), "That's your public key."],
    ['another file', file('shopping list'), "That isn't a private key."],
    ['half a key', file(BLOCK.slice(0, 50)), "That isn't a private key."],
    ['a large file', file(BLOCK, MAX_KEY_FILE_BYTES + 1), 'too large'],
    ['an unreadable file', { size: 10, text: () => Promise.reject(new Error('gone')) }, "couldn't be read"],
  ])('explains %s', async (_name, input, reason) => {
    await expect(readKeyFile(input)).rejects.toThrow(reason)
  })
})

describe('the open key format', () => {
  it('survives a reload and refuses a key that is still locked', async () => {
    const pair = await generateLocalKeyPair('Ada', 'ada@mail.example.test', 'fictional passphrase 12')
    const key = await unlockPrivateKey(pair.privateKeyArmored, 'fictional passphrase 12')
    const again = await importOpenKey(exportOpenKey(key))
    expect(again.isDecrypted()).toBe(true)
    expect(again.getFingerprint()).toBe(key.getFingerprint())
    await expect(importOpenKey(pair.privateKeyArmored)).rejects.toThrow('still locked')
  })
})
