import { baseRole, buildFolders, emptySystemIds, placeOf, type JmapMailboxRecord } from './mailboxes'
import type { FolderRole, MailFolder, MailMessage, SystemRole } from './types'

export interface StoreChange {
  upserted: string[]
  removed: string[]
  folders: boolean
}

type Listener = (change: StoreChange) => void

function timeOf(message: MailMessage): number {
  const value = Date.parse(message.receivedAt)
  return Number.isFinite(value) ? value : 0
}

function sameContent(previous: MailMessage, next: MailMessage): boolean {
  if (previous.from.email.trim().toLowerCase() !== next.from.email.trim().toLowerCase()) return false
  if (previous.blobId || next.blobId) return previous.blobId === next.blobId
  return (previous.pgpBlobId ?? '') === (next.pgpBlobId ?? '') && (previous.pgpArmor ?? '') === (next.pgpArmor ?? '')
}

export function mergeMetadata(previous: MailMessage | undefined, next: MailMessage): MailMessage {
  if (!previous || next.bodyLoaded || !previous.bodyLoaded || !sameContent(previous, next)) return next
  return {
    ...next,
    ...(previous.outerSubject !== undefined ? { subject: previous.subject, outerSubject: previous.outerSubject } : {}),
    bodyLoaded: true,
    textBody: previous.textBody,
    htmlBody: previous.htmlBody,
    preview: previous.preview,
    pgpArmor: previous.pgpArmor,
    pgpBlobId: previous.pgpBlobId ?? next.pgpBlobId,
    attachments: previous.attachments ?? next.attachments,
    decryptedAttachments: previous.decryptedAttachments,
    security: previous.security,
  }
}

export function pickBody(message: MailMessage): Partial<MailMessage> {
  return {
    textBody: message.textBody,
    htmlBody: message.htmlBody,
    preview: message.preview,
    pgpArmor: message.pgpArmor,
    pgpBlobId: message.pgpBlobId,
    attachments: message.attachments,
    security: message.security,
  }
}

export class MailStore {
  private base = new Map<string, MailMessage>()
  private overrides = new Map<string, Map<string, boolean>>()
  private pendingBase = new Map<string, MailMessage>()
  private sorted: MailMessage[] | null = null
  private listeners = new Set<Listener>()
  private records: JmapMailboxRecord[] = []
  private corrections: Array<{ seq: number; folderId: string; total: number; unread: number }> = []
  private localSeq = 0
  private localCounts: boolean
  folders: MailFolder[] = []
  ids: Record<SystemRole, string> = emptySystemIds()
  placeById = new Map<string, FolderRole>()
  version = 0

  constructor(options: { localCounts?: boolean } = {}) {
    this.localCounts = options.localCounts ?? false
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }

  private emit(change: StoreChange): void {
    this.version += 1
    this.sorted = null
    for (const listener of this.listeners) listener(change)
  }

  get size(): number {
    return this.base.size
  }

  has(id: string): boolean {
    return this.base.has(id)
  }

  get(id: string): MailMessage | undefined {
    const message = this.base.get(id)
    return message ? this.withOverrides(message) : undefined
  }

  getBase(id: string): MailMessage | undefined {
    return this.base.get(id)
  }

  messageIds(): string[] {
    return [...this.base.keys()]
  }

  private withOverrides(message: MailMessage): MailMessage {
    const pending = this.overrides.get(message.id)
    if (!pending) return message
    const keywords = new Set(message.keywords ?? [])
    for (const [keyword, on] of pending) {
      if (on) keywords.add(keyword)
      else keywords.delete(keyword)
    }
    return { ...message, keywords: [...keywords], unread: pending.has('$seen') ? !pending.get('$seen') : message.unread }
  }

