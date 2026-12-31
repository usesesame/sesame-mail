import type * as OpenPGP from 'openpgp'
import type { MailAccountApi, SealedKeyBackup } from './accountApi'
import { forgetDeviceKey, hasDeviceKey, openDeviceKey, saveDeviceKey, type DeviceKeyStorage } from './deviceKey'
import { backupMatches, openKeyBackup, sealKeyBackup, type KeyBackupState } from './keyBackup'
import type { PinStoreState } from './keyPins'
import { KEY_NOT_PUBLISHED_MESSAGE, MAILBOX_NOT_READY_MESSAGE, normalizeFingerprint, type KeySession } from './keySession'
import type { NoticeCenter } from './notices.svelte'
import { OpenKeyStore, type KeepKey } from './openKey'
import { exportOpenKey, formatFingerprint, generateLocalKeyPair, importOpenKey, lockKey, unlockPrivateKey } from './pgp'
import type { SessionGuard } from './sessionGuard'

export const BACKUP_NOT_SAVED_MESSAGE = "Your key works here, but it isn't saved for other devices yet. Turn that on in Settings under Encryption."
const NEW_KEY_NOT_UNLOCKED_MESSAGE = "Your new key is ready but couldn't be unlocked here. Enter its passphrase to try again."
const KEPT_KEY_CHANGED_MESSAGE = 'The kept key changed.'
const ACCOUNT_KEY_UNCHECKED_MESSAGE = "That passphrase doesn't open the key in this browser, and we couldn't check your account. Try again later."
const KEY_REPLACED_MESSAGE = 'Your key was replaced on another device. Enter the passphrase you chose there.'
const NEW_KEY_HELD_BACK_MESSAGE = 'Your key was replaced on another device.'
const KEY_FILE_NAME = 'sesame-mail-private-key.asc'

export interface MailKeyDeps {
  api: () => MailAccountApi | null
  session: KeySession
  account: () => string
  storage: DeviceKeyStorage | null
  keepsKeyIn: () => KeepKey
  downloadFile: (content: string, filename: string, mimeType: string) => void
  notices: NoticeCenter
  guard: SessionGuard
  preview: boolean
}

function unlockProblem(err: unknown): string {
  const message = err instanceof Error ? err.message : ''
  if (/incorrect key passphrase/i.test(message)) return 'Wrong passphrase.'
  if (/passphrase-protected/i.test(message)) return "This key file has no passphrase, so Sesame can't use it. Choose the file you downloaded from Sesame."
  if (/misformed|armor|packet|parsing|openpgp/i.test(message)) return 'This key file is damaged. Try another copy.'
  return message || "Your key couldn't be unlocked. Try again."
}

export class MailKey {
  fingerprint = $state('')
  published = $state(false)
  unlocked = $state.raw<OpenPGP.PrivateKey | null>(null)
  storedHere = $state(false)
  useKeyFile = $state(false)
  replacing = $state(false)
  backup = $state<KeyBackupState>('none')
  addingBackup = $state(false)
  confirmBackupOff = $state(false)
  changingBackup = $state(false)
  pinState = $state<PinStoreState | 'none'>('none')
  pinCarry = $state(false)
  pinCopyHeld = $state(false)
  confirmPinReset = $state(false)
  private reopening = $state(false)
  private sealedBackup = $state.raw<SealedKeyBackup | null>(null)

  readonly hasLockedCopy = $derived(this.storedHere || this.backup === 'saved')
  readonly passphraseIsEnough = $derived(this.hasLockedCopy && !this.useKeyFile)
  readonly backupHeldBack = $derived(this.backup === 'saved' && this.sealedBackup?.needsConfirmation === true)
  readonly confirmFirst = $derived(this.backupHeldBack && !this.storedHere && !this.useKeyFile)
  readonly finding = $derived(this.reopening || (this.backup === 'loading' && !this.storedHere))

  private readonly openKeys = new OpenKeyStore()
  private readonly deps: MailKeyDeps

  constructor(deps: MailKeyDeps, fingerprint = '') {
    this.deps = deps
    this.fingerprint = fingerprint
  }

  get account(): string {
    return this.deps.account()
  }

  sync(): void {
    const { session } = this.deps
    this.unlocked = session.phase === 'open' ? session.key : null
    this.pinState = session.pinState
    this.pinCarry = session.carryPending
    this.pinCopyHeld = session.holdsCopy
    this.confirmPinReset = false
  }

