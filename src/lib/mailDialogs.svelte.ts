import { AccountApiError, type MailAccountApi } from './accountApi'
import type { MailActions, MoveResult } from './actions'
import type { DraftManager } from './drafts.svelte'
import type { JmapClient } from './jmap'
import { listName, type UnsubscribeOptions } from './mailHeaders'
import type { NoticeCenter } from './notices.svelte'
import { MAX_BLOCKED_SENDERS, blockedNotice, cleanBlockEntry } from './serverSettings'
import type { SessionGuard } from './sessionGuard'
import type { MailFolder, MailMessage } from './types'
import { errorText, plural } from './wording'

interface Work {
  error: string
  busy: boolean
}

export type MailDialog =
  | ({ kind: 'folder'; mode: 'create' | 'rename'; folderId: string; name: string } & Work)
  | ({ kind: 'deleteFolder'; folderId: string; name: string; messages: number } & Work)
  | { kind: 'forever'; ids: string[]; busy: boolean }
  | ({ kind: 'block'; email: string; domain: string; choice: 'address' | 'domain'; reportSpam: () => Promise<void>; foreign: string | null; blocked: string[]; checked: boolean } & Work)
  | ({ kind: 'snooze'; at: string; snooze: (until: Date) => Promise<MoveResult> } & Work)
  | { kind: 'move'; move: (folderId: string) => void }
  | { kind: 'help' }
  | ({ kind: 'unsubscribe'; options: UnsubscribeOptions; name: string } & Work)
  | { kind: 'link'; href: string; shown: string; real: string }

export interface MailDialogsDeps {
  api: () => MailAccountApi | null
  client: () => JmapClient | null
  ownAddresses: () => string[]
  openMessage: () => string
  actions: MailActions
  drafts: DraftManager
  notices: NoticeCenter
  guard: SessionGuard
  folderCreated: (folderId: string) => void
  folderDeleted: (folderId: string) => void
  deleted: (ids: string[], openId: string) => void
  snoozed: (result: MoveResult, at: Date, openId: string) => void
  chooseToMove: (ids: string[]) => (folderId: string) => void
  chooseSpam: (ids: string[]) => () => Promise<void>
}

function domainOf(address: string): string {
  return address.slice(address.lastIndexOf('@') + 1).toLowerCase()
}

export class MailDialogs {
  shown = $state<MailDialog | null>(null)

  constructor(private readonly deps: MailDialogsDeps) {}

  close(): void {
    this.shown = null
  }

  help(): void {
    this.shown = { kind: 'help' }
  }

  checkLink(link: { href: string; shown: string; real: string }): void {
    this.shown = { kind: 'link', ...link }
  }

  openCheckedLink(): void {
    const current = this.shown
    if (current?.kind !== 'link') return
    this.shown = null
    window.open(current.href, '_blank', 'noopener,noreferrer')
  }

  askUnsubscribe(message: MailMessage, options: UnsubscribeOptions): void {
    this.shown = { kind: 'unsubscribe', options, name: listName(message.headers, message.from), error: '', busy: false }
  }

  async unsubscribe(): Promise<void> {
    const current = this.shown
    if (current?.kind !== 'unsubscribe' || current.busy) return
    const { drafts, guard, notices } = this.deps
    const { oneClick, page, mailto } = current.options
    if (oneClick) {
      const api = this.deps.api()
      if (!api) {
        this.shown = null
        notices.show('Unsubscribe request sent.')
        return
      }
      const gen = guard.snapshot()
      current.busy = true
      try {
        await api.oneClickUnsubscribe(oneClick)
      } catch (err) {
        if (guard.isCurrent(gen) && this.shown === current) {
          current.error = err instanceof AccountApiError && err.code === 'too_many_attempts' ? 'Too many requests. Try again later.' : 'The sender did not accept the request.'
          current.busy = false
        }
        return
      }
      if (!guard.isCurrent(gen)) return
      if (this.shown === current) this.shown = null
      notices.show('Unsubscribe request sent.')
      return
    }
    this.shown = null
    if (page) {
      window.open(page, '_blank', 'noopener,noreferrer')
      return
    }
    if (mailto) {
      const draft = drafts.openNew({ to: [mailto.to], subject: mailto.subject })
      if (mailto.body) drafts.update(draft.key, { plain: true, plainText: mailto.body })
    }
  }

  askDeleteForever(ids: string[]): void {
    this.shown = { kind: 'forever', ids, busy: false }
  }

  async deleteForever(): Promise<void> {
    const current = this.shown
    if (current?.kind !== 'forever') return
    const { actions, guard, notices } = this.deps
    const openId = this.deps.openMessage()
    current.busy = true
    const gen = guard.snapshot()
    try {
      const result = await actions.destroyForever(current.ids)
      if (!guard.isCurrent(gen)) return
      this.shown = null
      this.deps.deleted(result.destroyed, openId)
      const kept = result.kept.length === 1 ? '1 message is in another folder and was kept.' : `${result.kept.length} messages are in another folder and were kept.`
      if (result.failed.length) notices.showError(`${plural(result.failed.length, 'message', 'messages')} could not be deleted.${result.kept.length ? ` ${kept}` : ''}`)
      else if (result.kept.length) notices.show(kept)
      else notices.show(result.destroyed.length === 1 ? 'Deleted forever.' : `${result.destroyed.length} messages deleted forever.`)
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      notices.showError(errorText(err, 'Unable to delete messages.'))
    }
  }

