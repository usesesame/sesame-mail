import type { EmailMove, EmailPatch, JmapClient, TrashDeletion } from './jmap'
import type { MailStore } from './mailStore'
import { dueToWake, folderNameProblem, nextWakeTime, wakeKeyword, wakeKeywords } from './organise'
import type { MailMessage } from './types'

export interface MoveResult {
  moved: string[]
  failed: string[]
  left: string[]
  undo: Map<string, EmailMove>
}

export type SeenMessage = Pick<MailMessage, 'id' | 'mailboxIds' | 'keywords'>

export interface ActionDeps {
  store: MailStore
  client(): JmapClient | null
  markKeyword(ids: string[], keyword: string, on: boolean): Promise<string[]>
  refresh(): Promise<void>
  local?: boolean
}

export const NEEDS_ACCOUNT = 'Sign in to use this.'
export const WAKE_GRACE_MS = 1000
export const WAKE_RETRY_MS = 30_000
const MAX_TIMER_MS = 2_147_483_647

export interface WakeClock {
  now(): number
  setTimeout(handler: () => void, ms: number): unknown
  clearTimeout(handle: unknown): void
}

const systemClock: WakeClock = {
  now: () => Date.now(),
  setTimeout: (handler, ms) => globalThis.setTimeout(handler, ms),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof setTimeout>),
}

export class WakeTimer {
  private handle: unknown = null
  private active = false

  constructor(
    private readonly next: () => number | null,
    private readonly wake: () => Promise<unknown>,
    private readonly clock: WakeClock = systemClock,
  ) {}

  arm(): void {
    this.clear()
    this.active = true
    const at = this.next()
    if (at === null) return
    const wait = at - this.clock.now()
    const delay = wait > 0 ? Math.min(wait + WAKE_GRACE_MS, MAX_TIMER_MS) : WAKE_RETRY_MS
    this.handle = this.clock.setTimeout(() => {
      this.handle = null
      void this.wake()
        .catch(() => undefined)
        .finally(() => {
          if (this.active) this.arm()
        })
    }, delay)
  }

  stop(): void {
    this.active = false
    this.clear()
  }

  private clear(): void {
    if (this.handle !== null) this.clock.clearTimeout(this.handle)
    this.handle = null
  }
}

export class ActionError extends Error {}

function reversed({ seen, mailboxIds, keywords = {} }: EmailMove): EmailMove {
  const changed = Object.entries(keywords)
  return {
    seen: { mailboxIds, keywords: [...seen.keywords.filter((keyword) => keywords[keyword] !== false), ...changed.filter(([, on]) => on).map(([keyword]) => keyword)] },
    mailboxIds: seen.mailboxIds,
    keywords: Object.fromEntries(changed.map(([keyword]) => [keyword, seen.keywords.includes(keyword)])),
  }
}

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

  messages(ids: string[]): MailMessage[] {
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

  private async apply(moves: Map<string, EmailMove>, refreshAfter = true): Promise<MoveResult> {
    const { store } = this.deps
    const client = this.messageClient()
    const shown = new Map([...moves.keys()].map((id) => [id, store.getBase(id)?.mailboxIds]))
    const { updated, failed, left } = client
      ? await client.moveAsSeen(moves, () => this.deps.client() === client)
      : { updated: [...moves.keys()], failed: [], left: [] }
    const unchanged = updated.filter((id) => store.getBase(id)?.mailboxIds === shown.get(id))
    for (const id of unchanged) store.placeLocal([id], () => moves.get(id)!.mailboxIds, moves.get(id)!.keywords)
    if (refreshAfter && unchanged.length + failed.length < moves.size) void this.deps.refresh().catch(() => undefined)
    return { moved: updated, failed, left, undo: new Map(updated.map((id) => [id, reversed(moves.get(id)!)])) }
  }

  private plan(messages: SeenMessage[], place: (boxes: string[], keywords: string[]) => Omit<EmailMove, 'seen'>): Map<string, EmailMove> {
    return new Map(messages.map(({ id, mailboxIds = [], keywords = [] }) => [id, { seen: { mailboxIds, keywords }, ...place(mailboxIds, keywords) }]))
  }

  async move(seen: SeenMessage[], target: string, from?: string): Promise<MoveResult> {
    if (!target) throw new ActionError('Destination mailbox is unavailable.')
    return this.apply(this.plan(seen, (boxes) => {
      const kept = from && boxes.includes(from) ? boxes.filter((box) => box !== from && box !== target) : []
      return { mailboxIds: [...kept, target] }
    }))
  }

  undoMove(result: MoveResult): Promise<MoveResult> {
    return this.apply(result.undo)
  }

  async junk(seen: SeenMessage[], toJunk: boolean): Promise<MoveResult> {
    const target = toJunk ? this.deps.store.ids.junk : this.deps.store.ids.inbox
    if (!target) throw new ActionError(toJunk ? 'There is no Junk folder.' : 'There is no Inbox.')
    return this.apply(this.plan(seen, () => ({ mailboxIds: [target], keywords: { $junk: toJunk, $notjunk: !toJunk } })))
  }

  async destroyForever(ids: string[]): Promise<TrashDeletion> {
    const client = this.messageClient()
    const result = client ? await client.deleteFromTrash(ids, this.deps.store.ids.trash, () => this.deps.client() === client) : { destroyed: this.messages(ids).map((message) => message.id), kept: [], failed: [] }
    this.deps.store.removeLocal(result.destroyed)
    if (result.kept.length) void this.deps.refresh().catch(() => undefined)
    return result
  }

  async roleFolder(role: 'archive' | 'snoozed'): Promise<string> {
    const existing = this.deps.store.ids[role]
    if (existing) return existing
    const id = await this.requireClient().createMailbox({ name: ROLE_NAMES[role], role })
    await this.deps.refresh()
    return this.deps.store.ids[role] || id
  }

  async snooze(seen: SeenMessage[], until: Date, from: string): Promise<MoveResult> {
    if (!(until.getTime() > Date.now())) throw new ActionError('Pick a time in the future.')
    const target = await this.roleFolder('snoozed')
    const { sent, archive } = this.deps.store.ids
    return this.apply(this.plan(seen, (boxes, had) => {
      const keywords: Record<string, boolean> = Object.fromEntries(wakeKeywords(had).map((keyword) => [keyword, false]))
      keywords[wakeKeyword(until)] = true
      const stays = (box: string) => (from && boxes.includes(from) ? box !== from : box === sent || box === archive)
      return { mailboxIds: [...boxes.filter((box) => box !== target && stays(box)), target], keywords }
    }))
  }

  nextWake(): number | null {
    return nextWakeTime(this.deps.store.list(), this.deps.store.ids.snoozed)
  }

  async wakeDue(now = Date.now()): Promise<string[]> {
    const snoozed = this.deps.store.ids.snoozed
    const inbox = this.deps.store.ids.inbox
    if (this.waking || !snoozed || !inbox || (!this.deps.client() && !this.deps.local)) return []
    const due = dueToWake(this.deps.store.list(), snoozed, now)
    if (!due.length) return []
    this.waking = true
    try {
      const moves = this.plan(due, (boxes, had) => ({
        mailboxIds: [...boxes.filter((box) => box !== snoozed && box !== inbox), inbox],
        keywords: Object.fromEntries(wakeKeywords(had).map((keyword) => [keyword, false])),
      }))
      const result = await this.apply(moves, false)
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
