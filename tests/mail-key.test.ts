import type * as OpenPGP from 'openpgp'
import { describe, expect, it, vi } from 'vitest'
import type { MailAccountApi, SealedKeyBackup } from '../src/lib/accountApi'
import type { KeySession } from '../src/lib/keySession'
import { MailKey } from '../src/lib/mailKey.svelte'
import { NoticeCenter } from '../src/lib/notices.svelte'
import { SessionGuard } from '../src/lib/sessionGuard'

const FINGERPRINT = 'A1B2C3D4E5F60718293A4B5C6D7E8F9001122334'

vi.mock('../src/lib/pgp', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/lib/pgp')>()),
  generateLocalKeyPair: async () => ({ fingerprint: FINGERPRINT, privateKeyArmored: 'fictional private key', publicKeyArmored: 'fictional public key' }),
  unlockPrivateKey: async () => ({ getFingerprint: () => FINGERPRINT }) as unknown as OpenPGP.PrivateKey,
}))

function setUp(api: Partial<MailAccountApi>) {
  const guard = new SessionGuard()
  const notices = new NoticeCenter()
  const show = vi.spyOn(notices, 'show')
  const showError = vi.spyOn(notices, 'showError')
  const stored = new Map<string, string>()
  let account = 'mira@mail.example.test'
  const session = { phase: 'locked', key: null, stageSwitch: async () => undefined } as unknown as KeySession
  const key = new MailKey({
    api: () => (account ? (api as MailAccountApi) : null),
    session,
    account: () => account,
    storage: { getItem: (name) => stored.get(name) ?? null, setItem: (name, value) => void stored.set(name, value), removeItem: (name) => void stored.delete(name) },
    keepsKeyIn: () => 'browser',
    downloadFile: () => undefined,
    notices,
    guard,
    preview: false,
  })
  const signOut = (): void => {
    guard.invalidate()
    account = ''
    key.reset()
  }
  return { key, signOut, stored, show, showError }
}

function held<T>(value: T): { request: () => Promise<T>; release: () => void } {
  let release!: () => void
  const wait = new Promise<void>((resolve) => { release = resolve })
  return { request: () => wait.then(() => value), release }
}

function expectNothingKept(key: MailKey): void {
  expect([key.fingerprint, key.published, key.storedHere, key.backup, key.changingBackup, key.confirmBackupOff, key.addingBackup, key.replacing, key.useKeyFile]).toEqual(['', false, false, 'none', false, false, false, false, false])
}

describe('the mail key after sign out', () => {
  it('forgets everything about the key and the open settings', () => {
    const { key, signOut } = setUp({})
    key.setPublished(FINGERPRINT)
    Object.assign(key, { storedHere: true, backup: 'saved', confirmBackupOff: true, addingBackup: true, replacing: true, useKeyFile: true })
    signOut()
    expectNothingKept(key)
  })

  it('ignores a new key that finishes publishing late', async () => {
    const { request, release } = held(undefined)
    const publish = vi.fn(request)
    const { key, signOut, stored, show, showError } = setUp({ registerPublicKey: publish as unknown as MailAccountApi['registerPublicKey'] })
    const made = key.create('fictional lantern copper tide')
    await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce())
    signOut()
    release()
    expect(await made).toBe(false)
    expectNothingKept(key)
    expect(stored.size).toBe(0)
    expect(show).not.toHaveBeenCalled()
    expect(showError).not.toHaveBeenCalled()
  })

  it('ignores a backup that is removed late', async () => {
    const saved: SealedKeyBackup = { version: 1, fingerprint: FINGERPRINT, sealed: 'fictional sealed key', needsConfirmation: false }
    const { request, release } = held<SealedKeyBackup>({ version: 2, fingerprint: null, sealed: null, needsConfirmation: false })
    const { key, signOut, show, showError } = setUp({ getKeyBackup: async () => saved, removeKeyBackup: request })
    key.setPublished(FINGERPRINT)
    await key.loadBackup()
    expect(key.backup).toBe('saved')
    const removed = key.turnBackupOff()
    signOut()
    release()
    await removed
    expectNothingKept(key)
    expect(show).not.toHaveBeenCalled()
    expect(showError).not.toHaveBeenCalled()
  })
})