  askSnooze(ids: string[], from: string): void {
    const { actions } = this.deps
    const seen = actions.messages(ids)
    this.shown = { kind: 'snooze', at: '', snooze: (until) => actions.snooze(seen, until, from), error: '', busy: false }
  }

  async snoozeUntil(at: Date): Promise<void> {
    const current = this.shown
    if (current?.kind !== 'snooze') return
    const { guard } = this.deps
    const openId = this.deps.openMessage()
    if (Number.isNaN(at.getTime())) {
      current.error = 'Pick a date and time.'
      return
    }
    current.busy = true
    const gen = guard.snapshot()
    try {
      const result = await current.snooze(at)
      if (!guard.isCurrent(gen)) return
      this.shown = null
      this.deps.snoozed(result, at, openId)
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      current.error = errorText(err, 'Unable to snooze.')
    }
  }

  askMove(ids: string[]): void {
    if (ids.length) this.shown = { kind: 'move', move: this.deps.chooseToMove(ids) }
  }

  moveTo(folderId: string): void {
    const current = this.shown
    if (current?.kind !== 'move') return
    current.move(folderId)
    this.shown = null
  }

  askBlock(message: MailMessage, ids: string[]): void {
    const { guard } = this.deps
    const email = message.from.email.trim().toLowerCase()
    const own = new Set(this.deps.ownAddresses().map(domainOf))
    const domain = email.lastIndexOf('@') > 0 && !own.has(domainOf(email)) ? domainOf(email) : ''
    const client = this.deps.client()
    this.shown = { kind: 'block', email, domain, choice: 'address', reportSpam: this.deps.chooseSpam(ids), foreign: null, blocked: [], checked: !client, error: '', busy: false }
    const current = this.shown
    if (!client) return
    const gen = guard.snapshot()
    void client
      .getServerSettings()
      .then((snapshot) => {
        if (!guard.isCurrent(gen) || this.shown !== current || current.kind !== 'block') return
        current.foreign = snapshot.foreignScript
        current.blocked = snapshot.blocked.map((item) => item.address.toLowerCase())
        current.checked = true
      })
      .catch(() => {
        if (guard.isCurrent(gen) && this.shown === current && current.kind === 'block') current.error = 'Could not check your filters. Close this and try again.'
      })
  }

  async block(): Promise<void> {
    const current = this.shown
    if (current?.kind !== 'block' || current.busy || !current.checked) return
    const { guard, notices } = this.deps
    let entry: string
    try {
      entry = cleanBlockEntry(current.choice === 'domain' ? `@${current.domain}` : current.email)
    } catch (err) {
      current.error = err instanceof Error ? err.message : 'Could not block.'
      return
    }
    if (current.blocked.includes(entry)) {
      current.error = 'That sender is already blocked.'
      return
    }
    if (current.blocked.length >= MAX_BLOCKED_SENDERS) {
      current.error = `You can block up to ${MAX_BLOCKED_SENDERS} senders.`
      return
    }
    const client = this.deps.client()
    if (!client) {
      this.shown = null
      return
    }
    const gen = guard.snapshot()
    current.busy = true
    try {
      await client.blockSender(entry)
    } catch (err) {
      if (guard.isCurrent(gen) && this.shown === current) {
        current.error = err instanceof Error ? err.message : 'Could not block.'
        current.busy = false
      }
      return
    }
    if (!guard.isCurrent(gen)) return
    this.shown = null
    notices.show(blockedNotice(entry))
    await current.reportSpam()
  }

  askFolder(mode: 'create' | 'rename', folder?: MailFolder): void {
    this.shown = { kind: 'folder', mode, folderId: folder?.id ?? '', name: folder?.name ?? '', error: '', busy: false }
  }

  async saveFolder(): Promise<void> {
    const current = this.shown
    if (current?.kind !== 'folder' || current.busy) return
    const { actions, guard } = this.deps
    current.busy = true
    current.error = ''
    const gen = guard.snapshot()
    try {
      if (current.mode === 'create') {
        const id = await actions.createFolder(current.name.trim())
        if (!guard.isCurrent(gen)) return
        this.shown = null
        this.deps.folderCreated(id)
      } else {
        await actions.renameFolder(current.folderId, current.name.trim())
        if (!guard.isCurrent(gen)) return
        this.shown = null
      }
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      current.error = errorText(err, 'The folder could not be saved.')
    }
  }

  askDeleteFolder(folder: MailFolder): void {
    const { actions, notices } = this.deps
    try {
      const plan = actions.folderDeletePlan(folder.id)
      if (plan.subfolders) {
        notices.showError('Delete or move its subfolders first.')
        return
      }
      this.shown = { kind: 'deleteFolder', folderId: folder.id, name: folder.name, messages: plan.messages, error: '', busy: false }
    } catch (err) {
      notices.showError(errorText(err, 'The folder could not be deleted.'))
    }
  }

  async deleteFolder(): Promise<void> {
    const current = this.shown
    if (current?.kind !== 'deleteFolder' || current.busy) return
    const { actions, guard, notices } = this.deps
    current.busy = true
    current.error = ''
    const gen = guard.snapshot()
    try {
      await actions.deleteFolder(current.folderId, current.messages)
      if (!guard.isCurrent(gen)) return
      this.shown = null
      this.deps.folderDeleted(current.folderId)
      notices.show('Folder deleted.')
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      current.busy = false
      current.error = errorText(err, 'The folder could not be deleted.')
    }
  }
}
