import type * as OpenPGP from 'openpgp'
import { cacheName, deleteMailCache, openMailCache, requestWriterLock, type MailCache, type WriterLock } from './cache'
import type { JmapClient } from './jmap'
import type { MailStore } from './mailStore'
import { PushChannel, type PushStatus, type PushTimers } from './push'
import { MailSync, SyncStoppedError } from './sync'

export const DELTA_DEBOUNCE_MS = 300
export const BACKFILL_INTERVAL_MS = 1500

export interface WorkspaceOptions {
  store: MailStore
  origin: string
  onSessionEnded(): void
  onPushStatus?(status: PushStatus): void
  visible?(): boolean
  factory?: IDBFactory | null
  locks?: LockManager
  timers?: PushTimers
  pageSize?: number
  afterSync?(): void
}

export class MailWorkspace {
  readonly store: MailStore
  sync: MailSync | null = null
  private push: PushChannel | null = null
  private cache: MailCache | null = null
  private writer: WriterLock | null = null
  private account = ''
  private client: JmapClient | null = null
  private generation = 0
  private cacheGeneration = 0
  private deltaTimer: ReturnType<typeof setTimeout> | null = null
  private backfillTimer: ReturnType<typeof setTimeout> | null = null
  private ended = false
  private readonly options: WorkspaceOptions

  constructor(options: WorkspaceOptions) {
    this.options = options
    this.store = options.store
  }

  get cacheOpen(): boolean {
    return Boolean(this.cache?.isOpen)
  }

  async start(client: JmapClient, account: string): Promise<void> {
    this.stop()
    const gen = ++this.generation
    this.ended = false
    this.account = account
    this.client = client
    this.store.clear()
    const sync = new MailSync({ client, store: this.store, pageSize: this.options.pageSize, onAuthFailure: () => this.sessionEnded(gen) })
    this.sync = sync
    await sync.start()
    if (gen !== this.generation) return
    const push = new PushChannel({
      open: (signal) => client.openEventStream(signal),
      onChange: () => this.scheduleDelta(),
      onAuthFailure: () => this.sessionEnded(gen),
      onStatus: this.options.onPushStatus,
      accountId: () => client.accountId,
      visible: this.options.visible,
      timers: this.options.timers,
    })
    this.push = push
    push.start()
    this.scheduleBackfill()
    this.options.afterSync?.()
  }

  stop(): void {
    this.generation += 1
    this.closeCache()
    this.push?.stop()
    this.push = null
    this.sync?.stop()
    this.sync = null
    this.client = null
    if (this.deltaTimer) clearTimeout(this.deltaTimer)
    if (this.backfillTimer) clearTimeout(this.backfillTimer)
    this.deltaTimer = null
    this.backfillTimer = null
  }

  async signOut(): Promise<void> {
    const account = this.account
    this.stop()
    this.account = ''
    this.store.clear()
    if (account) await deleteMailCache(this.options.origin, account, this.factory())
  }

  visibilityChanged(): void {
    this.push?.visibilityChanged()
    if (this.options.visible?.() !== false) this.scheduleBackfill()
  }

  private factory(): IDBFactory | null | undefined {
    return this.options.factory === undefined ? globalThis.indexedDB : this.options.factory
  }

  private sessionEnded(gen: number): void {
    if (gen !== this.generation || this.ended) return
    this.ended = true
    this.push?.stop()
    this.sync?.stop()
    this.closeCache()
    this.options.onSessionEnded()
  }

  async openCache(key: OpenPGP.PrivateKey): Promise<boolean> {
    const sync = this.sync
    const account = this.account
    if (!sync || !account) return false
    this.closeCache()
    const gen = this.generation
    const cacheGen = ++this.cacheGeneration
    const cache = await openMailCache({ origin: this.options.origin, account, key, factory: this.factory() })
    if (!cache) return false
    if (gen !== this.generation || cacheGen !== this.cacheGeneration || this.sync !== sync) {
      cache.close()
      return false
    }
    this.cache = cache
    const name = await cacheName(this.options.origin, account)
    if (cacheGen !== this.cacheGeneration) return false
    this.writer = requestWriterLock(
      name,
      () => {
        if (cacheGen !== this.cacheGeneration || !cache.isOpen || this.sync !== sync) return
        void cache
          .reload()
          .then((snapshot) => {
            if (cacheGen !== this.cacheGeneration || !cache.isOpen || this.sync !== sync) return
            return sync.attachPersistence(cache, snapshot)
          })
          .catch(() => undefined)
      },
      this.options.locks,
    )
    return true
  }

