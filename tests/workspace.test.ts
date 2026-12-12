// @vitest-environment node
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { IDBFactory } from 'fake-indexeddb'
import type * as OpenPGP from 'openpgp'
import { cacheName, openMailCache } from '../src/lib/cache'
import { JmapClient } from '../src/lib/jmap'
import { MailStore } from '../src/lib/mailStore'
import { generateLocalKeyPair, unlockPrivateKey } from '../src/lib/pgp'
import type { PushTimers } from '../src/lib/push'
import { MailWorkspace } from '../src/lib/workspace'
import { JmapModel } from './support/jmapModel'

const ORIGIN = 'https://mail.example.test'
const inertTimers: PushTimers = { setTimeout: () => 0, clearTimeout: () => undefined, random: () => 1 }
let ada: OpenPGP.PrivateKey
let grace: OpenPGP.PrivateKey
const running: MailWorkspace[] = []

beforeAll(async () => {
  const make = async (email: string) => {
    const pair = await generateLocalKeyPair('Test', email, 'fictional workspace passphrase')
    return unlockPrivateKey(pair.privateKeyArmored, 'fictional workspace passphrase')
  }
  ada = await make('ada@mail.example.test')
  grace = await make('grace@mail.example.test')
}, 30_000)

afterEach(() => {
  for (const workspace of running.splice(0)) workspace.stop()
})

function make(options: { factory: IDBFactory; model?: JmapModel; locks?: LockManager; onSessionEnded?: () => void; afterSync?: () => void }) {
  const model = options.model ?? new JmapModel()
  const store = new MailStore()
  const workspace = new MailWorkspace({
    store,
    origin: ORIGIN,
    onSessionEnded: options.onSessionEnded ?? (() => undefined),
    factory: options.factory,
    locks: options.locks,
    timers: inertTimers,
    afterSync: options.afterSync,
  })
  running.push(workspace)
  const client = new JmapClient(ORIGIN, 'fictional-token', model.fetch)
  return { model, store, workspace, client }
}

async function cachedIds(factory: IDBFactory, account: string, key: OpenPGP.PrivateKey): Promise<string[]> {
  const cache = await openMailCache({ origin: ORIGIN, account, key, factory })
  const ids = cache?.snapshot?.messages.map((message) => message.id).sort() ?? []
  cache?.close()
  return ids
}