  list(): MailMessage[] {
    if (!this.sorted) {
      this.sorted = [...this.base.values()]
        .map((message) => this.withOverrides(message))
        .sort((a, b) => timeOf(b) - timeOf(a) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    }
    return this.sorted
  }

  private addCorrection(folderId: string, total: number, unread: number): void {
    if (this.localCounts || (total === 0 && unread === 0)) return
    this.corrections.push({ seq: this.localSeq, folderId, total, unread })
  }

  private corrected(folderId: string, field: 'total' | 'unread'): number {
    let sum = 0
    for (const correction of this.corrections) if (correction.folderId === folderId) sum += correction[field]
    return sum
  }

  private setLocal(id: string, next: MailMessage): void {
    const previous = this.base.get(id)
    this.base.set(id, next)
    if (previous && this.pendingBase.get(id) === previous) this.pendingBase.set(id, next)
  }

  countMark(): number {
    return this.localSeq
  }

  acceptCounts(mark: number): void {
    const before = this.corrections.length
    this.corrections = this.corrections.filter((correction) => correction.seq > mark)
    if (this.corrections.length !== before) this.emit({ upserted: [], removed: [], folders: true })
  }

  setMailboxes(records: JmapMailboxRecord[], mark?: number): void {
    this.records = records
    if (mark !== undefined) this.corrections = this.corrections.filter((correction) => correction.seq > mark)
    const built = buildFolders(records)
    this.folders = built.folders
    this.ids = built.ids
    this.placeById = built.placeById
    const upserted: string[] = []
    for (const [id, message] of this.base) {
      if (!message.mailboxIds?.length) continue
      const place = placeOf(message.mailboxIds, this.placeById)
      if (place !== message.mailbox) {
        this.base.set(id, { ...message, mailbox: place })
        upserted.push(id)
      }
    }
    this.emit({ upserted, removed: [], folders: true })
  }

  mailboxRecords(): JmapMailboxRecord[] {
    return this.records
  }

  upsert(messages: MailMessage[]): void {
    if (messages.length === 0) return
    for (const next of messages) {
      const placed = next.mailboxIds?.length ? { ...next, mailbox: placeOf(next.mailboxIds, this.placeById) } : next
      this.base.set(next.id, mergeMetadata(this.base.get(next.id), placed))
    }
    this.emit({ upserted: messages.map((message) => message.id), removed: [], folders: false })
  }

  addBodies(messages: MailMessage[]): MailMessage[] {
    const added: string[] = []
    const changed: MailMessage[] = []
    for (const next of messages) {
      const current = this.base.get(next.id)
      if (!current || current.bodyLoaded) continue
      if (!sameContent(current, next)) {
        changed.push(next)
        continue
      }
      this.setLocal(next.id, { ...current, ...pickBody(next), bodyLoaded: true })
      added.push(next.id)
    }
    if (added.length) this.emit({ upserted: added, removed: [], folders: false })
    return changed
  }

  replace(message: MailMessage): void {
    const previous = this.base.get(message.id)
    const before = previous?.mailboxIds ?? []
    const after = message.mailboxIds ?? []
    const wasUnread = previous?.unread ? 1 : 0
    const isUnread = message.unread ? 1 : 0
    this.localSeq += 1
    for (const box of before) if (!after.includes(box)) this.addCorrection(box, -1, -wasUnread)
    for (const box of after) {
      if (!before.includes(box)) this.addCorrection(box, 1, isUnread)
      else if (wasUnread !== isUnread) this.addCorrection(box, 0, isUnread - wasUnread)
    }
    this.base.set(message.id, message)
    this.emit({ upserted: [message.id], removed: [], folders: false })
  }

  patch(id: string, update: (message: MailMessage) => MailMessage): boolean {
    const current = this.base.get(id)
    if (!current) return false
    this.setLocal(id, update(current))
    this.emit({ upserted: [id], removed: [], folders: false })
    return true
  }

  patchAll(update: (message: MailMessage) => MailMessage): void {
    const upserted: string[] = []
    for (const [id, message] of this.base) {
      const next = update(message)
      if (next !== message) {
        this.setLocal(id, next)
        upserted.push(id)
      }
    }
    if (upserted.length) this.emit({ upserted, removed: [], folders: false })
  }

  remove(ids: string[]): void {
    const removed = ids.filter((id) => this.base.delete(id))
    for (const id of removed) {
      this.overrides.delete(id)
      this.pendingBase.delete(id)
    }
    if (removed.length) this.emit({ upserted: [], removed, folders: false })
  }

  clear(): void {
    const removed = [...this.base.keys()]
    this.base.clear()
    this.overrides.clear()
    this.pendingBase.clear()
    this.corrections = []
    this.records = []
    this.folders = []
    this.ids = emptySystemIds()
    this.placeById = new Map()
    this.emit({ upserted: [], removed, folders: true })
  }

  removeLocal(ids: string[]): void {
    this.localSeq += 1
    for (const id of ids) {
      const current = this.get(id)
      if (!current) continue
      for (const box of current.mailboxIds ?? []) this.addCorrection(box, -1, current.unread ? -1 : 0)
    }
    this.remove(ids)
  }

  moveLocal(id: string, targetFolderId: string, fromFolderId?: string): void {
    const current = this.base.get(id)
    if (!current) return
    const kept = (current.mailboxIds ?? []).filter((box) => box !== fromFolderId && box !== targetFolderId)
    this.placeLocal([id], () => (fromFolderId ? [...kept, targetFolderId] : [targetFolderId]))
  }

  placeLocal(ids: string[], next: (message: MailMessage) => string[], keywords?: Record<string, boolean>): void {
    this.localSeq += 1
    const changed: string[] = []
    for (const id of ids) {
      const current = this.base.get(id)
      if (!current) continue
      const before = current.mailboxIds ?? []
      const mailboxIds = [...new Set(next(current))]
      const unread = this.withOverrides(current).unread ? 1 : 0
      for (const box of before) if (!mailboxIds.includes(box)) this.addCorrection(box, -1, -unread)
      for (const box of mailboxIds) if (!before.includes(box)) this.addCorrection(box, 1, unread)
      let nextKeywords = current.keywords
      if (keywords) {
        const set = new Set(current.keywords ?? [])
        for (const [keyword, on] of Object.entries(keywords)) {
          if (on) set.add(keyword)
          else set.delete(keyword)
        }
        nextKeywords = [...set]
      }
      this.setLocal(id, { ...current, mailboxIds, keywords: nextKeywords, mailbox: placeOf(mailboxIds, this.placeById) })
      changed.push(id)
    }
    if (changed.length) this.emit({ upserted: changed, removed: [], folders: false })
  }

  setPending(ids: string[], keyword: string, on: boolean): void {
    for (const id of ids) {
      if (!this.base.has(id)) continue
      const pending = this.overrides.get(id) ?? new Map<string, boolean>()
      pending.set(keyword, on)
      this.overrides.set(id, pending)
      this.pendingBase.set(id, this.base.get(id) as MailMessage)
    }
    this.emit({ upserted: ids, removed: [], folders: false })
  }

  settlePending(ids: string[], keyword: string, applied: boolean): void {
    this.localSeq += 1
    for (const id of ids) {
      const pending = this.overrides.get(id)
      if (!pending || !pending.has(keyword)) continue
      const on = pending.get(keyword) as boolean
      pending.delete(keyword)
      const baseline = this.pendingBase.get(id)
      if (pending.size === 0) {
        this.overrides.delete(id)
        this.pendingBase.delete(id)
      }
      const current = this.base.get(id)
      if (applied && current && current === baseline) {
        const keywords = new Set(current.keywords ?? [])
        if (on) keywords.add(keyword)
        else keywords.delete(keyword)
        const unread = keyword === '$seen' ? !on : current.unread
        if (unread !== current.unread) {
          for (const box of current.mailboxIds ?? []) this.addCorrection(box, 0, unread ? 1 : -1)
        }
        this.base.set(id, { ...current, keywords: [...keywords], unread })
      }
    }
    this.emit({ upserted: ids, removed: [], folders: false })
  }

  inFolder(message: MailMessage, folderId: string): boolean {
    return Boolean(folderId) && (message.mailboxIds?.includes(folderId) ?? false)
  }

  unreadCount(folderId: string): number {
    const folder = this.folders.find((item) => item.id === folderId)
    if (!folder) return 0
    if (this.localCounts) {
      let total = 0
      for (const message of this.base.values()) if (this.inFolder(message, folderId) && this.withOverrides(message).unread) total += 1
      return total
    }
    let count = folder.unreadEmails + this.corrected(folderId, 'unread')
    for (const [id, pending] of this.overrides) {
      if (!pending.has('$seen')) continue
      const message = this.pendingBase.get(id) ?? this.base.get(id)
      if (!message || !this.inFolder(message, folderId)) continue
      const readNow = pending.get('$seen') === true
      if (readNow && message.unread) count -= 1
      if (!readNow && !message.unread) count += 1
    }
    return Math.max(0, count)
  }

  totalCount(folderId: string): number {
    const folder = this.folders.find((item) => item.id === folderId)
    if (!folder) return 0
    if (this.localCounts) {
      let total = 0
      for (const message of this.base.values()) if (this.inFolder(message, folderId)) total += 1
      return total
    }
    return Math.max(0, folder.totalEmails + this.corrected(folderId, 'total'))
  }

  roleFolder(role: SystemRole): string {
    return this.ids[role]
  }

  baseRoleOf(message: MailMessage): ReturnType<typeof baseRole> {
    return baseRole(message.mailbox)
  }
}
