// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { JmapClient } from '../src/lib/jmap'
import { MailStore } from '../src/lib/mailStore'
import { MailSync, SyncStoppedError, type SyncPersistence } from '../src/lib/sync'
import { JmapModel } from './support/jmapModel'

function setup(options: { pageSize?: number; model?: JmapModel } = {}) {
  const model = options.model ?? new JmapModel()
  const client = new JmapClient('https://mail.example.test', 'fictional-token', model.fetch)
  const store = new MailStore()
  const onAuthFailure = vi.fn()
  const sync = new MailSync({ client, store, pageSize: options.pageSize ?? 3, onAuthFailure })
  return { model, client, store, sync, onAuthFailure }
}

function inboxIds(store: MailStore): string[] {
  return store.list().filter((message) => store.inFolder(message, 'in')).map((message) => message.id)
}

function memoryPersistence() {
  const writes: Array<Parameters<SyncPersistence['write']>[0]> = []
  const persistence: SyncPersistence = {
    async write(input) {
      writes.push(structuredClone(input))
    },
  }
  return { writes, persistence }
}

describe('mail sync', () => {
  it('loads server folders, including Junk and custom folders, and the first inbox page', async () => {
    const { model, store, sync } = setup()
    const projects = model.addMailbox('Projects')
    model.addMailbox('Receipts', null, projects)
    for (let i = 0; i < 5; i += 1) model.deliver({ minutes: i })
    await sync.start()
    expect(store.folders.map((folder) => [folder.name, folder.role, folder.depth])).toEqual([
      ['Inbox', 'inbox', 0],
      ['Sent Items', 'sent', 0],
      ['Drafts', 'drafts', 0],
      ['Junk Mail', 'junk', 0],
      ['Deleted Items', 'trash', 0],
      ['Projects', 'folder', 0],
      ['Receipts', 'folder', 1],
    ])
    expect(inboxIds(store)).toHaveLength(3)
    expect(store.unreadCount('in')).toBe(5)
    expect(sync.pages.in.complete).toBe(false)
  })

  it('pages older mail with an anchor and has no duplicates or gaps when new mail arrives', async () => {
    const { model, store, sync } = setup()
    const ids = Array.from({ length: 7 }, (_, i) => model.deliver({ minutes: i }))
    await sync.start()
    model.deliver({ minutes: 100 })
    await sync.loadMore('in')
    await sync.loadMore('in')
    expect(sync.pages.in.complete).toBe(true)
    await sync.delta()
    expect(new Set(inboxIds(store)).size).toBe(8)
    expect(inboxIds(store).filter((id) => ids.includes(id))).toHaveLength(7)
  })

  it('starts a fresh first page when the anchor is gone', async () => {
    const { model, store, sync } = setup()
    for (let i = 0; i < 7; i += 1) model.deliver({ minutes: i })
    await sync.start()
    model.destroy(sync.pages.in.oldest!)
    await sync.loadMore('in')
    expect(model.methods.filter((method) => method === 'Email/query')).toHaveLength(3)
    expect(store.list().length).toBeGreaterThanOrEqual(3)
    expect(sync.pages.in.complete).toBe(false)
  })

  it('asks again while hasMoreChanges is set and saves the state only after every page', async () => {
    const { model, store, sync } = setup()
    await sync.start()
    const { writes, persistence } = memoryPersistence()
    await sync.attachPersistence(persistence, null)
    const start = sync.states.email
    for (let i = 0; i < 600; i += 1) model.deliver({ minutes: i })
    let failAfter = 2
    model.hook = (method) => {
      if (method === 'Email/changes' && --failAfter < 0) throw new Error('network')
    }
    await expect(sync.delta()).rejects.toThrow()
    expect(sync.states.email).toBe(start)
    expect(writes.every((write) => write.states.email === start)).toBe(true)
    model.hook = null
    await sync.delta()
    expect(sync.states.email).toBe(`s${model.emailState}`)
    expect(store.size).toBe(600)
    expect(writes.at(-1)!.states.email).toBe(`s${model.emailState}`)
  })

  it('reloads metadata and drops vanished mail when changes cannot be calculated', async () => {
    const { model, store, sync } = setup()
    const keep = model.deliver({ minutes: 1 })
    const gone = model.deliver({ minutes: 2 })
    await sync.start()
    model.destroy(gone)
    model.deliver({ minutes: 3 })
    model.oldestEmailState = model.emailState
    await sync.delta()
    expect(store.has(gone)).toBe(false)
    expect(store.has(keep)).toBe(true)
    expect(store.size).toBe(2)
    expect(sync.states.email).toBe(`s${model.emailState}`)
  })

  it('runs overlapping syncs one at a time without going back in state', async () => {
    const { model, store, sync } = setup()
    for (let i = 0; i < 4; i += 1) model.deliver({ minutes: i })
    await sync.start()
    const seen: string[] = []
    let active = 0
    let maxActive = 0
    model.hook = async () => {
      active += 1
      maxActive = Math.max(maxActive, active)
      await new Promise((resolve) => setTimeout(resolve, 1))
      active -= 1
    }
    model.deliver({ minutes: 50 })
    const runs = [sync.delta(), sync.loadMore('in'), sync.delta(), sync.ensureFolder('ju')]
    model.deliver({ minutes: 60 })
    runs.push(sync.delta())
    const watcher = setInterval(() => seen.push(sync.states.email), 0)
    await Promise.all(runs)
    clearInterval(watcher)
    expect(maxActive).toBe(1)
    const numbers = seen.map((state) => Number(state.slice(1)))
    expect(numbers).toEqual([...numbers].sort((a, b) => a - b))
    expect(store.size).toBe(6)
  })

  it('moves mail between folders and updates both counts from the server', async () => {
    const { model, store, sync } = setup()
    const id = model.deliver({ minutes: 1 })
    model.deliver({ minutes: 2 })
    const projects = model.addMailbox('Projects')
    await sync.start()
    expect(store.unreadCount('in')).toBe(2)
    model.update(id, (email) => {
      email.mailboxIds = { [projects]: true }
    })
    await sync.delta()
    const moved = store.get(id)!
    expect(store.inFolder(moved, projects)).toBe(true)
    expect(store.inFolder(moved, 'in')).toBe(false)
    expect(moved.mailbox).toBe('folder')
    expect(store.unreadCount('in')).toBe(1)
    expect(store.unreadCount(projects)).toBe(1)
  })

  it('removes a message destroyed elsewhere', async () => {
    const { model, store, sync } = setup()
    const id = model.deliver({ minutes: 1 })
    await sync.start()
    model.destroy(id)
    await sync.delta()
    expect(store.has(id)).toBe(false)
  })

  it('sets $seen on the server and shows the change at once', async () => {
    const { model, store, sync } = setup()
    const id = model.deliver({ minutes: 1 })
    await sync.start()
    const saving = sync.markSeen([id], true)
    expect(store.get(id)!.unread).toBe(false)
    expect(store.unreadCount('in')).toBe(0)
    expect(await saving).toEqual([])
    expect(store.unreadCount('in')).toBe(0)
    expect(model.emails.get(id)!.keywords.$seen).toBe(true)
    await sync.delta()
    expect(store.get(id)!.unread).toBe(false)
    expect(store.unreadCount('in')).toBe(0)
  })

  it('keeps the lowered count when the body loads while the read mark is saving', async () => {
    const { model, store, sync } = setup()
    const id = model.deliver({ minutes: 1 })
    await sync.start()
    let release!: () => void
    model.hook = async (method) => {
      if (method !== 'Email/set') return
      model.hook = null
      await new Promise<void>((resolve) => (release = resolve))
    }
    const saving = sync.markSeen([id], true)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    await sync.loadBodies([id])
    expect(store.get(id)!.bodyLoaded).toBe(true)
    release()
    expect(await saving).toEqual([])
    expect(store.get(id)!.unread).toBe(false)
    expect(store.get(id)!.bodyLoaded).toBe(true)
    expect(store.unreadCount('in')).toBe(0)
    await sync.delta()
    expect(store.unreadCount('in')).toBe(0)
  })

  it('settles the count when a sync already saw a read mark whose reply came late', async () => {
    const model = new JmapModel()
    let hold: Promise<void> | null = null
    let release!: () => void
    const original = model.fetch
    model.fetch = async (input, init) => {
      const response = await original(input, init)
      if (typeof init?.body === 'string' && init.body.includes('"Email/set"') && !hold) {
        hold = new Promise<void>((resolve) => (release = resolve))
        await hold
      }
      return response
    }
    const { store, sync } = setup({ model })
    const id = model.deliver({ minutes: 1 })
    model.deliver({ minutes: 2 })
    await sync.start()
    expect(store.unreadCount('in')).toBe(2)
    const saving = sync.markSeen([id], true)
    await vi.waitFor(() => expect(hold).not.toBeNull())
    await sync.delta()
    release()
    expect(await saving).toEqual([])
    await sync.delta()
    expect(store.unreadCount('in')).toBe(1)
  })

  it('drops a read mark correction once a later sync finds the folder counts unchanged', async () => {
    const model = new JmapModel()
    const original = model.fetch
    let holdSet = false
    let holdChanges = false
    let releaseSet!: () => void
    let releaseChanges!: () => void
    const setHeld = new Promise<void>((resolve) => (releaseSet = resolve))
    const changesHeld = new Promise<void>((resolve) => (releaseChanges = resolve))
    let setWaiting = false
    let changesWaiting = false
    model.fetch = async (input, init) => {
      const body = typeof init?.body === 'string' ? init.body : ''
      if (holdChanges && body.includes('"Email/changes"')) {
        holdChanges = false
        changesWaiting = true
        await changesHeld
      }
      const response = await original(input, init)
      if (holdSet && body.includes('"Email/set"')) {
        holdSet = false
        setWaiting = true
        await setHeld
      }
      return response
    }
    const { store, sync } = setup({ model })
    const id = model.deliver({ minutes: 1 })
    model.deliver({ minutes: 2 })
    await sync.start()
    expect(store.unreadCount('in')).toBe(2)
    holdSet = true
    const saving = sync.markSeen([id], true)
    await vi.waitFor(() => expect(setWaiting).toBe(true))
    holdChanges = true
    const racing = sync.delta()
    await vi.waitFor(() => expect(changesWaiting).toBe(true))
    releaseSet()
    expect(await saving).toEqual([])
    releaseChanges()
    await racing
    await sync.delta()
    expect(store.unreadCount('in')).toBe(1)
  })

  it('restores the row when saving $seen fails', async () => {
    const { model, store, sync } = setup()
    const id = model.deliver({ minutes: 1 })
    await sync.start()
    model.failKeywordIds.add(id)
    expect(await sync.markSeen([id], true)).toEqual([id])
    expect(store.get(id)!.unread).toBe(true)
    expect(store.unreadCount('in')).toBe(1)
  })

  it('lets a newer change from elsewhere win over a read mark that is still saving', async () => {
    const { model, store, sync } = setup()
    const id = model.deliver({ minutes: 1 })
    await sync.start()
    let release!: () => void
    model.hook = async (method) => {
      if (method !== 'Email/set') return
      model.hook = null
      await new Promise<void>((resolve) => (release = resolve))
    }
    const saving = sync.markSeen([id], true)
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    model.update(id, (email) => {
      email.keywords = { $seen: true }
    })
    model.update(id, (email) => {
      email.keywords = {}
    })
    await sync.delta()
    release()
    await saving
    expect(store.get(id)!.unread).toBe(true)
  })

  it('stops all work once on 401 and does not retry', async () => {
    const { model, sync, onAuthFailure } = setup()
    await sync.start()
    model.httpStatus = 401
    await expect(sync.delta()).rejects.toThrow()
    await expect(sync.delta()).rejects.toBeInstanceOf(SyncStoppedError)
    await expect(sync.loadMore('in')).rejects.toBeInstanceOf(SyncStoppedError)
    expect(onAuthFailure).toHaveBeenCalledTimes(1)
    expect(sync.running).toBe(false)
  })

  it('drops a result that arrives after stop and writes nothing after detach', async () => {
    const { model, store, sync } = setup()
    await sync.start()
    const { writes, persistence } = memoryPersistence()
    await sync.attachPersistence(persistence, null)
    const before = writes.length
    let release!: () => void
    model.hook = async (method, args) => {
      if (method === 'Email/get' && Array.isArray(args.ids) && args.ids.length) await new Promise<void>((resolve) => (release = resolve))
    }
    model.deliver({ minutes: 5 })
    const running = sync.delta()
    await vi.waitFor(() => expect(release).toBeTypeOf('function'))
    sync.detachPersistence()
    sync.stop()
    model.hook = null
    release()
    await expect(running).rejects.toBeInstanceOf(SyncStoppedError)
    expect(store.size).toBe(0)
    expect(writes.length).toBe(before)
  })

  it('loads a body on open and keeps it across later metadata updates', async () => {
    const { model, store, sync } = setup()
    const id = model.deliver({ minutes: 1, text: 'Full body text' })
    await sync.start()
    expect(store.get(id)!.bodyLoaded).toBeFalsy()
    await sync.loadBodies([id])
    expect(store.get(id)!.textBody).toBe('Full body text')
    model.update(id, (email) => {
      email.keywords.$flagged = true
    })
    await sync.delta()
    expect(store.get(id)!.textBody).toBe('Full body text')
    expect(store.get(id)!.keywords).toContain('$flagged')
  })

  it('leaves out records with unsafe ids or ids nobody asked for', async () => {
    const { model, store, sync } = setup()
    model.deliver({ minutes: 1 })
    const original = model.fetch
    model.fetch = async (input, init) => {
      const response = await original(input, init)
      if (String(input).endsWith('/jmap/session')) return response
      const data = (await response.json()) as { methodResponses: Array<[string, Record<string, unknown>, string]> }
      for (const [name, payload] of data.methodResponses) {
        if (name === 'Email/get' && Array.isArray(payload.list)) {
          payload.list.push({ id: '../evil', mailboxIds: { in: true }, receivedAt: '2026-11-01T00:00:00Z' })
          payload.list.push({ id: 'unasked', mailboxIds: { in: true }, receivedAt: '2026-11-01T00:00:00Z' })
          payload.list.push(null)
        }
        if (name === 'Mailbox/get' && Array.isArray(payload.list)) {
          payload.list.push({ id: 'bad id!', name: 'Bad', role: null })
          payload.list.push({ id: 'x2', name: 'Bad‮name', role: null })
        }
      }
      return Response.json(data)
    }
    const client = new JmapClient('https://mail.example.test', 'fictional-token', model.fetch)
    const strict = new MailSync({ client, store, pageSize: 3 })
    await strict.start()
    expect(store.size).toBe(1)
    expect(store.has('../evil')).toBe(false)
    expect(store.has('unasked')).toBe(false)
    expect(store.folders.some((folder) => folder.id === 'bad id!')).toBe(false)
    expect(store.folders.every((folder) => !/[‮]/.test(folder.name))).toBe(true)
    model.deliver({ minutes: 2 })
    await strict.delta()
    expect(store.size).toBe(2)
    expect(store.has('unasked')).toBe(false)
    expect(store.has('../evil')).toBe(false)
    sync.stop()
  })

  it('continues from a cached state and takes cached bodies before asking the server', async () => {
    const first = setup()
    const id = first.model.deliver({ minutes: 1, text: 'Cached body' })
    await first.sync.start()
    await first.sync.loadBodies([id])
    const snapshot = {
      states: { ...first.sync.states },
      pages: structuredClone(first.sync.pages),
      mailboxes: first.store.mailboxRecords(),
      messages: first.store.list().map((message) => ({ ...message, textBody: '', htmlBody: undefined, bodyLoaded: false })),
    }
    const later = first.model.deliver({ minutes: 2 })
    const second = setup({ model: first.model })
    const readBodies = vi.fn(async () => new Map([[id, { textBody: 'Cached body', bodyLoaded: true }]]))
    const { persistence } = memoryPersistence()
    first.model.methods = []
    await second.sync.attachPersistence({ ...persistence, readBodies }, snapshot)
    expect(second.store.has(later)).toBe(true)
    expect(first.model.methods).not.toContain('Email/query')
    await second.sync.loadBodies([id])
    expect(readBodies).toHaveBeenCalledTimes(1)
    expect(second.store.get(id)!.textBody).toBe('Cached body')
    expect(first.model.methods.filter((method) => method === 'Email/get')).toHaveLength(1)
  })
})
