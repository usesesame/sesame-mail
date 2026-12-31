import type * as OpenPGP from 'openpgp'
import type { JmapClient } from './jmap'
import { MailboxFullError, type OlderMailProgress, type OlderMailResult } from './olderMail'
import type { SessionGuard } from './sessionGuard'

const LOCK_NAME = 'sesame-mail-older-mail'

export interface OlderMailDeps {
  client: () => Pick<JmapClient, 'encryptOlderMail'> | null
  key: () => OpenPGP.PrivateKey | null
  guard: SessionGuard
  refresh: () => Promise<unknown>
  locks?: LockManager
}

function messages(count: number): string {
  return `${count.toLocaleString('en')} ${count === 1 ? 'message' : 'messages'}`
}

function outcomeOf({ encrypted, left, stopped }: OlderMailResult): string {
  if (stopped) return `Stopped. ${encrypted ? `Encrypted ${messages(encrypted)} so far.` : 'Nothing was encrypted.'}`
  if (left) return `Encrypted ${messages(encrypted)}. ${messages(left)} couldn't be encrypted and ${left === 1 ? 'stays' : 'stay'} readable.`
  return encrypted ? `Encrypted ${messages(encrypted)}.` : 'No older mail was left to encrypt.'
}

export class OlderMailRunner {
  running = $state(false)
  confirming = $state(false)
  progress = $state.raw<OlderMailProgress | null>(null)
  outcome = $state('')
  private wanted = false
  private readonly deps: OlderMailDeps

  constructor(deps: OlderMailDeps) {
    this.deps = deps
  }

  stop(): void {
    this.wanted = false
  }

  reset(): void {
    this.wanted = false
    this.running = false
    this.confirming = false
    this.progress = null
    this.outcome = ''
  }

  async start(): Promise<void> {
    if (this.running) return
    const { guard, refresh } = this.deps
    const locks = this.deps.locks ?? globalThis.navigator?.locks
    const gen = guard.snapshot()
    this.confirming = false
    this.running = true
    this.wanted = true
    this.progress = null
    this.outcome = ''
    let outcome: string
    try {
      const result = locks ? await locks.request(LOCK_NAME, { ifAvailable: true }, (lock) => (lock ? this.encrypt(gen) : null)) : await this.encrypt(gen)
      outcome = result ? outcomeOf(result) : 'Another tab is already doing this.'
    } catch (err) {
      outcome = err instanceof MailboxFullError ? 'Your mailbox is full. Free up some space and try again.' : 'This stopped before it was done. Try again.'
    }
    if (!guard.isCurrent(gen)) return
    this.running = false
    this.outcome = outcome
    await refresh()
  }

  private async encrypt(gen: number): Promise<OlderMailResult> {
    const { client, key, guard } = this.deps
    const mail = client()
    if (!mail) throw new Error('Mail is not connected.')
    return mail.encryptOlderMail({
      key: () => (this.wanted && guard.isCurrent(gen) ? key() : null),
      onprogress: (progress) => {
        if (guard.isCurrent(gen)) this.progress = progress
      },
    })
  }
}
