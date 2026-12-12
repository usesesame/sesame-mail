import type { EmailPatch, JmapClient } from './jmap'
import type { MailStore } from './mailStore'
import { dueToWake, folderNameProblem, junkChange, wakeKeyword, wakeKeywords } from './organise'
import type { MailMessage } from './types'

export interface MoveResult {
  moved: string[]
  failed: string[]
  target: string
  previous: Map<string, string[]>
}

export interface ActionDeps {
  store: MailStore
  client(): JmapClient | null
  markKeyword(ids: string[], keyword: string, on: boolean): Promise<string[]>
  refresh(): Promise<void>
  local?: boolean
}

export const NEEDS_ACCOUNT = 'Sign in to use this.'

export class ActionError extends Error {}

const ROLE_NAMES = { archive: 'Archive', snoozed: 'Snoozed' } as const

export class MailActions {
  private readonly deps: ActionDeps
  private waking = false

  constructor(deps: ActionDeps) {
    this.deps = deps
  }

  private requireClient(): JmapClient {
    const client = this.deps.client()
    if (!client) throw new ActionError(this.deps.local ? NEEDS_ACCOUNT : 'Mail is not connected.')
    return client
  }

  private messageClient(): JmapClient | null {
    const client = this.deps.client()
    if (!client && !this.deps.local) throw new ActionError('Mail is not connected.')
    return client
  }

  private async patch(patches: Map<string, EmailPatch>): Promise<{ updated: string[]; failed: string[] }> {
    const client = this.messageClient()
    return client ? client.patchEmails(patches) : { updated: [...patches.keys()], failed: [] }
  }

  private messages(ids: string[]): MailMessage[] {
    return [...new Set(ids)].map((id) => this.deps.store.get(id)).filter((message): message is MailMessage => Boolean(message))
  }

  async setKeyword(ids: string[], keyword: string, on: boolean): Promise<string[]> {
    if (this.messageClient()) return this.deps.markKeyword(ids, keyword, on)
    for (const message of this.messages(ids)) {
      const keywords = new Set(message.keywords ?? [])
      if (on) keywords.add(keyword)
      else keywords.delete(keyword)
      this.deps.store.patch(message.id, (current) => ({ ...current, keywords: [...keywords], unread: keyword === '$seen' ? !on : current.unread }))
    }
    return []
  }

  private async apply(
    messages: MailMessage[],
    target: string,
    plan: (message: MailMessage) => { patch: EmailPatch; next: string[]; keywords?: Record<string, boolean> },
  ): Promise<MoveResult> {
    const patches = new Map<string, EmailPatch>()
    const plans = new Map<string, ReturnType<typeof plan>>()
    const previous = new Map<string, string[]>()
    for (const message of messages) {
      const planned = plan(message)
      patches.set(message.id, planned.patch)
      plans.set(message.id, planned)
      previous.set(message.id, [...(message.mailboxIds ?? [])])
    }
    const { updated, failed } = await this.patch(patches)
    for (const id of updated) {
      const planned = plans.get(id)
      if (planned) this.deps.store.placeLocal([id], () => planned.next, planned.keywords)
    }
    for (const id of failed) previous.delete(id)
    return { moved: updated, failed, target, previous }
  }

  move(ids: string[], target: string, from?: string): Promise<MoveResult> {
    if (!target) throw new ActionError('Destination mailbox is unavailable.')
    return this.apply(this.messages(ids), target, (message) => {
      if (from && message.mailboxIds?.includes(from)) {
        const kept = (message.mailboxIds ?? []).filter((box) => box !== from && box !== target)
        return { patch: { removeMailboxes: [from], addMailboxes: [target] }, next: [...kept, target] }
      }
      return { patch: { mailboxIds: [target] }, next: [target] }
    })
  }

  async undoMove(result: MoveResult): Promise<MoveResult> {
    const still = this.messages(result.moved).filter((message) => message.mailboxIds?.includes(result.target))
    const patches = new Map<string, EmailPatch>()
    for (const message of still) {
      const before = result.previous.get(message.id)
      if (before?.length) patches.set(message.id, { mailboxIds: before })
    }
    const { updated, failed } = await this.patch(patches)
    for (const id of updated) {
      const before = result.previous.get(id)
      if (before) this.deps.store.placeLocal([id], () => before)
    }
    return { moved: updated, failed, target: '', previous: new Map() }
  }

  junk(ids: string[], toJunk: boolean): Promise<MoveResult> {
    const roles = { inbox: this.deps.store.ids.inbox, junk: this.deps.store.ids.junk }
    const target = toJunk ? roles.junk : roles.inbox
    if (!target) throw new ActionError(toJunk ? 'There is no Junk folder.' : 'There is no Inbox.')
    return this.apply(this.messages(ids), target, (message) => {
      const change = junkChange(message, toJunk, roles)!
      const keywords = { [change.add]: true, [change.remove]: false }
      return { patch: { mailboxIds: change.mailboxIds, keywords }, next: change.mailboxIds, keywords }
    })
  }

