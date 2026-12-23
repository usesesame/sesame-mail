// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { MailAccountApi } from '../src/lib/accountApi'
import { openKeyBackup, passphraseProblem, sealKeyBackup } from '../src/lib/keyBackup'
import { generateLocalKeyPair, lockKey, unlockPrivateKey } from '../src/lib/pgp'

const ACCOUNT = 'ada@mail.example.test'
const PASS = 'fictional lantern copper tide'

describe('the sealed key backup', () => {
  it('opens only with the same passphrase, account and key, and uses Argon2 with 64 MiB', async () => {
    const pair = await generateLocalKeyPair('Ada', ACCOUNT, 'older fictional words')
    const locked = await lockKey(await unlockPrivateKey(pair.privateKeyArmored, 'older fictional words'), PASS)
    const sealed = await sealKeyBackup(locked, ACCOUNT, pair.fingerprint, PASS)
    expect(sealed).toContain('-----BEGIN PGP MESSAGE-----')
    const bytes = Buffer.from(sealed.split('\n').slice(1, -2).join('').replace(/=[A-Za-z0-9+/]{4}$/, '').replace(/\s/g, ''), 'base64')
    expect([bytes[0], bytes[2], bytes[4], bytes[21], bytes[22], bytes[23]]).toEqual([0xc3, 4, 4, 3, 4, 16])
    const opened = await openKeyBackup(sealed, ACCOUNT.toUpperCase(), pair.fingerprint.toLowerCase(), PASS)
    expect((await unlockPrivateKey(opened ?? '', PASS)).getFingerprint().toUpperCase()).toBe(pair.fingerprint)
    expect(await openKeyBackup(sealed, ACCOUNT, pair.fingerprint, `${PASS}.`)).toBeNull()
    expect(await openKeyBackup(sealed, 'eve@mail.example.test', pair.fingerprint, PASS)).toBeNull()
    expect(await openKeyBackup(sealed, ACCOUNT, 'F'.repeat(40), PASS)).toBeNull()
    expect(await openKeyBackup(sealed.replace(/.{8}\n/, 'AAAAAAAA\n'), ACCOUNT, pair.fingerprint, PASS)).toBeNull()
  })

  it.each(['', 'fictional tide', '                    ', 'aaaaaaaaaaaaaaaaaaaaaaaa', 'abcabcabcabcabcabcabc', 'passwordpassword1', 'ada.lovelace ada.lovelace', 'sesame password 1234567890', '1234567812345678', 'abcdefghabcdefgh', 'qwertyuiopasdfgh', '9876543210lkjhgfdsa', 'letmeinletmein12', 'garden4Kgarden4K'])('refuses the weak passphrase "%s"', async (weak) => {
    expect(passphraseProblem(weak, 'ada.lovelace@mail.example.test')).not.toBe('')
    await expect(sealKeyBackup('locked', 'ada.lovelace@mail.example.test', 'AB', weak)).rejects.toThrow()
  })

  it.each([PASS, 'correct horse battery staple', 'miela varle ezeras vejas', 'xK9#vT2!mQ7$wR4z'])('accepts "%s"', (strong) => {
    expect(passphraseProblem(strong, ACCOUNT)).toBe('')
  })

  it.each([null, {}, { version: -1, fingerprint: null, sealed: null }, { version: 1, sealed: null }, { version: 1, fingerprint: 4, sealed: null }])('refuses the malformed reply %j', async (reply) => {
    const api = new MailAccountApi('https://api.example.test', 'fictional', async () => new Response(JSON.stringify(reply), { status: 200 }))
    await expect(api.getKeyBackup()).rejects.toThrow('malformed')
  })
})
