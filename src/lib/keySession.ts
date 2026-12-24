import type * as OpenPGP from 'openpgp'
import { RecipientKeyring, type E2eeContext, type SealKeyResult } from './e2ee'
import {
  KeyPinStore,
  normalizePinAddress,
  openPinCarry,
  sealPinCarry,
  type PinApi,
  type PinCarry,
  type PinMarks,
  type PinSnapshot,
  type PinStoreState,
} from './keyPins'
import { checkOwnKey, checkRecipientKey } from './pgp'
import type { WkdResult } from './wkd'

export const KEY_NOT_PUBLISHED_MESSAGE = "This key isn't the one published for your address."
export const MAILBOX_NOT_READY_MESSAGE = "Your mailbox isn't ready yet. Try again in a moment."
export const PUBLISHED_CHECK_MESSAGE = "Couldn't check your published key. Try again."
export const PINS_UNAVAILABLE_MESSAGE = "Saved keys still couldn't be loaded. Try again later."
export const SETTLE_TIMEOUT_MS = 5000
const CARRY_ATTEMPTS = 3

export type KeyPhase = 'locked' | 'opening' | 'open' | 'closing'

export class KeyActivationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'KeyActivationError'
  }
}

export interface KeySessionDrafts {
  lockPrepare(): Promise<void>
  afterLock(): void
  afterUnlock(rekeyed: boolean): void
}

export interface PinCarryStore {
  read(account: string): string | null
  write(account: string, sealed: string): void
  clear(account: string): void
}

export interface KeySessionDeps {
  pinApi(): PinApi | null
  marks: PinMarks
  carries: PinCarryStore
  published(): Promise<string | null>
  lookup(address: string, signal?: AbortSignal): Promise<WkdResult>
  ownAddresses(): ReadonlySet<string>
  drafts: KeySessionDrafts
  clearDecrypted(): void
  changed(): void
  preview: boolean
  settleMs?: number
  checkKey?: (key: OpenPGP.PrivateKey) => Promise<boolean>
}

export interface ActivateInput {
  account: string
}

export function normalizeFingerprint(value: string | null | undefined): string {
  return (value ?? '').replace(/\s+/g, '').toUpperCase()
}

export class KeySession {
  phase: KeyPhase = 'locked'
  key: OpenPGP.PrivateKey | null = null
  context: E2eeContext | null = null
  pinState: PinStoreState | 'none' = 'none'
  private carry: PinCarry | null = null
  private intent = 0
  private requests = 0
  private gen = 0
  private lastFingerprint: string | null = null
  private readonly deps: KeySessionDeps

  constructor(deps: KeySessionDeps) {
    this.deps = deps
  }

  get holdsCopy(): boolean {
    return this.carry !== null
  }

  get carryPending(): boolean {
    const context = this.context
    return Boolean(context && this.movable(context, this.carry))
  }

  isCurrent(gen: number): boolean {
    return this.context?.gen === gen
  }

  canSubmit(gen: number): boolean {
    return this.phase === 'open' && this.context?.gen === gen
  }

  async sealKey(address: string): Promise<SealKeyResult> {
    const context = this.context
    const account = normalizePinAddress(context?.account ?? address)
    if (this.deps.preview || !account) return { state: 'none' }
    try {
      const published = normalizeFingerprint(await this.deps.published())
      if (!published) return { state: context ? 'unavailable' : 'none' }
      if (context && this.context === context && published === normalizeFingerprint(context.ownPublic.getFingerprint())) {
        return context.ownUsable ? { state: 'ready', key: { publicKey: context.ownPublic, signingKey: context.ownKey } } : { state: 'unavailable' }
      }
      const found = await this.deps.lookup(account)
      if (found.status !== 'found') return { state: 'unavailable' }
      const checked = await checkRecipientKey(found.bytes, account)
      return checked.ok && checked.fingerprint === published ? { state: 'ready', key: { publicKey: checked.key } } : { state: 'unavailable' }
    } catch {
      return { state: 'unavailable' }
    }
  }

