import type * as OpenPGP from 'openpgp'
import { KeyPinConflictError, type SealedKeyPins } from './accountApi'
import { decryptBytes, encryptBytes } from './pgp'

export const MAX_PINS = 4000
export const MAX_SEALED_PIN_BYTES = 512 * 1024
const FINGERPRINT = /^(?:[0-9A-F]{40}|[0-9A-F]{64})$/
const ADDRESS = /^[^\s@<>"]{1,64}@[a-z0-9.-]{1,253}$/

export interface PinApi {
  getKeyPins(): Promise<SealedKeyPins>
  putKeyPins(version: number, sealed: string): Promise<SealedKeyPins>
}

export interface PinMark {
  seq: number
  digest: string
}

export interface PinMarks {
  read(account: string): PinMark
  write(account: string, mark: PinMark): void
}

export interface PinSnapshot {
  pins: ReadonlyMap<string, string>
  seq: number
  version: number
}

export interface PinCarry {
  account: string
  from: string
  snapshot: PinSnapshot
}

export type PinStoreState = 'loading' | 'ready' | 'error' | 'unreadable' | 'rollback' | 'closed'

const DIGEST = /^[0-9a-f]{64}$/

export function parsePinMark(value: string | null): PinMark {
  const [seqText, digest = ''] = (value ?? '').split(':')
  const seq = Number(seqText)
  if (!Number.isSafeInteger(seq) || seq < 1) return { seq: 0, digest: '' }
  return { seq, digest: DIGEST.test(digest) ? digest : '' }
}

export function formatPinMark(mark: PinMark): string {
  return mark.digest ? `${mark.seq}:${mark.digest}` : String(mark.seq)
}

async function digestOf(bytes: Uint8Array): Promise<string> {
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return Array.from(hash, (b) => b.toString(16).padStart(2, '0')).join('')
}

export class PinChangedError extends Error {
  constructor() {
    super('This key was changed on another device. Check the recipients again.')
    this.name = 'PinChangedError'
  }
}

interface PinPayload {
  v: 1
  account: string
  seq: number
  pins: Record<string, string>
}

export function normalizePinAddress(address: string): string {
  return address.trim().toLowerCase()
}

function parsePins(value: unknown): Map<string, string> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const entries = Object.entries(value)
  if (entries.length > MAX_PINS) return null
  const pins = new Map<string, string>()
  for (const [address, fingerprint] of entries) {
    if (!ADDRESS.test(address) || typeof fingerprint !== 'string' || !FINGERPRINT.test(fingerprint)) return null
    pins.set(address, fingerprint)
  }
  return pins
}

function parseJson(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text)
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : null
  } catch {
    return null
  }
}

function parsePayload(text: string, account: string): { seq: number; pins: Map<string, string> } | null {
  const payload = parseJson(text) as Partial<PinPayload> | null
  if (!payload || payload.v !== 1 || payload.account !== account) return null
  if (!Number.isSafeInteger(payload.seq) || (payload.seq as number) < 1) return null
  const pins = parsePins(payload.pins)
  return pins ? { seq: payload.seq as number, pins } : null
}

interface CarryPayload {
  v: 1
  kind: 'carry'
  account: string
  from: string
  version: number
  seq: number
  pins: Record<string, string>
}

export async function sealPinCarry(carry: PinCarry, key: OpenPGP.PrivateKey): Promise<string> {
  const payload: CarryPayload = {
    v: 1,
    kind: 'carry',
    account: normalizePinAddress(carry.account),
    from: carry.from,
    version: carry.snapshot.version,
    seq: carry.snapshot.seq,
    pins: Object.fromEntries(carry.snapshot.pins),
  }
  return encryptBytes(new TextEncoder().encode(JSON.stringify(payload)), [key.toPublic()], key)
}

export async function openPinCarry(sealed: string, account: string, key: OpenPGP.PrivateKey): Promise<PinCarry | null> {
  if (sealed.length > MAX_SEALED_PIN_BYTES * 2) return null
  try {
    const own = key.toPublic()
    const result = await decryptBytes(sealed, key, own)
    if (!result.verified || result.signerFingerprint !== own.getFingerprint().toUpperCase()) return null
    const payload = parseJson(new TextDecoder().decode(result.data)) as Partial<CarryPayload> | null
    const target = normalizePinAddress(account)
    if (!payload || payload.v !== 1 || payload.kind !== 'carry' || payload.account !== target) return null
    if (typeof payload.from !== 'string' || !FINGERPRINT.test(payload.from)) return null
    if (!Number.isSafeInteger(payload.version) || (payload.version as number) < 0) return null
    if (!Number.isSafeInteger(payload.seq) || (payload.seq as number) < 0) return null
    const pins = parsePins(payload.pins)
    if (!pins) return null
    return { account: target, from: payload.from, snapshot: { pins, seq: payload.seq as number, version: payload.version as number } }
  } catch {
    return null
  }
}

export class KeyPinStore {
  state: PinStoreState = 'loading'
  private pins = new Map<string, string>()
  private version = 0
  private seq = 0
  private serverSeq = 0
  private serverDigest = ''
  private chain: Promise<unknown> = Promise.resolve()
  private frozen = false
  private readonly api: PinApi
  private readonly account: string
  private readonly ownKey: OpenPGP.PrivateKey
  private readonly ownPublic: OpenPGP.PublicKey
  private readonly marks: PinMarks
  onChange: () => void = () => undefined

  constructor(input: { api: PinApi; account: string; ownKey: OpenPGP.PrivateKey; ownPublic: OpenPGP.PublicKey; marks: PinMarks }) {
    this.api = input.api
    this.account = normalizePinAddress(input.account)
    this.ownKey = input.ownKey
    this.ownPublic = input.ownPublic
    this.marks = input.marks
  }