  eraseCopies(): Promise<unknown> {
    const { storage } = this.deps
    const account = this.account
    return Promise.all([account && storage ? forgetDeviceKey(storage, account) : undefined, this.openKeys.clear()])
  }

  reset(): void {
    this.fingerprint = ''
    this.published = false
    this.storedHere = false
    this.backup = 'none'
    this.sealedBackup = null
    this.useKeyFile = false
    this.addingBackup = false
    this.confirmBackupOff = false
    this.changingBackup = false
    this.reopening = false
    this.replacing = false
  }

  setPublished(fingerprint: string): void {
    this.fingerprint = formatFingerprint(fingerprint)
    this.published = true
  }

  async fetchPublished(): Promise<string | null> {
    const { guard } = this.deps
    const api = this.deps.api()
    if (!api) throw new Error(MAILBOX_NOT_READY_MESSAGE)
    const gen = guard.snapshot()
    const fingerprint = (await api.getMailbox()).pgpFingerprint ?? null
    if (fingerprint && guard.isCurrent(gen) && api === this.deps.api()) this.setPublished(fingerprint)
    return fingerprint
  }

  async activate(unlocked: OpenPGP.PrivateKey, account: string): Promise<'open' | 'superseded' | 'failed'> {
    const { session, notices, guard } = this.deps
    const gen = guard.snapshot()
    try {
      return await session.activate(unlocked, { account })
    } catch (err) {
      if (!guard.isCurrent(gen)) return 'superseded'
      notices.showError(err instanceof Error ? err.message : 'Your key could not be unlocked.')
      return 'failed'
    }
  }

  lock(): Promise<boolean> {
    void this.openKeys.clear()
    return this.deps.session.lock()
  }

  retryPins(): Promise<void> {
    return this.changePins(() => this.deps.session.retry(), 'Saved keys could not be moved.')
  }

  startPinsOver(): Promise<void> {
    this.confirmPinReset = false
    return this.changePins(() => this.deps.session.startOver(), 'Saved keys could not be reset.')
  }

  useServerPins(): Promise<void> {
    this.confirmPinReset = false
    return this.changePins(() => this.deps.session.acceptServerCopy(), 'Saved keys could not be loaded.')
  }

  private async changePins(change: () => Promise<void>, problem: string): Promise<void> {
    const { notices, guard } = this.deps
    const gen = guard.snapshot()
    try {
      await change()
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(err instanceof Error ? err.message : problem)
    }
  }

  private async makeKey(account: string, passphrase: string, gen: number) {
    const pair = await generateLocalKeyPair('Sesame Mail', account, passphrase)
    const unlocked = await unlockPrivateKey(pair.privateKeyArmored, passphrase)
    if (!this.deps.guard.isCurrent(gen)) return null
    this.deps.downloadFile(pair.privateKeyArmored, KEY_FILE_NAME, 'application/pgp-keys')
    return { pair, unlocked }
  }

  async createFirst(api: MailAccountApi, account: string, passphrase: string): Promise<boolean> {
    const { guard } = this.deps
    const gen = guard.snapshot()
    const made = await this.makeKey(account, passphrase, gen)
    if (!made) return false
    const { pair, unlocked } = made
    await api.registerPublicKey(pair.publicKeyArmored)
    if (!guard.isCurrent(gen)) return false
    this.setPublished(pair.fingerprint)
    void this.activate(unlocked, account).then((result) => {
      if (result === 'open') this.keepOpen(unlocked, account)
    })
    await this.keepLocked(account, pair.privateKeyArmored, passphrase, gen)
    if (!guard.isCurrent(gen)) return false
    return this.saveBackup(account, pair.privateKeyArmored, passphrase)
  }