  async destroyForever(ids: string[]): Promise<{ destroyed: string[]; failed: string[] }> {
    const client = this.messageClient()
    const result = client ? await client.destroyEmailsBatched(ids) : { destroyed: this.messages(ids).map((message) => message.id), failed: [] }
    this.deps.store.removeLocal(result.destroyed)
    return result
  }

  async roleFolder(role: 'archive' | 'snoozed'): Promise<string> {
    const existing = this.deps.store.ids[role]
    if (existing) return existing
    const id = await this.requireClient().createMailbox({ name: ROLE_NAMES[role], role })
    await this.deps.refresh()
    return this.deps.store.ids[role] || id
  }

  async snooze(ids: string[], until: Date, from: string): Promise<MoveResult> {
    if (!(until.getTime() > Date.now())) throw new ActionError('Pick a time in the future.')
    const target = await this.roleFolder('snoozed')
    const wake = wakeKeyword(until)
    return this.apply(this.messages(ids), target, (message) => {
      const keywords: Record<string, boolean> = Object.fromEntries(wakeKeywords(message.keywords).map((keyword) => [keyword, false]))
      keywords[wake] = true
      const kept = (message.mailboxIds ?? []).filter((box) => box !== from && box !== target)
      return { patch: { removeMailboxes: [from], addMailboxes: [target], keywords }, next: [...kept, target], keywords }
    })
  }

  async wakeDue(now = Date.now()): Promise<string[]> {
    const snoozed = this.deps.store.ids.snoozed
    const inbox = this.deps.store.ids.inbox
    if (this.waking || !snoozed || !inbox || (!this.deps.client() && !this.deps.local)) return []
    const due = dueToWake(this.deps.store.list(), snoozed, now)
    if (!due.length) return []
    this.waking = true
    try {
      const result = await this.apply(due, inbox, (message) => {
        const keywords = Object.fromEntries(wakeKeywords(message.keywords).map((keyword) => [keyword, false]))
        const kept = (message.mailboxIds ?? []).filter((box) => box !== snoozed && box !== inbox)
        return { patch: { removeMailboxes: [snoozed], addMailboxes: [inbox], keywords }, next: [...kept, inbox], keywords }
      })
      return result.moved
    } finally {
      this.waking = false
    }
  }

  private siblingNames(parentId: string | null): string[] {
    return this.deps.store
      .mailboxRecords()
      .filter((record) => (record.parentId ?? null) === parentId)
      .map((record) => record.name)
  }

  async createFolder(name: string, parentId: string | null = null): Promise<string> {
    const problem = folderNameProblem(name, this.siblingNames(parentId))
    if (problem) throw new ActionError(problem)
    const id = await this.requireClient().createMailbox({ name, parentId })
    await this.deps.refresh()
    return id
  }

  private customFolder(id: string): { id: string; name: string; parentId: string | null } {
    const record = this.deps.store.mailboxRecords().find((item) => item.id === id)
    const folder = this.deps.store.folders.find((item) => item.id === id)
    if (!record || !folder) throw new ActionError('That folder no longer exists.')
    if (folder.role !== 'folder') throw new ActionError('System folders cannot be changed.')
    return { id, name: record.name, parentId: record.parentId ?? null }
  }

  async renameFolder(id: string, name: string): Promise<void> {
    const folder = this.customFolder(id)
    const problem = folderNameProblem(name, this.siblingNames(folder.parentId), folder.name)
    if (problem) throw new ActionError(problem)
    await this.requireClient().renameMailbox(id, name)
    await this.deps.refresh()
  }

  folderDeletePlan(id: string): { messages: number; subfolders: number } {
    this.customFolder(id)
    return {
      messages: this.deps.store.totalCount(id),
      subfolders: this.deps.store.mailboxRecords().filter((record) => record.parentId === id).length,
    }
  }

  async deleteFolder(id: string, confirmedMessages: number): Promise<void> {
    const plan = this.folderDeletePlan(id)
    if (plan.subfolders) throw new ActionError('Delete or move its subfolders first.')
    if (plan.messages !== confirmedMessages) throw new ActionError('The folder changed. Check it and try again.')
    const client = this.requireClient()
    const trash = this.deps.store.ids.trash
    const listed = await client.emailIdsIn(id)
    if (!listed.complete) throw new ActionError('This folder holds too many messages to delete at once.')
    if (listed.ids.length !== confirmedMessages) throw new ActionError('The folder changed. Check it and try again.')
    if (listed.ids.length) {
      if (!trash) throw new ActionError('There is no Trash folder.')
      const patches = new Map<string, EmailPatch>(listed.ids.map((emailId) => [emailId, { removeMailboxes: [id], addMailboxes: [trash] }]))
      const { failed } = await client.patchEmails(patches)
      if (failed.length) {
        await this.deps.refresh()
        throw new ActionError(`${failed.length} ${failed.length === 1 ? 'message' : 'messages'} could not be moved. The folder was kept.`)
      }
    }
    await client.destroyMailbox(id)
    await this.deps.refresh()
  }
}