  get ready(): boolean {
    return this.state === 'ready'
  }

  get(address: string): string | undefined {
    return this.state === 'ready' ? this.pins.get(normalizePinAddress(address)) : undefined
  }

  get serverVersion(): number {
    return this.version
  }

  snapshot(): PinSnapshot | null {
    return this.state === 'ready' ? { pins: new Map(this.pins), seq: this.seq, version: this.version } : null
  }

  freeze(): void {
    this.frozen = true
  }

  idle(): Promise<void> {
    return this.chain.then(() => undefined)
  }

  close(): void {
    this.state = 'closed'
    this.pins = new Map()
    this.onChange()
  }

  private closed(): boolean {
    return this.state === 'closed'
  }

  private setState(state: PinStoreState): void {
    if (this.closed()) return
    this.state = state
    this.onChange()
  }

  async load(): Promise<void> {
    if (this.closed()) return
    let reply: SealedKeyPins
    try {
      reply = await this.api.getKeyPins()
    } catch {
      this.setState('error')
      return
    }
    if (this.closed()) return
    this.version = reply.version
    let seq = 0
    let digest = ''
    let pins = new Map<string, string>()
    if (reply.sealed !== null) {
      const opened = await this.open(reply.sealed)
      if (this.closed()) return
      if (!opened) {
        this.setState('unreadable')
        return
      }
      seq = opened.seq
      pins = opened.pins
      digest = opened.digest
    }
    this.serverSeq = seq
    this.serverDigest = digest
    const mark = this.marks.read(this.account)
    if (seq < mark.seq || (seq === mark.seq && mark.seq > 0 && mark.digest !== '' && mark.digest !== digest)) {
      this.setState('rollback')
      return
    }
    this.pins = pins
    this.seq = seq
    this.marks.write(this.account, { seq, digest })
    this.setState('ready')
  }

  async acceptServerCopy(): Promise<void> {
    if (this.state !== 'rollback') return
    this.marks.write(this.account, { seq: this.serverSeq, digest: this.serverDigest })
    this.state = 'loading'
    await this.load()
  }

  startOver(carry: PinSnapshot | null = null): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.frozen) throw new Error('Saved keys are unavailable.')
      const pins = new Map(carry?.pins ?? [])
      const seq = Math.max(this.marks.read(this.account).seq, carry?.seq ?? 0) + 1
      const { sealed, digest } = await this.seal(pins, seq)
      if (this.state !== 'unreadable') return
      if (this.frozen) throw new Error('Saved keys are unavailable.')
      if (sealed.length > MAX_SEALED_PIN_BYTES) throw new Error('Too many saved keys.')
      try {
        const reply = await this.api.putKeyPins(this.version, sealed)
        if (this.state !== 'unreadable') return
        this.pins = pins
        this.version = reply.version
        this.seq = seq
        this.serverSeq = seq
        this.serverDigest = digest
        this.marks.write(this.account, { seq, digest })
        this.setState('ready')
      } catch (err) {
        if (!(err instanceof KeyPinConflictError)) throw err
        if (this.closed()) return
        this.state = 'loading'
        await this.load()
      }
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }

  private async open(sealed: string): Promise<{ seq: number; pins: Map<string, string>; digest: string } | null> {
    if (sealed.length > MAX_SEALED_PIN_BYTES) return null
    try {
      const result = await decryptBytes(sealed, this.ownKey, this.ownPublic)
      if (!result.verified || result.signerFingerprint !== this.ownPublic.getFingerprint().toUpperCase()) return null
      const parsed = parsePayload(new TextDecoder().decode(result.data), this.account)
      return parsed ? { ...parsed, digest: await digestOf(result.data) } : null
    } catch {
      return null
    }
  }

  private async seal(pins: Map<string, string>, seq: number): Promise<{ sealed: string; digest: string }> {
    const payload: PinPayload = { v: 1, account: this.account, seq, pins: Object.fromEntries(pins) }
    const bytes = new TextEncoder().encode(JSON.stringify(payload))
    return { sealed: await encryptBytes(bytes, [this.ownPublic], this.ownKey), digest: await digestOf(bytes) }
  }

  pin(address: string, fingerprint: string, previous: string | undefined): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.frozen) throw new Error('Saved keys are unavailable.')
      const target = normalizePinAddress(address)
      const fp = fingerprint.toUpperCase()
      if (!FINGERPRINT.test(fp) || !ADDRESS.test(target)) throw new Error('The key could not be saved.')
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (this.state !== 'ready') throw new Error('Saved keys are unavailable.')
        const current = this.pins.get(target)
        if (current === fp) return
        if (current !== previous) throw new PinChangedError()
        if (!current && this.pins.size >= MAX_PINS) throw new Error('Too many saved keys.')
        const next = new Map(this.pins)
        next.set(target, fp)
        const seq = this.seq + 1
        const { sealed, digest } = await this.seal(next, seq)
        if (this.state !== 'ready') throw new Error('Saved keys are unavailable.')
        if (sealed.length > MAX_SEALED_PIN_BYTES) throw new Error('Too many saved keys.')
        try {
          const reply = await this.api.putKeyPins(this.version, sealed)
          if (this.state !== 'ready') throw new Error('Saved keys are unavailable.')
          this.pins = next
          this.version = reply.version
          this.seq = seq
          this.serverSeq = seq
          this.serverDigest = digest
          this.marks.write(this.account, { seq, digest })
          this.onChange()
          return
        } catch (err) {
          if (!(err instanceof KeyPinConflictError)) throw err
          await this.load()
        }
      }
      throw new Error('Saved keys could not be updated. Try again.')
    }
    const next = this.chain.then(run, run)
    this.chain = next.catch(() => undefined)
    return next
  }
}
