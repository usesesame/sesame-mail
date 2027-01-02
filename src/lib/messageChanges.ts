import type { MailActions, MoveResult } from './actions'
import type { JmapClient } from './jmap'
import { folderLabel } from './mailboxes'
import type { MailStore } from './mailStore'
import type { NoticeCenter } from './notices.svelte'
import type { SessionGuard } from './sessionGuard'
import { errorText, plural } from './wording'

export interface MessageChangesDeps {
  client: () => JmapClient | null
  folder: () => string | null
  openMessage: () => string
  store: MailStore
  actions: MailActions
  notices: NoticeCenter
  guard: SessionGuard
  askDeleteForever: (ids: string[]) => void
  left: () => void
  settled: () => void
}

export class MessageChanges {
  constructor(private readonly deps: MessageChangesDeps) {}

  here(ids: string[]): string[] {
    const folder = this.deps.folder()
    return folder === null ? ids : ids.filter((id) => this.deps.store.get(id)?.mailboxIds?.includes(folder))
  }

  inTrash(ids: string[]): boolean {
    return this.allIn(ids, this.deps.store.ids.trash)
  }

  inJunk(ids: string[]): boolean {
    return this.allIn(ids, this.deps.store.ids.junk)
  }

  archive(ids: string[]): Promise<void> {
    return this.move(ids, () => this.deps.actions.roleFolder('archive'))
  }

  remove(ids: string[]): void {
    if (!ids.length) return
    if (this.inTrash(ids)) this.deps.askDeleteForever(ids)
    else void this.move(ids, this.deps.store.ids.trash)
  }

  move(ids: string[], target: string | (() => Promise<string>)): Promise<void> {
    return this.choose(ids)(target)
  }

  choose(ids: string[]): (target: string | (() => Promise<string>)) => Promise<void> {
    const { actions, guard, notices } = this.deps
    const openId = this.deps.openMessage()
    const from = this.deps.folder() ?? undefined
    const seen = actions.messages(ids)
    const gen = guard.snapshot()
    return async (target) => {
      if (!ids.length) return
      try {
        const targetId = typeof target === 'string' ? target : await target()
        if (!guard.isCurrent(gen) || !this.exists(targetId)) return
        const result = await actions.move(seen, targetId, from)
        if (guard.isCurrent(gen)) this.settle(result, openId, this.movedTo(targetId))
      } catch (err) {
        if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move messages.'))
      }
    }
  }

  async reportJunk(ids: string[], toJunk: boolean): Promise<void> {
    if (!ids.length) return
    const { actions, guard, notices } = this.deps
    const openId = this.deps.openMessage()
    const gen = guard.snapshot()
    try {
      const result = await actions.junk(ids, toJunk)
      if (guard.isCurrent(gen)) this.settle(result, openId, toJunk ? 'Reported as spam' : 'Moved to Inbox')
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move messages.'))
    }
  }

  async setFlag(ids: string[], keyword: '$seen' | '$flagged', on: boolean): Promise<void> {
    if (!ids.length) return
    const { actions, guard, notices } = this.deps
    const gen = guard.snapshot()
    try {
      const failed = await actions.setKeyword(ids, keyword, on)
      if (failed.length && guard.isCurrent(gen)) notices.showError(`${plural(failed.length, 'message', 'messages')} could not be changed.`)
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to change messages.'))
    }
  }

  markUnread(ids: string[]): void {
    const openId = this.deps.openMessage()
    void this.setFlag(ids, '$seen', false)
    this.leave(ids, openId)
  }

  leave(ids: string[], openId: string): void {
    if (openId && ids.includes(openId)) this.deps.left()
  }

  settle(result: MoveResult, openId: string, title: string): void {
    const { notices } = this.deps
    this.leave(result.moved, openId)
    this.deps.settled()
    if (result.failed.length) notices.showError(`${plural(result.failed.length, 'message', 'messages')} could not be moved.`)
    if (!result.moved.length) return
    notices.show(title, { action: { label: 'Undo', run: () => void this.undo(result) } })
  }

  async moveStored(id: string, targetId: string, fromId?: string): Promise<boolean> {
    const { guard, notices, store } = this.deps
    const gen = guard.snapshot()
    if (!this.exists(targetId)) return false
    const client = this.deps.client()
    if (client) {
      try {
        await client.moveToMailbox(id, targetId)
      } catch (err) {
        if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move message.'))
        return false
      }
    }
    if (!guard.isCurrent(gen)) return false
    store.moveLocal(id, targetId)
    if (fromId) notices.show(this.movedTo(targetId), { action: { label: 'Undo', run: () => void this.moveBack(id, fromId) } })
    return true
  }

  private async moveBack(id: string, fromId: string): Promise<void> {
    if (await this.moveStored(id, fromId)) this.deps.notices.show('Moved back.')
  }

  private async undo(result: MoveResult): Promise<void> {
    const { actions, guard, notices } = this.deps
    const gen = guard.snapshot()
    try {
      const back = await actions.undoMove(result)
      if (!guard.isCurrent(gen)) return
      if (back.failed.length) notices.showError(`${plural(back.failed.length, 'message', 'messages')} could not be moved back.`)
      else if (back.moved.length) notices.show('Moved back.')
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move messages back.'))
    }
  }

  private exists(folderId: string): boolean {
    const found = this.deps.store.folders.some((folder) => folder.id === folderId)
    if (!found) this.deps.notices.showError('Destination mailbox is unavailable.')
    return found
  }

  private movedTo(folderId: string): string {
    const folder = this.deps.store.folders.find((item) => item.id === folderId)
    if (folder?.role === 'archive') return 'Archived'
    if (folder?.role === 'trash') return 'Moved to Trash'
    return `Moved to ${folder ? folderLabel(folder) : 'folder'}`
  }

  private allIn(ids: string[], box: string): boolean {
    const folder = this.deps.folder()
    if (!box) return false
    if (folder !== null) return folder === box
    return ids.length > 0 && ids.every((id) => this.deps.store.get(id)?.mailboxIds?.includes(box))
  }
}