  async create(passphrase: string): Promise<boolean> {
    const { session, notices, guard } = this.deps
    const gen = guard.snapshot()
    const account = this.account
    if (!account) {
      notices.showError(MAILBOX_NOT_READY_MESSAGE)
      return false
    }
    try {
      const made = await this.makeKey(account, passphrase, gen)
      if (!made) return false
      const { pair, unlocked } = made
      const api = this.deps.api()
      if (api) {
        await session.stageSwitch(unlocked)
        if (!guard.isCurrent(gen)) return false
        await api.registerPublicKey(pair.publicKeyArmored)
        if (!guard.isCurrent(gen)) return false
        this.setPublished(pair.fingerprint)
        await this.openKeys.clear()
        await this.keepLocked(account, pair.privateKeyArmored, passphrase, gen)
        if (!guard.isCurrent(gen)) return false
        const result = await this.activate(unlocked, account)
        if (!guard.isCurrent(gen)) return false
        const backedUp = await this.saveBackup(account, pair.privateKeyArmored, passphrase)
        if (!guard.isCurrent(gen)) return false
        this.replacing = false
        if (result === 'failed') {
          await session.lock()
          await session.stageSwitch(unlocked)
          if (guard.isCurrent(gen)) notices.showError(backedUp ? NEW_KEY_NOT_UNLOCKED_MESSAGE : `${NEW_KEY_NOT_UNLOCKED_MESSAGE} It isn't saved for other devices yet.`)
          return true
        }
        if (result === 'open') {
          this.keepOpen(unlocked, account)
          if (backedUp) notices.show('Your key is ready. Keep the downloaded file somewhere safe.')
          else notices.showError(BACKUP_NOT_SAVED_MESSAGE)
        }
      } else {
        this.fingerprint = formatFingerprint(pair.fingerprint)
        this.replacing = false
        void this.activate(unlocked, account)
        notices.show('Your key is ready. This preview does not publish it.')
      }
      return true
    } catch (err) {
      if (!guard.isCurrent(gen)) return false
      notices.showError(err instanceof Error ? err.message : 'Your key could not be made. Try again.')
      return false
    }
  }

  async refreshStoredHere(): Promise<void> {
    const { storage, guard } = this.deps
    const account = this.account
    const gen = guard.snapshot()
    const stored = storage ? await hasDeviceKey(storage, account) : false
    if (guard.isCurrent(gen) && account === this.account) this.storedHere = stored
  }

  private showBackup(backup: SealedKeyBackup): void {
    this.sealedBackup = backup
    this.backup = backupMatches(backup, this.fingerprint) ? 'saved' : 'missing'
  }

  async loadBackup(): Promise<void> {
    const { guard } = this.deps
    const api = this.deps.api()
    if (!api) return
    const gen = guard.snapshot()
    this.backup = 'loading'
    try {
      const backup = await api.getKeyBackup()
      if (guard.isCurrent(gen) && this.backup === 'loading') this.showBackup(backup)
    } catch {
      if (guard.isCurrent(gen) && this.backup === 'loading') this.backup = 'failed'
    }
  }

  private async saveBackup(account: string, lockedKey: string, passphrase: string): Promise<boolean> {
    const { guard } = this.deps
    const api = this.deps.api()
    if (!api) return false
    const gen = guard.snapshot()
    const fingerprint = normalizeFingerprint(this.fingerprint)
    this.backup = 'missing'
    try {
      const sealed = await sealKeyBackup(lockedKey, account, fingerprint, passphrase)
      if (!guard.isCurrent(gen)) return false
      const { version } = await api.getKeyBackup()
      if (!guard.isCurrent(gen)) return false
      const saved = await api.putKeyBackup(version, fingerprint, sealed)
      if (!guard.isCurrent(gen)) return false
      this.showBackup(saved)
      return backupMatches(saved, fingerprint)
    } catch {
      return false
    }
  }

  async turnBackupOn(passphrase: string): Promise<boolean> {
    const { session, notices, guard } = this.deps
    const key = this.unlocked
    const account = this.account
    const gen = guard.snapshot()
    if (!key) {
      notices.showError('Unlock your mail first.')
      return false
    }
    const locked = await lockKey(key, passphrase).catch(() => '')
    if (!guard.isCurrent(gen)) return false
    if (!locked || session.key !== key || !(await this.saveBackup(account, locked, passphrase))) {
      if (guard.isCurrent(gen)) notices.showError("That didn't save. Try again.")
      return false
    }
    await this.keepLocked(account, locked, passphrase, gen)
    if (!guard.isCurrent(gen)) return false
    this.addingBackup = false
    notices.show('Saved. This passphrase now opens your mail on any device. Your downloaded key file keeps its old one.')
    return true
  }

  async turnBackupOff(): Promise<void> {
    const { notices, guard } = this.deps
    const api = this.deps.api()
    if (!api || !this.sealedBackup || this.changingBackup) return
    const gen = guard.snapshot()
    this.changingBackup = true
    try {
      const removed = await api.removeKeyBackup(this.sealedBackup.version)
      if (!guard.isCurrent(gen)) return
      this.showBackup(removed)
      this.confirmBackupOff = false
      notices.show('Removed from your account.')
    } catch {
      if (!guard.isCurrent(gen)) return
      notices.showError("That didn't work. Try again.")
      void this.loadBackup()
    } finally {
      if (guard.isCurrent(gen)) this.changingBackup = false
    }
  }

