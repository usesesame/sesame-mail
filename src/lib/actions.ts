import type { EmailPatch, EmailPlace, JmapClient } from './jmap'
import type { MailStore } from './mailStore'
import { dueToWake, folderNameProblem, junkChange, nextWakeTime, wakeKeyword, wakeKeywords } from './organise'
import type { MailMessage } from './types'

export interface MoveResult {
  moved: string[]
  failed: string[]
  target: string
  written: Map<string, Placing>
  previous: Map<string, string[]>
  previousKeywords: Map<string, Record<string, boolean>>
}

export interface Placing {
  mailboxIds: string[]
  keywords?: Record<string, boolean>
}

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

const ROLE_NAMES = { archive: 'Archive', snoozed: 'Snoozed' } as const

function isAsWritten(now: MailMessage, written: Placing | undefined): boolean {
  const boxes = new Set(now.mailboxIds)
  const keywords = new Set(now.keywords)
  return (
    written !== undefined &&
    boxes.size === written.mailboxIds.length &&
    written.mailboxIds.every((box) => boxes.has(box)) &&
    Object.entries(written.keywords ?? {}).every(([keyword, on]) => keywords.has(keyword) === on)
  )
}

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

  private unmoved(now: MailMessage, seen: MailMessage, boxes: string[], target: string): boolean {
    const { trash } = this.deps.store.ids
    const inBox = (message: MailMessage, box: string) => Boolean(message.mailboxIds?.includes(box))
    const binned = target !== trash && inBox(now, trash) && !inBox(seen, trash)
    return !binned && boxes.every((box) => inBox(now, box))
  }

  private async change(messages: MailMessage[], target: string, plan: (now: MailMessage, seen: MailMessage) => Placing | null): Promise<MoveResult> {
    const client = this.messageClient()
    const seen = new Map(messages.map((message) => [message.id, message]))
    const plans = new Map<string, { now: MailMessage; placing: Placing; storedIn: string[] | undefined }>()
    const planOne = (id: string, place: EmailPlace | null): Placing | null => {
      const before = seen.get(id)
      const now = before && { ...before, ...place }
      const placing = now ? plan(now, before) : null
      if (now && placing) plans.set(id, { now, placing, storedIn: this.deps.store.getBase(id)?.mailboxIds })
      return placing
    }
    const ids = [...seen.keys()]
    const { changed, failed } = client
      ? await client.changePlaces(ids, planOne, () => this.deps.client() === client)
      : { changed: ids.filter((id) => planOne(id, null)), failed: [] }
    const result: MoveResult = { moved: changed, failed, target, written: new Map(), previous: new Map(), previousKeywords: new Map() }
    let syncedMeanwhile = false
    for (const id of changed) {
      const { now, placing, storedIn } = plans.get(id)!
      if (this.deps.store.getBase(id)?.mailboxIds === storedIn) this.deps.store.placeLocal([id], () => placing.mailboxIds, placing.keywords)
      else syncedMeanwhile = true
      result.written.set(id, placing)
      result.previous.set(id, [...(now.mailboxIds ?? [])])
      if (placing.keywords) {
        const had = new Set(now.keywords ?? [])
        result.previousKeywords.set(id, Object.fromEntries(Object.keys(placing.keywords).map((keyword) => [keyword, had.has(keyword)])))
      }
    }
    if (client && (syncedMeanwhile || changed.length + failed.length < ids.length)) void this.deps.refresh().catch(() => undefined)
    return result
  }

  async move(seen: MailMessage[], target: string, from?: string): Promise<MoveResult> {
    if (!target) throw new ActionError('Destination mailbox is unavailable.')
    return this.change(seen, target, (now, before) => {
      if (!this.unmoved(now, before, from ? [from] : (before.mailboxIds ?? []), target)) return null
      const kept = from ? (now.mailboxIds ?? []).filter((box) => box !== from && box !== target) : []
      return { mailboxIds: [...kept, target] }
    })
  }

  undoMove(result: MoveResult): Promise<MoveResult> {
    return this.change(this.messages(result.moved), '', (now) => {
      const mailboxIds = result.previous.get(now.id)
      if (!mailboxIds?.length || !isAsWritten(now, result.written.get(now.id))) return null
      return { mailboxIds, keywords: result.previousKeywords.get(now.id) }
    })
  }

  async junk(ids: string[], toJunk: boolean): Promise<MoveResult> {
    const roles = { inbox: this.deps.store.ids.inbox, junk: this.deps.store.ids.junk }
    const target = toJunk ? roles.junk : roles.inbox
    if (!target) throw new ActionError(toJunk ? 'There is no Junk folder.' : 'There is no Inbox.')
    return this.change(this.messages(ids), target, (now, before) => {
      if (!this.unmoved(now, before, before.mailboxIds ?? [], target)) return null
      const change = junkChange(now, toJunk, roles)!
      return { mailboxIds: change.mailboxIds, keywords: { [change.add]: true, [change.remove]: false } }
    })
  }

  async destroyForever(messages: MailMessage[]): Promise<{ destroyed: string[]; failed: string[] }> {
    const client = this.messageClient()
    const { trash } = this.deps.store.ids
    const seen = new Map(messages.map((message) => [message.id, message.mailboxIds ?? []]))
    const onlyAsSeen = (id: string, now: string[]) => now.includes(trash) && now.every((box) => seen.get(id)?.includes(box))
    const ids = [...seen.keys()]
    const { changed, failed } = client
      ? await client.changePlaces(ids, (id, now) => (onlyAsSeen(id, now.mailboxIds) ? 'destroy' : null), () => this.deps.client() === client)
      : { changed: ids.filter((id) => onlyAsSeen(id, seen.get(id) ?? [])), failed: [] }
    this.deps.store.removeLocal(changed)
    if (client && changed.length + failed.length < ids.length) void this.deps.refresh().catch(() => undefined)
    return { destroyed: changed, failed }
  }

  async roleFolder(role: 'archive' | 'snoozed'): Promise<string> {
    const existing = this.deps.store.ids[role]
    if (existing) return existing
    const id = await this.requireClient().createMailbox({ name: ROLE_NAMES[role], role })
    await this.deps.refresh()
    return this.deps.store.ids[role] || id
  }

  async snooze(seen: MailMessage[], until: Date, from: string): Promise<MoveResult> {
    if (!(until.getTime() > Date.now())) throw new ActionError('Pick a time in the future.')
    const target = await this.roleFolder('snoozed')
    const wake = wakeKeyword(until)
    return this.change(seen, target, (message, before) => {
      if (!this.unmoved(message, before, before.mailboxIds ?? [], target)) return null
      const keywords: Record<string, boolean> = Object.fromEntries(wakeKeywords(message.keywords).map((keyword) => [keyword, false]))
      keywords[wake] = true
      if (!from || !message.mailboxIds?.includes(from)) {
        const kept = (message.mailboxIds ?? []).filter((box) => box !== target && (box === this.deps.store.ids.sent || box === this.deps.store.ids.archive))
        return { mailboxIds: [...kept, target], keywords }
      }
      const kept = (message.mailboxIds ?? []).filter((box) => box !== from && box !== target)
      return { mailboxIds: [...kept, target], keywords }
    })
  }

  nextWake(): number | null {
    return nextWakeTime(this.deps.store.list(), this.deps.store.ids.snoozed)
  }

  async wakeDue(now = Date.now()): Promise<string[]> {
    const snoozed = this.deps.store.ids.snoozed
    const inbox = this.deps.store.ids.inbox
    if (this.waking || !snoozed || !inbox || (!this.deps.client() && !this.deps.local)) return []
    const isDue = (message: MailMessage) => dueToWake([message], snoozed, now).length > 0 && !message.mailboxIds?.includes(this.deps.store.ids.trash)
    const due = this.deps.store.list().filter(isDue)
    if (!due.length) return []
    this.waking = true
    try {
      const result = await this.change(due, inbox, (message) => {
        if (!isDue(message)) return null
        const keywords = Object.fromEntries(wakeKeywords(message.keywords).map((keyword) => [keyword, false]))
        const kept = (message.mailboxIds ?? []).filter((box) => box !== snoozed && box !== inbox)
        return { mailboxIds: [...kept, inbox], keywords }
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
