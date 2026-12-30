import type { MailAccountApi } from './accountApi'
import { focusAfterRender } from './focus'
import type { NoticeCenter } from './notices.svelte'
import { randomHex } from './randomHex'
import type { SessionGuard } from './sessionGuard'
import type { MailAlias } from './types'

export interface MailAliasDeps {
  api: () => MailAccountApi | null
  notices: NoticeCenter
  guard: SessionGuard
}

export class MailAliases {
  list = $state<MailAlias[]>([])
  pendingOff = $state('')
  newPrefix = $state('')
  newNote = $state('')
  private readonly deps: MailAliasDeps

  constructor(deps: MailAliasDeps, list: MailAlias[] = []) {
    this.deps = deps
    this.list = list
  }

  reset(): void {
    this.list = []
    this.pendingOff = ''
    this.newPrefix = ''
    this.newNote = ''
  }

  startTurnOff(id: string): void {
    this.pendingOff = id
    void focusAfterRender(`[data-alias-confirm="${CSS.escape(id)}"] .secondary-button`)
  }

  cancelTurnOff(id: string): void {
    this.pendingOff = ''
    void focusAfterRender(`[data-alias-turn-off="${CSS.escape(id)}"]`)
  }

  async turnOff(id: string): Promise<void> {
    const { notices, guard } = this.deps
    const api = this.deps.api()
    const existing = this.list.find((item) => item.id === id)
    this.pendingOff = ''
    if (!existing) return
    const gen = guard.snapshot()
    if (api) {
      try {
        await api.disableAlias(id)
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        notices.showError(err instanceof Error ? err.message : 'Unable to turn off this alias.')
        return
      }
    }
    if (!guard.isCurrent(gen)) return
    this.list = this.list.map((item) => (item.id === id ? { ...item, active: false } : item))
    notices.show(`${existing.address} is turned off.`)
    void focusAfterRender(`[data-alias-row="${CSS.escape(id)}"]`)
  }

  async create(): Promise<void> {
    const { notices, guard } = this.deps
    const api = this.deps.api()
    const prefix = this.newPrefix.trim().toLowerCase().replace(/[^a-z0-9._-]/g, '')
    if (!prefix) return
    if (api) {
      const gen = guard.snapshot()
      try {
        const created = await api.createAlias(prefix)
        if (!guard.isCurrent(gen)) return
        this.added(created)
        notices.show(`Created ${created.address}.`)
      } catch (err) {
        if (!guard.isCurrent(gen)) return
        notices.showError(err instanceof Error ? err.message : 'Unable to create alias.')
      }
      return
    }
    const suffix = randomHex(2)
    const created: MailAlias = {
      id: `alias-${randomHex(6)}`,
      address: `${prefix}-${suffix}@mail.example.test`,
      note: this.newNote.trim() || 'Preview alias',
      active: true,
      createdAt: new Date().toISOString(),
    }
    this.added(created)
    notices.show(`Created preview alias ${created.address}.`)
  }

  private added(created: MailAlias): void {
    this.list = [created, ...this.list]
    this.newPrefix = ''
    this.newNote = ''
  }
}