  private keepOpen(key: OpenPGP.PrivateKey, account: string): void {
    const { preview, session, keepsKeyIn } = this.deps
    if (preview || session.key !== key) return
    void this.openKeys.save(account, key.getFingerprint(), exportOpenKey(key), keepsKeyIn())
  }

  private async keepLocked(account: string, armored: string, passphrase: string, gen: number): Promise<void> {
    const { storage, guard } = this.deps
    if (!storage) return
    const saved = await saveDeviceKey(storage, account, armored, passphrase).catch(() => false)
    if (!guard.isCurrent(gen)) {
      if (this.account !== account) await forgetDeviceKey(storage, account)
      return
    }
    this.storedHere = saved
  }

  stillOpen(): void {
    this.openKeys.stillOpen()
  }

  moveOpenCopy(): void {
    void this.openKeys.clear()
    if (this.unlocked) this.keepOpen(this.unlocked, this.account)
  }

  async reopen(account: string): Promise<void> {
    const { session, guard, keepsKeyIn } = this.deps
    if (!this.published) {
      void this.openKeys.clear()
      return
    }
    const gen = guard.snapshot()
    const token = this.openKeys.token
    const untouched = (): boolean => guard.isCurrent(gen) && token === this.openKeys.token && session.phase === 'locked'
    this.reopening = true
    try {
      const armored = await this.openKeys.load(account, this.fingerprint, keepsKeyIn())
      if (!armored || !untouched()) return
      const key = await importOpenKey(armored)
      if (!untouched()) return
      if (normalizeFingerprint(key.getFingerprint()) !== normalizeFingerprint(this.fingerprint)) throw new Error(KEPT_KEY_CHANGED_MESSAGE)
      await session.activate(key, { account })
    } catch (err) {
      if (guard.isCurrent(gen) && token === this.openKeys.token && err instanceof Error && [KEPT_KEY_CHANGED_MESSAGE, KEY_NOT_PUBLISHED_MESSAGE].includes(err.message)) void this.openKeys.clear()
    } finally {
      if (guard.isCurrent(gen)) this.reopening = false
    }
  }

  private async isPublishedKey(armored: string, passphrase: string): Promise<boolean> {
    const key = await unlockPrivateKey(armored, passphrase)
    return !this.fingerprint || normalizeFingerprint(key.getFingerprint()) === normalizeFingerprint(this.fingerprint)
  }

  async unlock(armored: string | null, passphrase: string): Promise<string> {
    const { session, storage, notices, guard } = this.deps
    const gen = guard.snapshot()
    const account = this.account
    try {
      let locked = armored
      let keepLocked = armored !== null
      if (locked === null) {
        const onDevice = storage ? await openDeviceKey(storage, account, passphrase) : null
        if (!guard.isCurrent(gen)) return ''
        const replaced = onDevice !== null && !(await this.isPublishedKey(onDevice, passphrase))
        if (!guard.isCurrent(gen)) return ''
        if (replaced && this.backupHeldBack) return NEW_KEY_HELD_BACK_MESSAGE
        const backup = this.backup === 'saved' ? this.sealedBackup?.sealed : null
        const inAccount = backup && (onDevice === null || replaced) ? await openKeyBackup(backup, account, this.fingerprint, passphrase) : null
        if (!guard.isCurrent(gen)) return ''
        if (backup && replaced && !inAccount) return KEY_REPLACED_MESSAGE
        locked = inAccount ?? onDevice
        keepLocked = inAccount !== null
        if (!locked) return this.backup === 'failed' ? ACCOUNT_KEY_UNCHECKED_MESSAGE : 'Wrong passphrase.'
      }
      const unlocked = await unlockPrivateKey(locked, passphrase)
      if (!guard.isCurrent(gen)) return ''
      if ((await session.activate(unlocked, { account })) !== 'open' || !guard.isCurrent(gen)) return ''
      this.keepOpen(unlocked, account)
      if (keepLocked) await this.keepLocked(account, locked, passphrase, gen)
      if (!guard.isCurrent(gen)) return ''
      this.useKeyFile = false
      if (armored !== null && this.backup === 'missing') notices.show('To skip the key file next time, turn on Open on other devices in Settings under Encryption.')
      return ''
    } catch (err) {
      return guard.isCurrent(gen) ? unlockProblem(err) : ''
    }
  }
}