  async activate(key: OpenPGP.PrivateKey, input: ActivateInput): Promise<'open' | 'superseded'> {
    const account = normalizePinAddress(input.account)
    if (!account) throw new KeyActivationError(MAILBOX_NOT_READY_MESSAGE)
    const api = this.deps.pinApi()
    if (!api) throw new KeyActivationError(MAILBOX_NOT_READY_MESSAGE)
    const fingerprint = key.getFingerprint().toUpperCase()
    const request = ++this.requests
    try {
      await this.requirePublished(fingerprint)
    } catch (err) {
      if (request !== this.requests) return 'superseded'
      throw err
    }
    if (request !== this.requests) return 'superseded'
    const mine = ++this.intent
    const previous = this.context
    if (previous) {
      const snapshot = await this.settle(previous)
      if (mine !== this.intent) return 'superseded'
      if (snapshot) this.carry = { account: previous.account, from: previous.ownPublic.getFingerprint().toUpperCase(), snapshot }
      this.drop()
    }
    this.phase = 'opening'
    this.deps.changed()
    const usable = await (this.deps.checkKey ?? checkOwnKey)(key)
    if (mine !== this.intent) return 'superseded'
    if (this.carry && this.carry.account !== account) this.carry = null
    if (this.carry && this.carry.from !== fingerprint) {
      await this.keepCarry(this.carry, key)
      if (mine !== this.intent) return 'superseded'
    }
    const gen = ++this.gen
    const ownPublic = key.toPublic()
    const pins = new KeyPinStore({ api, account, ownKey: key, ownPublic, marks: this.deps.marks })
    const keyring = new RecipientKeyring({ lookup: this.deps.lookup, pins: () => pins })
    const context: E2eeContext = {
      gen,
      account,
      ownKey: key,
      ownPublic,
      ownUsable: usable,
      ownAddresses: this.deps.ownAddresses,
      pins,
      keyring,
    }
    pins.onChange = () => {
      if (this.context?.gen !== gen) return
      this.pinState = pins.state
      this.deps.changed()
    }
    const rekeyed = this.lastFingerprint !== null && this.lastFingerprint !== fingerprint
    this.lastFingerprint = fingerprint
    this.key = key
    this.context = context
    this.phase = 'open'
    this.pinState = 'loading'
    this.deps.changed()
    this.deps.drafts.afterUnlock(rekeyed)
    await pins.load()
    if (mine !== this.intent) return 'superseded'
    const stored = this.readStoredCarry(account)
    const opened = stored ? await openPinCarry(stored, account, key) : null
    if (mine !== this.intent) return 'superseded'
    if (pins.state === 'ready') {
      this.carry = null
      if (opened) this.clearStoredCarry(account)
    } else if (!this.carry && opened && opened.from !== fingerprint) {
      this.carry = opened
    }
    await this.moveCarry(gen)
    if (mine !== this.intent) return 'superseded'
    return 'open'
  }

  async stageSwitch(next: OpenPGP.PrivateKey): Promise<void> {
    const context = this.context
    const snapshot = context?.pins.snapshot()
    const carry = context && snapshot
      ? { account: context.account, from: context.ownPublic.getFingerprint().toUpperCase(), snapshot }
      : this.carry
    if (carry && carry.from !== next.getFingerprint().toUpperCase()) await this.keepCarry(carry, next)
  }

  async lock(): Promise<boolean> {
    this.requests += 1
    const mine = ++this.intent
    const context = this.context
    if (!context) {
      const wasOpening = this.phase === 'opening'
      this.phase = 'locked'
      this.deps.changed()
      return wasOpening
    }
    const snapshot = await this.settle(context)
    if (mine !== this.intent) return false
    if (snapshot) this.carry = { account: context.account, from: context.ownPublic.getFingerprint().toUpperCase(), snapshot }
    this.drop()
    return true
  }

  close(): void {
    this.requests += 1
    this.intent += 1
    this.carry = null
    this.lastFingerprint = null
    this.drop()
  }

  async retry(): Promise<void> {
    const context = this.context
    if (!context) return
    const asked = this.requests
    if (context.pins.state === 'error') {
      await context.pins.load()
      if (!this.unchanged(context, asked)) return
      if (context.pins.state === 'error') throw new Error(PINS_UNAVAILABLE_MESSAGE)
    }
    await this.moveCarry(context.gen, true)
  }