describe('mail workspace', () => {
  it('fills the cache once the key opens and stops writing when it locks', async () => {
    const factory = new IDBFactory()
    const { model, workspace, client } = make({ factory })
    const first = model.deliver({ minutes: 1 })
    await workspace.start(client, 'ada@mail.example.test')
    expect(await workspace.openCache(ada)).toBe(true)
    await vi.waitFor(async () => expect(await cachedIds(factory, 'ada@mail.example.test', ada)).toEqual([first]))
    workspace.closeCache()
    expect(workspace.cacheOpen).toBe(false)
    const second = model.deliver({ minutes: 2 })
    await workspace.refresh()
    expect(workspace.store.has(second)).toBe(true)
    expect(await cachedIds(factory, 'ada@mail.example.test', ada)).toEqual([first])
    await workspace.openCache(ada)
    await vi.waitFor(async () => expect(await cachedIds(factory, 'ada@mail.example.test', ada)).toEqual([first, second].sort()))
  })

  it('never shows another account cache on the same browser', async () => {
    const factory = new IDBFactory()
    const one = make({ factory })
    one.model.deliver({ id: 'adaonly', minutes: 1 })
    await one.workspace.start(one.client, 'ada@mail.example.test')
    await one.workspace.openCache(ada)
    await vi.waitFor(async () => expect(await cachedIds(factory, 'ada@mail.example.test', ada)).toEqual(['adaonly']))
    one.workspace.stop()
    const two = make({ factory })
    two.model.deliver({ id: 'graceonly', minutes: 1 })
    await two.workspace.start(two.client, 'grace@mail.example.test')
    await two.workspace.openCache(grace)
    await vi.waitFor(async () => expect(await cachedIds(factory, 'grace@mail.example.test', grace)).toEqual(['graceonly']))
    expect(two.store.has('adaonly')).toBe(false)
  })

  it('deletes the cache on sign out', async () => {
    const factory = new IDBFactory()
    const { model, workspace, client } = make({ factory })
    model.deliver({ minutes: 1 })
    await workspace.start(client, 'ada@mail.example.test')
    await workspace.openCache(ada)
    await vi.waitFor(async () => expect((await cachedIds(factory, 'ada@mail.example.test', ada)).length).toBe(1))
    await workspace.signOut()
    expect(workspace.store.size).toBe(0)
    const names = (await factory.databases()).map((entry) => entry.name)
    expect(names).not.toContain(await cacheName(ORIGIN, 'ada@mail.example.test'))
  })

  it('writes nothing to the cache after a sign out that lands during a sync', async () => {
    const factory = new IDBFactory()
    const { model, workspace, client } = make({ factory })
    model.deliver({ minutes: 1 })
    await workspace.start(client, 'ada@mail.example.test')
    await workspace.openCache(ada)
    await vi.waitFor(async () => expect((await cachedIds(factory, 'ada@mail.example.test', ada)).length).toBe(1))
    let release!: () => void
    let held = false
    model.hook = async (method) => {
      if (method !== 'Email/get' || held) return
      held = true
      await new Promise<void>((resolve) => {
        release = resolve
      })
    }
    model.deliver({ minutes: 2 })
    const refreshing = workspace.refresh().catch(() => undefined)
    await vi.waitFor(() => expect(held).toBe(true))
    await workspace.signOut()
    release()
    await refreshing
    await new Promise((resolve) => setTimeout(resolve, 50))
    const names = (await factory.databases()).map((entry) => entry.name)
    expect(names).not.toContain(await cacheName(ORIGIN, 'ada@mail.example.test'))
  })

  it('checks the server again soon after a read mark saves', async () => {
    const factory = new IDBFactory()
    const { model, workspace, client } = make({ factory })
    const id = model.deliver({ minutes: 1 })
    await workspace.start(client, 'ada@mail.example.test')
    const methods: string[] = []
    model.hook = async (method) => {
      methods.push(method)
    }
    expect(await workspace.markSeen([id], true)).toEqual([])
    await vi.waitFor(() => expect(methods).toContain('Mailbox/changes'), { timeout: 2000 })
  })

  it('loads every message of a conversation, including ones outside the open folder', async () => {
    const factory = new IDBFactory()
    const { model, workspace, client } = make({ factory })
    const first = model.deliver({ minutes: 1, threadId: 'tplans' })
    const filed = model.deliver({ minutes: 2, threadId: 'tplans', mailbox: model.addMailbox('Archive', 'archive') })
    model.deliver({ minutes: 3, threadId: 'tother' })
    await workspace.start(client, 'ada@mail.example.test')
    expect(workspace.store.has(filed)).toBe(false)
    expect((await workspace.loadThread('tplans')).sort()).toEqual([first, filed].sort())
    expect(workspace.store.has(filed)).toBe(true)
    workspace.stop()
    expect(await workspace.loadThread('tplans')).toEqual([])
  })

  it('runs the after sync step after each refresh', async () => {
    const factory = new IDBFactory()
    const afterSync = vi.fn()
    const { workspace, client } = make({ factory, afterSync })
    await workspace.start(client, 'ada@mail.example.test')
    const before = afterSync.mock.calls.length
    await workspace.refresh()
    expect(afterSync.mock.calls.length).toBe(before + 1)
  })

  it('reports an ended session once and stops background work', async () => {
    const factory = new IDBFactory()
    const onSessionEnded = vi.fn()
    const { model, workspace, client } = make({ factory, onSessionEnded })
    await workspace.start(client, 'ada@mail.example.test')
    model.httpStatus = 401
    await expect(workspace.refresh()).rejects.toThrow()
    await workspace.refresh()
    await workspace.loadMore('in')
    expect(onSessionEnded).toHaveBeenCalledTimes(1)
    expect(workspace.sync?.running).toBe(false)
  })

  it('lets only one tab write the cache and hands over when it stops', async () => {
    const factory = new IDBFactory()
    const holders = new Map<string, Array<() => void>>()
    const busy = new Set<string>()
    const locks = {
      request(name: string, options: { signal?: AbortSignal }, callback: () => Promise<void>) {
        return new Promise<void>((resolve) => {
          const run = async () => {
            if (options.signal?.aborted) return resolve()
            busy.add(name)
            await callback()
            busy.delete(name)
            resolve()
            holders.get(name)?.shift()?.()
          }
          if (busy.has(name)) holders.set(name, [...(holders.get(name) ?? []), () => void run()])
          else void run()
        })
      },
    } as unknown as LockManager
    const model = new JmapModel()
    model.deliver({ id: 'shared1', minutes: 1 })
    const tabA = make({ factory, model, locks })
    const tabB = make({ factory, model, locks })
    await tabA.workspace.start(tabA.client, 'ada@mail.example.test')
    await tabB.workspace.start(tabB.client, 'ada@mail.example.test')
    await tabA.workspace.openCache(ada)
    await tabB.workspace.openCache(ada)
    const attachB = vi.spyOn(tabB.workspace.sync!, 'attachPersistence')
    await vi.waitFor(async () => expect(await cachedIds(factory, 'ada@mail.example.test', ada)).toEqual(['shared1']))
    expect(attachB).not.toHaveBeenCalled()
    model.deliver({ id: 'shared2', minutes: 2 })
    await tabA.workspace.refresh()
    await tabA.workspace.loadBodies(['shared2'])
    expect(tabA.store.get('shared2')?.bodyLoaded).toBe(true)
    await vi.waitFor(async () => expect(await cachedIds(factory, 'ada@mail.example.test', ada)).toEqual(['shared1', 'shared2']))
    tabA.workspace.stop()
    await vi.waitFor(() => expect(attachB).toHaveBeenCalledTimes(1))
    const [persistence, snapshot] = attachB.mock.calls[0]
    const cache = persistence as unknown as { hasBody(id: string): boolean }
    expect(snapshot?.messages.map((message) => message.id).sort()).toEqual(['shared1', 'shared2'])
    expect(cache.hasBody('shared2')).toBe(true)
  })
})
