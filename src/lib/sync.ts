import { isAuthFailure, JmapMethodError, type ChangesResult, type EmailBatch, type JmapEmailRecord, type MailboxSnapshot, type QueryPage } from './jmap'
import type { JmapMailboxRecord } from './mailboxes'
import type { MailStore, StoreChange } from './mailStore'
import type { FolderRole, MailMessage } from './types'

export interface SyncClient {
  getMailboxes(): Promise<MailboxSnapshot>
  mailboxChanges(sinceState: string, maxChanges?: number): Promise<ChangesResult>
  emailChanges(sinceState: string, maxChanges?: number): Promise<ChangesResult>
  emailState(): Promise<string>
  queryMailbox(mailboxId: string, options: { anchor?: string; limit: number }): Promise<QueryPage>
  getEmails(ids: string[], withBody?: boolean): Promise<EmailBatch>
  mapRecords(records: JmapEmailRecord[], placeById: Map<string, FolderRole>, withBody: boolean): Promise<MailMessage[]>
  setKeyword(ids: string[], keyword: string, on: boolean): Promise<{ updated: string[]; failed: string[] }>
}

export interface SyncStates {
  email: string
  mailbox: string
}

export interface PageState {
  complete: boolean
  oldest?: string
}

export interface SyncSnapshot {
  states: SyncStates
  pages: Record<string, PageState>
  mailboxes: JmapMailboxRecord[]
  messages: MailMessage[]
}

export interface SyncPersistence {
  write(input: {
    upserts: MailMessage[]
    removals: string[]
    mailboxes: JmapMailboxRecord[] | null
    states: SyncStates
    pages: Record<string, PageState>
  }): Promise<void>
  readBodies?(messages: MailMessage[]): Promise<Map<string, Partial<MailMessage>>>
}

export const PAGE_SIZE = 100
const MAX_CHANGE_ROUNDS = 100
const MAX_CHANGES_PER_CALL = 256

export class MailSync {
  readonly store: MailStore
  states: SyncStates = { email: '', mailbox: '' }
  pages: Record<string, PageState> = {}
  private readonly client: SyncClient
  private readonly pageSize: number
  private readonly onAuthFailure: () => void
  private queue: Promise<unknown> = Promise.resolve()
  private stopped = false
  private persistence: SyncPersistence | null = null
  private persistenceGen = 0
  private dirty = new Set<string>()
  private removedDirty = new Set<string>()
  private mailboxesDirty = false
  private flushTimer: ReturnType<typeof setTimeout> | null = null
  private unsubscribe: () => void
  private authFailed = false
  private lastWritten = ''

  constructor(deps: { client: SyncClient; store: MailStore; pageSize?: number; onAuthFailure?: () => void }) {
    this.client = deps.client
    this.store = deps.store
    this.pageSize = deps.pageSize ?? PAGE_SIZE
    this.onAuthFailure = deps.onAuthFailure ?? (() => undefined)
    this.unsubscribe = this.store.subscribe((change) => this.track(change))
  }

  get running(): boolean {
    return !this.stopped
  }

  private track(change: StoreChange): void {
    if (!this.persistence) return
    for (const id of change.upserted) {
      this.dirty.add(id)
      this.removedDirty.delete(id)
    }
    for (const id of change.removed) {
      this.removedDirty.add(id)
      this.dirty.delete(id)
    }
    if (change.folders) this.mailboxesDirty = true
    this.scheduleFlush()
  }