  closeCache(): void {
    this.cacheGeneration += 1
    this.sync?.detachPersistence()
    this.writer?.release()
    this.writer = null
    this.cache?.close()
    this.cache = null
  }

  private scheduleDelta(): void {
    if (this.deltaTimer || !this.sync) return
    this.deltaTimer = setTimeout(() => {
      this.deltaTimer = null
      void this.sync
        ?.delta()
        .then(() => this.options.afterSync?.())
        .catch(() => undefined)
    }, DELTA_DEBOUNCE_MS)
  }

  async refresh(): Promise<void> {
    if (!this.sync) return
    try {
      await this.sync.delta()
    } catch (err) {
      if (err instanceof SyncStoppedError) return
      throw err
    }
    this.options.afterSync?.()
  }

  async loadFolderMail(folderId: string, max = 2000): Promise<void> {
    const sync = this.sync
    const client = this.client
    if (!sync || !client) return
    await this.quiet(async () => {
      const { ids } = await client.emailIdsIn(folderId, max)
      await sync.loadMessages(ids)
    })
  }

  async loadThread(threadId: string): Promise<string[]> {
    const sync = this.sync
    const client = this.client
    if (!sync || !client) return []
    let ids: string[] = []
    await this.quiet(async () => {
      ids = await client.threadEmailIds(threadId)
      await sync.loadMessages(ids)
    })
    return ids
  }

  async openFolder(folderId: string): Promise<void> {
    await this.quiet(() => this.sync?.ensureFolder(folderId))
  }

  async loadMore(folderId: string): Promise<boolean> {
    let more = false
    await this.quiet(async () => {
      more = (await this.sync?.loadMore(folderId)) ?? false
    })
    return more
  }

  async loadBodies(ids: string[]): Promise<void> {
    await this.quiet(() => this.sync?.loadBodies(ids))
  }

  markSeen(ids: string[], seen: boolean): Promise<string[]> {
    return this.markKeyword(ids, '$seen', seen)
  }

  async markKeyword(ids: string[], keyword: string, on: boolean): Promise<string[]> {
    if (!this.sync) return []
    try {
      const failed = await this.sync.markKeyword(ids, keyword, on)
      this.scheduleDelta()
      return failed
    } catch (err) {
      if (err instanceof SyncStoppedError) return []
      return ids
    }
  }

  cutoff(folderId: string): number {
    return this.sync ? this.sync.cutoff(folderId) : Number.NEGATIVE_INFINITY
  }

  folderComplete(folderId: string): boolean {
    return this.sync?.pages[folderId]?.complete ?? true
  }

  everyFolderLoaded(): boolean {
    const sync = this.sync
    return !sync || this.store.folders.every((folder) => sync.pages[folder.id]?.complete === true)
  }

  async loadEverything(onProgress?: () => void): Promise<void> {
    const sync = this.sync
    if (!sync) return
    while (this.sync === sync && (await this.quietBool(() => sync.backfillStep()))) onProgress?.()
    const missing = this.store.messageIds().filter((id) => !this.store.getBase(id)?.bodyLoaded)
    for (let start = 0; start < missing.length && this.sync === sync; start += 100) {
      await this.quiet(() => sync.loadBodies(missing.slice(start, start + 100)))
      onProgress?.()
    }
  }

  private scheduleBackfill(): void {
    if (this.backfillTimer || !this.sync) return
    const sync = this.sync
    this.backfillTimer = setTimeout(() => {
      this.backfillTimer = null
      if (this.sync !== sync || this.options.visible?.() === false) return
      void this.quietBool(() => sync.backfillStep()).then((more) => {
        if (more && this.sync === sync) this.scheduleBackfill()
      })
    }, BACKFILL_INTERVAL_MS)
  }

  private async quiet(job: () => Promise<unknown> | undefined): Promise<void> {
    try {
      await job()
    } catch {
      return
    }
  }

  private async quietBool(job: () => Promise<boolean>): Promise<boolean> {
    try {
      return await job()
    } catch {
      return false
    }
  }
}
