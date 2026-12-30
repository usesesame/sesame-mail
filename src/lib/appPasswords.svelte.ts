import { needsConfirmation, type MailAccountApi } from './accountApi'
import type { NoticeCenter } from './notices.svelte'
import { randomHex } from './randomHex'
import type { SessionGuard } from './sessionGuard'
import type { MailAppPassword } from './types'

export interface AppPasswordDeps {
  api: () => MailAccountApi | null
  notices: NoticeCenter
  guard: SessionGuard
  confirmPerson: (label: string) => Promise<void>
}

export class AppPasswords {
  list = $state<MailAppPassword[]>([])
  newLabel = $state('')
  secret = $state('')
  secretLabel = $state('')
  private readonly deps: AppPasswordDeps

  constructor(deps: AppPasswordDeps, list: MailAppPassword[] = []) {
    this.deps = deps
    this.list = list
  }

  hideSecret(): void {
    this.secret = ''
    this.secretLabel = ''
  }

  reset(): void {
    this.list = []
    this.newLabel = ''
    this.hideSecret()
  }

  async create(confirmed = false): Promise<void> {
    const { notices, guard } = this.deps
    const api = this.deps.api()
    const label = this.newLabel.trim()
    if (!label) return
    if (api) {
      const gen = guard.snapshot()
      try {
        const created = await api.createAppPassword(label)
        if (!guard.isCurrent(gen)) return
        this.added({ id: created.id, label: created.label, createdAt: created.createdAt }, label, created.secret)
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        if (!confirmed && needsConfirmation(err)) {
          await this.deps.confirmPerson(label)
          return
        }
        notices.showError(err instanceof Error ? err.message : 'Unable to create app password.')
      }
      return
    }
    this.added({ id: `pw-${randomHex(6)}`, label, createdAt: new Date().toISOString() }, label, `preview-${randomHex(8)}`)
  }

  private added(created: MailAppPassword, label: string, secret: string): void {
    this.list = [created, ...this.list]
    this.newLabel = ''
    this.secret = secret
    this.secretLabel = label
  }

  async revoke(id: string): Promise<void> {
    const { notices, guard } = this.deps
    const api = this.deps.api()
    const gen = guard.snapshot()
    if (api) {
      try {
        await api.revokeAppPassword(id)
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        notices.showError(err instanceof Error ? err.message : 'Unable to revoke app password.')
        return
      }
    }
    if (!guard.isCurrent(gen)) return
    this.list = this.list.filter((item) => item.id !== id)
    notices.show('App password revoked.')
  }

  async copySecret(): Promise<void> {
    if (!this.secret) return
    const { notices, guard } = this.deps
    const gen = guard.snapshot()
    try {
      await navigator.clipboard.writeText(this.secret)
      if (guard.isCurrent(gen)) notices.show('App password copied.')
    } catch {
      if (guard.isCurrent(gen)) notices.showError('Copy failed. Select the password and copy it by hand.')
    }
  }
}