  private scheduleFlush(): void {
    if (this.flushTimer || this.stopped) return
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null
      void this.enqueue(() => this.flush())
    }, 400)
  }

  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(async () => {
      if (this.stopped) throw new SyncStoppedError()
      try {
        return await job()
      } catch (err) {
        if (isAuthFailure(err)) this.failAuth()
        throw err
      }
    })
    this.queue = run.catch(() => undefined)
    return run
  }

  private failAuth(): void {
    if (this.authFailed) return
    this.authFailed = true
    this.stop()
    this.onAuthFailure()
  }

  stop(): void {
    this.stopped = true
    this.persistence = null
    this.persistenceGen += 1
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
    this.unsubscribe()
  }

  private guard(): void {
    if (this.stopped) throw new SyncStoppedError()
  }

  start(): Promise<void> {
    return this.enqueue(async () => {
      const mark = this.store.countMark()
      const boxes = await this.client.getMailboxes()
      this.guard()
      this.store.setMailboxes(boxes.list, mark)
      this.states.mailbox = boxes.state
      const first = this.store.ids.inbox || this.store.folders[0]?.id
      if (!first) {
        this.states.email = await this.client.emailState()
        return
      }
      const page = await this.client.queryMailbox(first, { limit: this.pageSize })
      this.guard()
      this.states.email = page.state
      await this.applyPage(first, page)
      await this.flush()
    })
  }

  private async applyPage(folderId: string, page: QueryPage): Promise<void> {
    const messages = await this.client.mapRecords(page.records, this.store.placeById, false)
    this.guard()
    this.store.upsert(messages)
    const oldest = page.ids.at(-1)
    const previous = this.pages[folderId]
    this.pages[folderId] = { complete: page.ids.length < page.limit, oldest: oldest ?? previous?.oldest }
  }

  delta(): Promise<void> {
    return this.enqueue(() => this.runDelta(this.states.email))
  }

  private async runDelta(sinceEmail: string): Promise<void> {
    await this.syncMailboxes()
    if (!sinceEmail) {
      await this.resyncEmails()
      await this.flush()
      return
    }
    let state = sinceEmail
    const changed = new Set<string>()
    const destroyed = new Set<string>()
    let rounds = 0
    try {
      for (;;) {
        const result = await this.client.emailChanges(state, MAX_CHANGES_PER_CALL)
        this.guard()
        for (const id of [...result.created, ...result.updated]) {
          changed.add(id)
          destroyed.delete(id)
        }
        for (const id of result.destroyed) {
          destroyed.add(id)
          changed.delete(id)
        }
        state = result.newState
        rounds += 1
        if (!result.hasMoreChanges) break
        if (rounds >= MAX_CHANGE_ROUNDS) throw new JmapMethodError('cannotCalculateChanges')
      }
    } catch (err) {
      if (err instanceof JmapMethodError && err.type === 'cannotCalculateChanges') {
        await this.resyncEmails()
        await this.flush()
        return
      }
      throw err
    }
    if (changed.size) {
      const batch = await this.client.getEmails([...changed])
      this.guard()
      const messages = await this.client.mapRecords(batch.records, this.store.placeById, false)
      this.guard()
      const found = new Set(messages.map((message) => message.id))
      for (const id of changed) if (!found.has(id)) destroyed.add(id)
      this.store.upsert(messages)
    }
    if (destroyed.size) this.store.remove([...destroyed])
    this.states.email = state
    await this.flush()
  }

  private async syncMailboxes(): Promise<void> {
    const mark = this.store.countMark()
    if (this.states.mailbox) {
      try {
        const result = await this.client.mailboxChanges(this.states.mailbox, MAX_CHANGES_PER_CALL)
        this.guard()
        if (result.newState === this.states.mailbox && !result.hasMoreChanges) {
          this.store.acceptCounts(mark)
          return
        }
      } catch (err) {
        if (!(err instanceof JmapMethodError)) throw err
      }
    }
    const boxes = await this.client.getMailboxes()
    this.guard()
    this.store.setMailboxes(boxes.list, mark)
    this.states.mailbox = boxes.state
  }

  private async resyncEmails(): Promise<void> {
    const state = await this.client.emailState()
    this.guard()
    const known = this.store.messageIds()
    if (known.length) {
      const batch = await this.client.getEmails(known)
      this.guard()
      const messages = await this.client.mapRecords(batch.records, this.store.placeById, false)
      this.guard()
      const found = new Set(messages.map((message) => message.id))
      this.store.upsert(messages)
      this.store.remove(known.filter((id) => !found.has(id)))
    }
    for (const folderId of Object.keys(this.pages)) {
      if (!this.store.folders.some((folder) => folder.id === folderId)) {
        delete this.pages[folderId]
        continue
      }
      const page = await this.client.queryMailbox(folderId, { limit: this.pageSize })
      this.guard()
      const messages = await this.client.mapRecords(page.records, this.store.placeById, false)
      this.guard()
      this.store.upsert(messages)
    }
    this.states.email = state
  }

  loadMessages(ids: string[]): Promise<void> {
    return this.enqueue(async () => {
      const missing = [...new Set(ids)].filter((id) => !this.store.has(id))
      if (!missing.length) return
      const batch = await this.client.getEmails(missing)
      this.guard()
      const messages = await this.client.mapRecords(batch.records, this.store.placeById, false)
      this.guard()
      this.store.upsert(messages)
      await this.flush()
    })
  }

  ensureFolder(folderId: string): Promise<void> {
    if (this.pages[folderId]) return Promise.resolve()
    return this.loadMore(folderId).then(() => undefined)
  }

  loadMore(folderId: string): Promise<boolean> {
    return this.enqueue(async () => {
      if (!this.store.folders.some((folder) => folder.id === folderId)) return false
      const current = this.pages[folderId]
      if (current?.complete) return false
      let page: QueryPage
      try {
        page = await this.client.queryMailbox(folderId, { anchor: current?.oldest, limit: this.pageSize })
      } catch (err) {
        if (!(err instanceof JmapMethodError && err.type === 'anchorNotFound')) throw err
        page = await this.client.queryMailbox(folderId, { limit: this.pageSize })
        this.pages[folderId] = { complete: false }
      }
      this.guard()
      if (!this.states.email) this.states.email = page.state
      await this.applyPage(folderId, page)
      await this.flush()
      return !this.pages[folderId]?.complete
    })
  }

  cutoff(folderId: string): number {
    const page = this.pages[folderId]
    if (!page || page.complete || !page.oldest) return Number.NEGATIVE_INFINITY
    const oldest = this.store.getBase(page.oldest)
    if (!oldest) return Number.NEGATIVE_INFINITY
    const time = Date.parse(oldest.receivedAt)
    return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY
  }

  async backfillStep(): Promise<boolean> {
    const next = this.store.folders.find((folder) => !this.pages[folder.id]?.complete)
    if (!next || this.stopped) return false
    await this.loadMore(next.id)
    return this.store.folders.some((folder) => !this.pages[folder.id]?.complete)
  }

  loadBodies(ids: string[]): Promise<void> {
    return this.enqueue(async () => {
      let wanted = ids.filter((id) => {
        const message = this.store.getBase(id)
        return message && !message.bodyLoaded
      })
      if (!wanted.length) return
      const persistence = this.persistence
      if (persistence?.readBodies) {
        const gen = this.persistenceGen
        const cached = await persistence.readBodies(wanted.map((id) => this.store.getBase(id)).filter((message): message is MailMessage => Boolean(message)))
        this.guard()
        if (gen === this.persistenceGen && cached.size) {
          const filled: MailMessage[] = []
          for (const [id, body] of cached) {
            const current = this.store.getBase(id)
            if (current && !current.bodyLoaded) filled.push({ ...current, ...body, bodyLoaded: true })
          }
          this.store.addBodies(filled)
          wanted = wanted.filter((id) => !this.store.getBase(id)?.bodyLoaded)
          if (!wanted.length) return
        }
      }
      const batch = await this.client.getEmails(wanted, true)
      this.guard()
      const messages = await this.client.mapRecords(batch.records, this.store.placeById, true)
      this.guard()
      this.store.upsert(this.store.addBodies(messages))
      await this.flush()
    })
  }

  markSeen(ids: string[], seen: boolean): Promise<string[]> {
    return this.markKeyword(ids, '$seen', seen)
  }

  async markKeyword(ids: string[], keyword: string, on: boolean): Promise<string[]> {
    const targets = ids.filter((id) => {
      const message = this.store.get(id)
      if (!message) return false
      return keyword === '$seen' ? message.unread === on : (message.keywords ?? []).includes(keyword) !== on
    })
    if (!targets.length) return []
    this.store.setPending(targets, keyword, on)
    try {
      const { updated, failed } = await this.client.setKeyword(targets, keyword, on)
      this.store.settlePending(updated, keyword, true)
      this.store.settlePending(failed, keyword, false)
      return failed
    } catch (err) {
      this.store.settlePending(targets, keyword, false)
      if (isAuthFailure(err)) this.failAuth()
      throw err
    }
  }

  attachPersistence(persistence: SyncPersistence, cached: SyncSnapshot | null): Promise<void> {
    return this.enqueue(async () => {
      if (cached) {
        if (!this.store.folders.length && cached.mailboxes.length) this.store.setMailboxes(cached.mailboxes)
        const fresh: MailMessage[] = []
        const bodies: MailMessage[] = []
        for (const message of cached.messages) {
          const existing = this.store.getBase(message.id)
          if (!existing) fresh.push(message)
          else if (!existing.bodyLoaded && message.bodyLoaded) bodies.push(message)
        }
        this.store.upsert(fresh)
        this.store.addBodies(bodies)
        for (const [folderId, page] of Object.entries(cached.pages)) {
          const current = this.pages[folderId]
          if (!current || page.complete || (!current.complete && page.oldest && this.isOlder(page.oldest, current.oldest))) this.pages[folderId] = page
        }
      }
      const gen = ++this.persistenceGen
      this.persistence = persistence
      this.lastWritten = ''
      this.dirty = new Set(this.store.messageIds())
      this.removedDirty = new Set()
      this.mailboxesDirty = true
      if (cached?.states.email) await this.runDelta(cached.states.email)
      if (gen === this.persistenceGen) await this.flush()
    })
  }

  private isOlder(candidate: string, current: string | undefined): boolean {
    if (!current) return true
    const a = this.store.getBase(candidate)
    const b = this.store.getBase(current)
    if (!a || !b) return false
    return Date.parse(a.receivedAt) < Date.parse(b.receivedAt)
  }

  detachPersistence(): void {
    this.persistence = null
    this.persistenceGen += 1
    this.dirty.clear()
    this.removedDirty.clear()
    this.mailboxesDirty = false
    if (this.flushTimer) clearTimeout(this.flushTimer)
    this.flushTimer = null
  }

  private async flush(): Promise<void> {
    const persistence = this.persistence
    if (!persistence) return
    const gen = this.persistenceGen
    const upserts = [...this.dirty].map((id) => this.store.getBase(id)).filter((message): message is MailMessage => Boolean(message))
    const removals = [...this.removedDirty]
    const mailboxes = this.mailboxesDirty ? this.store.mailboxRecords() : null
    this.dirty.clear()
    this.removedDirty.clear()
    this.mailboxesDirty = false
    const marker = JSON.stringify([this.states, this.pages])
    if (!upserts.length && !removals.length && !mailboxes && marker === this.lastWritten) return
    try {
      await persistence.write({ upserts, removals, mailboxes, states: { ...this.states }, pages: { ...this.pages } })
      if (gen === this.persistenceGen) this.lastWritten = marker
    } catch {
      if (gen !== this.persistenceGen) return
      for (const message of upserts) this.dirty.add(message.id)
      for (const id of removals) this.removedDirty.add(id)
      if (mailboxes) this.mailboxesDirty = true
    }
  }
}

export class SyncStoppedError extends Error {
  constructor() {
    super('Sync stopped.')
    this.name = 'SyncStoppedError'
  }
}