  async startOver(): Promise<void> {
    const context = this.context
    if (!context) return
    const asked = this.requests
    try {
      await this.requirePublished(context.ownPublic.getFingerprint().toUpperCase())
      if (!this.unchanged(context, asked)) return
      const carry = this.carry && this.carry.account === context.account ? this.carry.snapshot : null
      await context.pins.startOver(carry)
    } catch (err) {
      if (this.unchanged(context, asked)) throw err
      return
    }
    if (this.context?.gen === context.gen && context.pins.state === 'ready') this.settleCarry(context.account)
    this.deps.changed()
  }

  async acceptServerCopy(): Promise<void> {
    await this.context?.pins.acceptServerCopy()
  }

  private unchanged(context: E2eeContext, asked: number): boolean {
    return asked === this.requests && this.context?.gen === context.gen
  }

  private movable(context: E2eeContext, carry: PinCarry | null): carry is PinCarry {
    return Boolean(
      carry &&
        carry.account === context.account &&
        carry.from !== context.ownPublic.getFingerprint().toUpperCase() &&
        context.pins.state === 'unreadable' &&
        context.pins.serverVersion === carry.snapshot.version &&
        this.deps.marks.read(context.account).seq <= carry.snapshot.seq,
    )
  }

  private async moveCarry(gen: number, report = false): Promise<void> {
    const context = this.context
    if (!context || context.gen !== gen) return
    const carry = this.carry
    if (!this.movable(context, carry)) return
    const asked = this.requests
    try {
      await this.requirePublished(context.ownPublic.getFingerprint().toUpperCase())
    } catch (err) {
      this.deps.changed()
      if (report && this.unchanged(context, asked)) throw err
      return
    }
    let failure: unknown = null
    for (let attempt = 0; attempt < CARRY_ATTEMPTS && this.unchanged(context, asked) && this.movable(context, carry); attempt += 1) {
      try {
        await context.pins.startOver(carry.snapshot)
      } catch (err) {
        failure = err
        break
      }
    }
    if (report && failure && this.unchanged(context, asked)) {
      this.deps.changed()
      throw failure
    }
    if (this.context?.gen !== gen) return
    if (context.pins.state === 'ready') this.settleCarry(context.account)
    this.deps.changed()
  }

  private async requirePublished(fingerprint: string): Promise<void> {
    if (this.deps.preview) return
    let published: string | null
    try {
      published = await this.deps.published()
    } catch {
      throw new KeyActivationError(PUBLISHED_CHECK_MESSAGE)
    }
    if (normalizeFingerprint(published) !== fingerprint) throw new KeyActivationError(KEY_NOT_PUBLISHED_MESSAGE)
  }

  private async keepCarry(carry: PinCarry, next: OpenPGP.PrivateKey): Promise<void> {
    try {
      this.deps.carries.write(carry.account, await sealPinCarry(carry, next))
    } catch {
      return
    }
  }

  private settleCarry(account: string): void {
    if (this.carry?.account === account) this.carry = null
    this.clearStoredCarry(account)
  }

  private readStoredCarry(account: string): string | null {
    try {
      return this.deps.carries.read(account)
    } catch {
      return null
    }
  }

  private clearStoredCarry(account: string): void {
    try {
      this.deps.carries.clear(account)
    } catch {
      return
    }
  }

  private async settle(context: E2eeContext): Promise<PinSnapshot | null> {
    this.phase = 'closing'
    this.deps.changed()
    const pins = context.pins
    pins.freeze()
    let copy = pins.snapshot()
    const refresh = async (): Promise<void> => {
      await pins.idle()
      copy = pins.snapshot() ?? copy
      await pins.load()
      copy = pins.snapshot() ?? copy
    }
    const work = Promise.all([this.deps.drafts.lockPrepare(), refresh()]).catch(() => undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.deps.settleMs ?? SETTLE_TIMEOUT_MS)
    })
    await Promise.race([work, timeout])
    clearTimeout(timer)
    return copy
  }

  private drop(): void {
    const context = this.context
    this.context = null
    this.key = null
    this.phase = 'locked'
    this.pinState = 'none'
    context?.pins.close()
    context?.keyring.clear()
    this.deps.clearDecrypted()
    this.deps.drafts.afterLock()
    this.deps.changed()
  }
}
