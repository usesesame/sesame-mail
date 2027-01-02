import type { MailActions, MoveResult, SeenMessage } from './actions'
import { folderLabel } from './mailboxes'
import type { MailStore } from './mailStore'
import type { NoticeCenter } from './notices.svelte'
import type { SessionGuard } from './sessionGuard'
import { errorText, plural } from './wording'

export interface MessageChangesDeps {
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

function leftAlone({ left }: MoveResult): string[] {
  return left.length ? [`${plural(left.length, 'message', 'messages')} had changed and ${left.length === 1 ? 'was' : 'were'} left alone.`] : []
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
    const from = this.deps.folder() ?? undefined
    const chosen = this.chosen(ids)
    return (target) =>
      chosen(async (seen, current) => {
        const targetId = typeof target === 'string' ? target : await target()
        if (!current() || !this.exists(targetId)) return null
        return { title: this.movedTo(targetId), result: await this.deps.actions.move(seen, targetId, from) }
      })
  }

  reportJunk(ids: string[], toJunk: boolean): Promise<void> {
    return this.chooseJunk(ids, toJunk)()
  }

  chooseJunk(ids: string[], toJunk: boolean): () => Promise<void> {
    const chosen = this.chosen(ids)
    return () => chosen(async (seen) => ({ title: toJunk ? 'Reported as spam' : 'Moved to Inbox', result: await this.deps.actions.junk(seen, toJunk) }))
  }

  private chosen(ids: string[]): (act: (seen: SeenMessage[], current: () => boolean) => Promise<{ title: string; result: MoveResult } | null>) => Promise<void> {
    const { actions, guard, notices } = this.deps
    const openId = this.deps.openMessage()
    const seen = actions.messages(ids)
    const gen = guard.snapshot()
    const current = () => guard.isCurrent(gen)
    return async (act) => {
      if (!ids.length) return
      try {
        const done = await act(seen, current)
        if (done && current()) this.settle(done.result, openId, done.title)
      } catch (err) {
        if (current()) notices.showError(errorText(err, 'Unable to move messages.'))
      }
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
    this.leave(result.moved, openId)
    this.deps.settled()
    this.tell(result, title)
  }

  async moveStored(message: SeenMessage, targetId: string): Promise<boolean> {
    const { actions, guard, notices } = this.deps
    const gen = guard.snapshot()
    if (!this.exists(targetId)) return false
    try {
      const result = await actions.move([message], targetId)
      if (!guard.isCurrent(gen)) return false
      this.tell(result, this.movedTo(targetId))
      return result.moved.length > 0
    } catch (err) {
      if (guard.isCurrent(gen)) notices.showError(errorText(err, 'Unable to move message.'))
      return false
    }
  }

  private tell(result: MoveResult, title: string): void {
    const { notices } = this.deps
    if (result.failed.length) notices.showError(`${plural(result.failed.length, 'message', 'messages')} could not be moved.`)
    if (result.moved.length) notices.show([title, ...leftAlone(result)].join('. '), { action: { label: 'Undo', run: () => void this.undo(result) } })
    else if (result.left.length) notices.show(leftAlone(result)[0])
  }

  private async undo(result: MoveResult): Promise<void> {
    const { actions, guard, notices } = this.deps
    const gen = guard.snapshot()
    try {
      const back = await actions.undoMove(result)
      if (!guard.isCurrent(gen)) return
      if (back.failed.length) notices.showError([`${plural(back.failed.length, 'message', 'messages')} could not be moved back.`, ...leftAlone(back)].join(' '))
      else notices.show([...(back.moved.length ? ['Moved back.'] : []), ...leftAlone(back)].join(' '))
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
