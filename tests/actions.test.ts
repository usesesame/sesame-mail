// @vitest-environment node
import { describe, expect, it, vi } from 'vitest'
import { MailActions, WAKE_GRACE_MS, WAKE_RETRY_MS, WakeTimer, type WakeClock } from '../src/lib/actions'
import { JmapClient } from '../src/lib/jmap'
import { LiveTokens, RENEW_EARLY_MS } from '../src/lib/liveTokens'
import { MailStore } from '../src/lib/mailStore'
import { nextWakeTime, wakeKeyword } from '../src/lib/organise'
import { MailSync } from '../src/lib/sync'
import { JmapModel } from './support/jmapModel'

async function setup(prepare?: (model: JmapModel) => void) {
  const model = new JmapModel()
  prepare?.(model)
  const client = new JmapClient('https://mail.example.test', 'fictional-token', model.fetch)
  const store = new MailStore()
  const sync = new MailSync({ client, store, pageSize: 50 })
  await sync.start()
  while (await sync.backfillStep()) {
    /* empty */
  }
  const connection: { client: JmapClient | null } = { client }
  const actions = new MailActions({
    store,
    client: () => connection.client,
    markKeyword: (ids, keyword, on) => sync.markKeyword(ids, keyword, on),
    refresh: () => sync.delta(),
  })
  return { model, client, connection, store, sync, actions }
}

const MAY_HAVE_MOVED = 'Some mail may have moved. Check the folder.'

describe('mail actions', () => {
  it('stars and unstars on the server and restores the row when the save fails', async () => {
    const { model, store, actions } = await setup((m) => {
      m.deliver({ id: 'e1', minutes: 1 })
      m.deliver({ id: 'e2', minutes: 2 })
    })
    model.failKeywordIds.add('e2')
    expect(await actions.setKeyword(['e1', 'e2'], '$flagged', true)).toEqual(['e2'])
    expect(model.emails.get('e1')!.keywords.$flagged).toBe(true)
    expect(store.get('e1')!.keywords).toContain('$flagged')
    expect(store.get('e2')!.keywords ?? []).not.toContain('$flagged')
    expect(await actions.setKeyword(['e1'], '$flagged', false)).toEqual([])
    expect(model.emails.get('e1')!.keywords.$flagged).toBeUndefined()
  })

  it('moves in batches the server takes and reports the ones that failed', async () => {
    const { model, store, actions } = await setup((m) => {
      m.maxObjectsInSet = 3
      for (let i = 0; i < 8; i += 1) m.deliver({ id: `e${i}`, minutes: i })
    })
    const projects = model.addMailbox('Projects')
    await actions.roleFolder('archive')
    const archive = store.ids.archive
    model.failKeywordIds.add('e5')
    let sets = 0
    model.hook = (method) => {
      if (method === 'Email/set') sets += 1
    }
    const result = await actions.move(actions.messages(['e0', 'e1', 'e2', 'e3', 'e4', 'e5', 'e6', 'e7']), archive, 'in')
    expect(sets).toBe(3)
    expect(result.failed).toEqual(['e5'])
    expect(result.moved).toHaveLength(7)
    expect(model.emails.get('e0')!.mailboxIds).toEqual({ [archive]: true })
    expect(store.inFolder(store.get('e5')!, 'in')).toBe(true)
    expect(projects).toBeTruthy()
  })

  it('changes only the selected messages when mail arrives during a bulk move', async () => {
    const { model, actions, store } = await setup((m) => {
      m.deliver({ id: 'e1', minutes: 1 })
      m.deliver({ id: 'e2', minutes: 2 })
    })
    const archive = await actions.roleFolder('archive')
    model.hook = (method) => {
      if (method === 'Email/set' && !model.emails.has('late')) model.deliver({ id: 'late', minutes: 3 })
    }
    await actions.move(actions.messages(['e1']), archive, 'in')
    expect(model.emails.get('late')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e2')!.mailboxIds).toEqual({ in: true })
    expect(store.inFolder(store.get('e1')!, archive)).toBe(true)
  })

  it('undoes a move only for messages still in the target', async () => {
    const { model, actions, store, sync } = await setup((m) => {
      m.deliver({ id: 'e1', minutes: 1 })
      m.deliver({ id: 'e2', minutes: 2 })
    })
    const projects = await actions.createFolder('Projects')
    const archive = await actions.roleFolder('archive')
    const result = await actions.move(actions.messages(['e1', 'e2']), archive, 'in')
    model.update('e2', (email) => {
      email.mailboxIds = { [projects]: true }
    })
    await sync.delta()
    const undone = await actions.undoMove(result)
    expect(undone.moved).toEqual(['e1'])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e2')!.mailboxIds).toEqual({ [projects]: true })
    expect(store.inFolder(store.get('e1')!, 'in')).toBe(true)
  })

  it.each(['Bills', 'Trash'])('leaves a message that another device just moved to %s and moves the others', async (name) => {
    const { model, actions, store } = await setup((m) => {
      for (const id of ['e1', 'e2', 'e3', 'e4', 'gone']) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    const other = name === 'Trash' ? store.ids.trash : await actions.createFolder(name)
    model.update('e2', (email) => { email.mailboxIds = { [other]: true } })
    model.update('e4', (email) => { email.mailboxIds = { [other]: true } })
    model.destroy('gone')
    const fromInbox = await actions.move(actions.messages(['e1', 'e2', 'gone']), archive, 'in')
    const fromSearch = await actions.move(actions.messages(['e3', 'e4']), archive)
    expect([fromInbox.moved, fromInbox.failed, fromSearch.moved, fromSearch.failed]).toEqual([['e1'], [], ['e3'], []])
    for (const id of ['e1', 'e3']) expect(model.emails.get(id)!.mailboxIds).toEqual({ [archive]: true })
    for (const id of ['e2', 'e4']) expect(model.emails.get(id)!.mailboxIds).toEqual({ [other]: true })
    await vi.waitFor(() => expect(store.get('e4')!.mailboxIds).toEqual([other]))
    expect(store.has('gone')).toBe(false)
  })

  it('leaves a message alone that just got another folder, and keeps that folder on the next try', async () => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const archive = await actions.roleFolder('archive')
    const bills = await actions.createFolder('Bills')
    model.update('e1', (email) => { email.mailboxIds = { in: true, [bills]: true } })
    expect((await actions.move(actions.messages(['e1']), archive, 'in')).left).toEqual(['e1'])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ in: true, [bills]: true })
    await vi.waitFor(() => expect(store.get('e1')!.mailboxIds).toHaveLength(2))
    expect((await actions.move(actions.messages(['e1']), archive, 'in')).moved).toEqual(['e1'])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [archive]: true, [bills]: true })
  })

  it.each([
    ['Archive', 'Trash'],
    ['Trash', 'Bills'],
    ['Snoozed', 'Trash'],
    ['Snoozed', 'Bills'],
    ['waking', 'Trash'],
    ['Undo', 'Bills'],
  ])('leaves a message where another device put it between the look up and the change, for %s against %s', async (ask, name) => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const archive = await actions.roleFolder('archive')
    await actions.roleFolder('snoozed')
    const other = name === 'Trash' ? store.ids.trash : await actions.createFolder(name)
    const until = new Date(Date.now() + 60_000)
    if (ask === 'waking') await actions.snooze(actions.messages(['e1']), until, 'in')
    const undoable = ask === 'Undo' ? await actions.move(actions.messages(['e1']), archive, 'in') : null
    model.hook = (method) => {
      if (method !== 'Email/set') return
      model.hook = null
      model.update('e1', (email) => { email.mailboxIds = { [other]: true } })
    }
    if (undoable) await actions.undoMove(undoable)
    else if (ask === 'Snoozed') await actions.snooze(actions.messages(['e1']), until, 'in')
    else if (ask === 'waking') await actions.wakeDue(until.getTime() + 1)
    else await actions.move(actions.messages(['e1']), ask === 'Trash' ? store.ids.trash : archive, 'in')
    expect(model.hook).toBeNull()
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [other]: true })
  })

  it('leaves a message alone that another device also put in Trash', async () => {
    const { model, actions, store } = await setup((m) => {
      for (const id of ['kept', 'binned', 'woken', 'undone']) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    const until = new Date(Date.now() + 60_000)
    await actions.snooze(actions.messages(['woken']), until, 'in')
    const undoable = await actions.move(actions.messages(['undone']), archive, 'in')
    const [kept, binned] = [actions.messages(['kept']), actions.messages(['binned'])]
    for (const id of model.emails.keys()) model.update(id, (email) => { email.mailboxIds.tr = true })
    expect(await actions.wakeDue(until.getTime() + 1)).toEqual([])
    expect((await actions.move(kept, archive, 'in')).left).toEqual(['kept'])
    expect((await actions.move(binned, store.ids.trash, 'in')).left).toEqual(['binned'])
    expect((await actions.undoMove(undoable)).left).toEqual(['undone'])
    expect(model.emails.get('kept')!.mailboxIds).toEqual({ in: true, tr: true })
    expect(model.emails.get('undone')!.mailboxIds).toEqual({ [archive]: true, tr: true })
    expect(model.emails.get('binned')!.mailboxIds).toEqual({ in: true, tr: true })
    expect(model.emails.get('woken')!.mailboxIds).toEqual({ [store.ids.snoozed]: true, tr: true })
  })

  it('takes a message out of Trash', async () => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', mailbox: 'tr', minutes: 1 }))
    expect((await actions.move(actions.messages(['e1']), 'in', store.ids.trash)).moved).toEqual(['e1'])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ in: true })
  })

  it('moves mail while new mail keeps arriving, and says so when it never gets through', async () => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const archive = await actions.roleFolder('archive')
    let arriving = 5
    model.hook = (method) => {
      if (method === 'Email/set' && arriving-- > 0) model.deliver()
    }
    expect((await actions.move(actions.messages(['e1']), archive, 'in')).moved).toEqual(['e1'])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [archive]: true })
    arriving = Infinity
    const before = model.methods.length
    const stuck = await actions.move(actions.messages(['e1']), 'in', archive)
    expect([stuck.moved, stuck.failed]).toEqual([[], ['e1']])
    expect(model.methods.slice(before).filter((method) => method === 'Email/set')).toHaveLength(10)
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [archive]: true })
    expect(store.get('e1')!.mailboxIds).toEqual([archive])
  })

  it.each(['Archive', 'Inbox'])('shows a message in %s where another device put it back before a large move was answered', async (from) => {
    const { model, actions, store, sync } = await setup((m) => {
      m.maxObjectsInSet = 1
      for (const id of ['e1', 'e2']) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    const box = from === 'Archive' ? archive : 'in'
    if (from === 'Archive') await actions.move(actions.messages(['e1', 'e2']), archive, 'in')
    model.hook = async (method) => {
      if (method !== 'Email/set' || !model.emails.get('e1')!.mailboxIds.tr) return
      model.hook = null
      model.update('e1', (email) => { email.mailboxIds = { [box]: true } })
      await sync.delta()
    }
    const result = await actions.move(actions.messages(['e1', 'e2']), store.ids.trash, box)
    expect(model.hook).toBeNull()
    expect(result.moved).toEqual(['e1', 'e2'])
    await vi.waitFor(() => expect(store.get('e2')!.mailboxIds).toEqual([store.ids.trash]))
    expect(store.get('e1')!.mailboxIds).toEqual([box])
    const back = await actions.undoMove(result)
    expect([back.moved, back.left]).toEqual([['e2'], ['e1']])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [box]: true })
  })

  it('looks again after a move when a sync came in between', async () => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const archive = await actions.roleFolder('archive')
    const before = store.get('e1')!
    model.hook = (method) => {
      if (method !== 'Email/set') return
      model.hook = null
      store.upsert([{ ...before, mailboxIds: ['in'] }])
    }
    expect((await actions.move(actions.messages(['e1']), archive, 'in')).moved).toEqual(['e1'])
    await vi.waitFor(() => expect(store.get('e1')!.mailboxIds).toEqual([archive]))
  })

  it('leaves the mail of the next account alone when a move finishes after sign out', async () => {
    const { model, connection, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const archive = await actions.roleFolder('archive')
    connection.client = new JmapClient('https://mail.example.test', 'fictional-token', async (url, init) => {
      const response = await model.fetch(url, init)
      if (String(init?.body).includes('"Email/set"')) {
        connection.client = new JmapClient('https://mail.example.test', 'other-token', model.fetch)
        const [next] = actions.messages(['e1'])
        store.clear()
        store.upsert([{ ...next, mailboxIds: ['in'] }])
      }
      return response
    })
    await actions.move(actions.messages(['e1']), archive, 'in')
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [archive]: true })
    expect(store.get('e1')!.mailboxIds).toEqual(['in'])
  })

  it('undoes nothing that another device has changed since', async () => {
    const { model, actions, store } = await setup((m) => {
      for (const id of ['filed', 'later']) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    const bills = await actions.createFolder('Bills')
    const later = wakeKeyword(new Date(Date.now() + 3_600_000))
    const filed = await actions.move(actions.messages(['filed']), archive, 'in')
    const snoozed = await actions.snooze(actions.messages(['later']), new Date(Date.now() + 60_000), 'in')
    model.update('filed', (email) => { email.mailboxIds[bills] = true })
    model.update('later', (email) => { email.keywords = { [later]: true } })
    for (const result of [filed, snoozed]) expect((await actions.undoMove(result)).moved).toEqual([])
    expect(model.emails.get('filed')!.mailboxIds).toEqual({ [archive]: true, [bills]: true })
    expect(model.emails.get('later')!).toMatchObject({ mailboxIds: { [store.ids.snoozed]: true }, keywords: { [later]: true } })
  })

  it('leaves a snooze that it can not end to the timer', async () => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const until = new Date(Date.now() + 60_000)
    await actions.snooze(actions.messages(['e1']), until, 'in')
    model.update('e1', (email) => { email.mailboxIds.tr = true })
    const before = model.methods.length
    expect(await actions.wakeDue(until.getTime() + 1)).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(model.methods.slice(before)).toEqual(['Email/get'])
    expect(store.get('e1')!.mailboxIds).toEqual([store.ids.snoozed])
  })

  it('leaves a message in Trash on Undo, unless the move put it there', async () => {
    const { model, actions, store, sync } = await setup((m) => {
      for (const id of ['archived', 'binned']) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    const archived = await actions.move(actions.messages(['archived']), archive, 'in')
    const binned = await actions.move(actions.messages(['binned']), store.ids.trash, 'in')
    model.update('archived', (email) => { email.mailboxIds.tr = true })
    await sync.delta()
    expect((await actions.undoMove(archived)).moved).toEqual([])
    expect((await actions.undoMove(binned)).moved).toEqual(['binned'])
    expect(model.emails.get('archived')!.mailboxIds).toEqual({ [archive]: true, tr: true })
    expect(model.emails.get('binned')!.mailboxIds).toEqual({ in: true })
  })

  it('leaves mail alone in Undo, spam, Snooze and waking when another device just moved it', async () => {
    const { model, actions } = await setup((m) => {
      for (const id of ['undone', 'spam', 'later', 'woken']) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    const until = new Date(Date.now() + 60_000)
    const moved = await actions.move(actions.messages(['undone']), archive, 'in')
    await actions.snooze(actions.messages(['woken']), until, 'in')
    for (const id of model.emails.keys()) model.update(id, (email) => { email.mailboxIds = { tr: true } })
    expect((await actions.undoMove(moved)).moved).toEqual([])
    expect((await actions.junk(actions.messages(['spam']), true)).moved).toEqual([])
    expect((await actions.snooze(actions.messages(['later']), until, 'in')).moved).toEqual([])
    expect(await actions.wakeDue(until.getTime() + 1)).toEqual([])
    for (const email of model.emails.values()) expect(email.mailboxIds).toEqual({ tr: true })
  })

  it('keeps a message snoozed when another device just gave it a later time', async () => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const until = new Date(Date.now() + 60_000)
    const later = wakeKeyword(new Date(Date.now() + 3_600_000))
    await actions.snooze(actions.messages(['e1']), until, 'in')
    model.update('e1', (email) => { email.keywords = { [later]: true } })
    expect(await actions.wakeDue(until.getTime() + 1)).toEqual([])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [store.ids.snoozed]: true })
    expect(model.emails.get('e1')!.keywords).toEqual({ [later]: true })
  })

  it('does not ask again at once when the server refuses to end a snooze', async () => {
    const { model, actions } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const until = new Date(Date.now() + 60_000)
    await actions.snooze(actions.messages(['e1']), until, 'in')
    model.failKeywordIds.add('e1')
    const before = model.methods.length
    expect(await actions.wakeDue(until.getTime() + 1)).toEqual([])
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(model.methods.slice(before)).toEqual(['Email/get', 'Email/set'])
  })

  it('leaves a message alone that moved while the Snoozed folder was being made', async () => {
    const { model, actions } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const bills = await actions.createFolder('Bills')
    model.hook = (method) => {
      if (method === 'Mailbox/set') model.update('e1', (email) => { email.mailboxIds = { [bills]: true } })
    }
    expect((await actions.snooze(actions.messages(['e1']), new Date(Date.now() + 60_000), 'in')).moved).toEqual([])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [bills]: true })
  })

  it.each([
    ['no mail', { state: 's1' }],
    ['no state', { list: [{ id: 'e1', mailboxIds: { in: true }, keywords: {} }], notFound: [] }],
    ['a message missing', { state: 's1', list: [], notFound: [] }],
    ['the same message twice', { state: 's1', list: [{ id: 'e1', mailboxIds: { in: true, bills: true }, keywords: {} }, { id: 'e1', mailboxIds: { in: true }, keywords: {} }], notFound: [] }],
    ['a message that is both there and missing', { state: 's1', list: [{ id: 'e1', mailboxIds: { in: true }, keywords: {} }], notFound: ['e1'] }],
    ['a message nobody asked for', { state: 's1', list: [{ id: 'e1', mailboxIds: { in: true }, keywords: {} }, { id: 'e2', mailboxIds: { in: true }, keywords: {} }], notFound: [] }],
    ['a message without folders', { state: 's1', list: [{ id: 'e1', mailboxIds: {}, keywords: {} }], notFound: [] }],
    ['a broken folder', { state: 's1', list: [{ id: 'e1', mailboxIds: { in: true, bills: 'yes' }, keywords: {} }], notFound: [] }],
    ['an unsafe folder', { state: 's1', list: [{ id: 'e1', mailboxIds: { in: true, '../x': true }, keywords: {} }], notFound: [] }],
    ['broken keywords', { state: 's1', list: [{ id: 'e1', mailboxIds: { in: true }, keywords: null }], notFound: [] }],
  ])('moves nothing when the look up answers with %s', async (_, answer) => {
    const { model, connection, actions } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const archive = await actions.roleFolder('archive')
    connection.client = new JmapClient('https://mail.example.test', 'fictional-token', async (url, init) =>
      String(init?.body).includes('"Email/get"')
        ? new Response(JSON.stringify({ methodResponses: [['Email/get', answer, 'c0']] }), { headers: { 'Content-Type': 'application/json' } })
        : model.fetch(url, init),
    )
    await expect(actions.move(actions.messages(['e1']), archive, 'in')).rejects.toThrow(/malformed/)
    expect(model.methods).not.toContain('Email/set')
  })

  it.each([['Email/get', 0], ['Email/set', 1]])('asks nothing more when the person signs out during %s', async (during, sets) => {
    const ids = ['e1', 'e2', 'e3', 'e4', 'e5']
    const { model, connection, actions } = await setup((m) => {
      m.maxObjectsInSet = 2
      for (const id of ids) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    const before = model.methods.length
    model.hook = (method) => {
      if (method === during) connection.client = new JmapClient('https://mail.example.test', 'other-token', model.fetch)
    }
    await expect(actions.move(actions.messages(ids), archive, 'in')).rejects.toThrow(MAY_HAVE_MOVED)
    expect(model.methods.slice(before)).toEqual(['Email/get', 'Email/set'].slice(0, sets + 1))
    expect([...model.emails.values()].filter((email) => email.mailboxIds[archive])).toHaveLength(sets * 2)
  })

  it('asks only once when the server refuses a move', async () => {
    const { model, connection, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const archive = await actions.roleFolder('archive')
    let sets = 0
    connection.client = new JmapClient('https://mail.example.test', 'fictional-token', async (url, init) => {
      if (!String(init?.body).includes('"Email/set"')) return model.fetch(url, init)
      sets += 1
      return Response.json({ methodResponses: [['error', { type: 'forbidden' }, 'c0']] })
    })
    await expect(actions.move(actions.messages(['e1']), archive, 'in')).rejects.toThrow()
    expect(sets).toBe(1)
    expect(store.get('e1')!.mailboxIds).toEqual(['in'])
  })

  const lost = () => { throw new TypeError('Failed to fetch') }
  it.each([
    ['the answer to a move is lost', 'Email/set', 1, lost, 2],
    ['the answer to the second part is lost', 'Email/set', 2, lost, 4],
    ['the second look up fails', 'Email/get', 2, lost, 2],
    ['the server only did part of it', 'Email/set', 1, () => ['error', { type: 'serverPartialFail' }, 'c0'], 2],
    ['the answer leaves messages out', 'Email/set', 1, () => ['Email/set', { updated: { e1: null } }, 'c0'], 2],
  ])('says that mail may have moved when %s', async (_, during, nth, answer, moved) => {
    const { model, connection, actions } = await setup((m) => {
      m.maxObjectsInSet = 2
      for (const id of ['e1', 'e2', 'e3', 'e4']) m.deliver({ id, minutes: 1 })
    })
    const archive = await actions.roleFolder('archive')
    let asked = 0
    connection.client = new JmapClient('https://mail.example.test', 'fictional-token', async (url, init) => {
      const response = await model.fetch(url, init)
      if (!String(init?.body).includes(`"${during}"`) || (asked += 1) !== nth) return response
      return Response.json({ methodResponses: [answer()] })
    })
    await expect(actions.move(actions.messages(['e1', 'e2', 'e3', 'e4']), archive, 'in')).rejects.toThrow(MAY_HAVE_MOVED)
    expect([...model.emails.values()].filter((email) => email.mailboxIds[archive])).toHaveLength(moved)
  })

  it('reports spam and not spam with the right folder and keywords', async () => {
    const { model, actions, store } = await setup((m) => {
      m.deliver({ id: 'e1', minutes: 1, keywords: { $notjunk: true } })
    })
    await actions.junk(actions.messages(['e1']), true)
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ ju: true })
    expect(model.emails.get('e1')!.keywords).toEqual({ $junk: true })
    expect(store.get('e1')!.mailbox).toBe('junk')
    await actions.junk(actions.messages(['e1']), false)
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e1')!.keywords).toEqual({ $notjunk: true })
    expect(store.get('e1')!.keywords).toEqual(['$notjunk'])
  })

  it('puts the keywords back as they were when a spam report or a snooze is undone', async () => {
    const { model, actions, store } = await setup((m) => {
      m.deliver({ id: 'e1', minutes: 1, keywords: { $seen: true, $notjunk: true } })
      m.deliver({ id: 'e2', minutes: 2, keywords: { $seen: true } })
    })
    const reported = await actions.junk(actions.messages(['e1']), true)
    await actions.undoMove(reported)
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e1')!.keywords).toEqual({ $seen: true, $notjunk: true })
    expect([...(store.get('e1')!.keywords ?? [])].sort()).toEqual(['$notjunk', '$seen'])
    const snoozed = await actions.snooze(actions.messages(['e2']), new Date(Date.now() + 60_000), 'in')
    await actions.undoMove(snoozed)
    expect(model.emails.get('e2')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e2')!.keywords).toEqual({ $seen: true })
    expect(store.get('e2')!.keywords).toEqual(['$seen'])
  })

  it('gives snoozed mail one new time, and Undo brings the old time back', async () => {
    const { model, actions, store } = await setup((m) => m.deliver({ id: 'e1', minutes: 1, keywords: { $seen: true } }))
    const [first, second] = [60_000, 120_000].map((wait) => new Date(Date.now() + wait))
    await actions.snooze(actions.messages(['e1']), first, 'in')
    const again = await actions.snooze(actions.messages(['e1']), second, store.ids.snoozed)
    expect(model.emails.get('e1')!.keywords).toEqual({ $seen: true, [wakeKeyword(second)]: true })
    expect((await actions.undoMove(again)).moved).toEqual(['e1'])
    expect(model.emails.get('e1')!.keywords).toEqual({ $seen: true, [wakeKeyword(first)]: true })
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [store.ids.snoozed]: true })
  })

  it('moves and wakes snoozed mail that has more than 64 marks', async () => {
    const until = new Date(Date.now() + 60_000)
    const marks = Object.fromEntries(Array.from({ length: 70 }, (_, i) => [`label_${i}`, true]))
    const keywords = { ...marks, [wakeKeyword(until)]: true }
    const { model, actions, store } = await setup((m) => {
      const snoozed = m.addMailbox('Snoozed', 'snoozed')
      for (const id of ['e1', 'e2']) m.deliver({ id, minutes: 1, mailbox: snoozed, keywords })
    })
    const archive = await actions.roleFolder('archive')
    expect((await actions.move(actions.messages(['e1']), archive, store.ids.snoozed)).moved).toEqual(['e1'])
    expect(await actions.wakeDue(until.getTime() + 1)).toEqual(['e2'])
    expect(model.emails.get('e2')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e2')!.keywords).toEqual(marks)
  })

  it.each([
    ['no folder', { mailboxIds: [] }],
    ['a folder with an unsafe name', { mailboxIds: ['tr', '../in'] }],
    ['an unsafe mark', { mailboxIds: ['tr'], keywords: { 'a/b': true } }],
  ])('never sends a move with %s', async (_, move) => {
    const { model, client } = await setup((m) => m.deliver({ id: 'e1', minutes: 1 }))
    const moves = new Map([['e1', { seen: { mailboxIds: ['in'], keywords: [] }, ...move }]])
    await expect(client.moveAsSeen(moves, () => true)).rejects.toThrow('This change cannot be saved.')
    expect(model.methods).not.toContain('Email/set')
  })

  it('snoozes into Snoozed and wakes into Inbox only after the time, ignoring malformed times', async () => {
    const { model, actions, store, sync } = await setup((m) => {
      m.deliver({ id: 'e1', minutes: 1 })
      m.deliver({ id: 'e2', minutes: 2 })
    })
    const until = new Date(Date.now() + 60_000)
    await actions.snooze(actions.messages(['e1']), until, 'in')
    const snoozed = store.ids.snoozed
    expect(snoozed).toBeTruthy()
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ [snoozed]: true })
    expect(model.emails.get('e1')!.keywords[wakeKeyword(until)]).toBe(true)
    model.update('e2', (email) => {
      email.mailboxIds = { [snoozed]: true }
      email.keywords = { wake_soon: true }
    })
    await sync.delta()
    expect(await actions.wakeDue(Date.now())).toEqual([])
    expect(await actions.wakeDue(until.getTime() + 1)).toEqual(['e1'])
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e1')!.keywords).toEqual({})
    expect(model.emails.get('e2')!.mailboxIds).toEqual({ [snoozed]: true })
    await expect(actions.snooze(actions.messages(['e2']), new Date(Date.now() - 1000), snoozed)).rejects.toThrow(/future/)
  })

  it('snoozes mail from another folder out of custom folders but keeps its Sent and Archive copies', async () => {
    let projects = ''
    const { model, actions, store } = await setup((m) => {
      projects = m.addMailbox('Projects')
      m.deliver({ id: 'e1', minutes: 1 })
      m.deliver({ id: 'e2', minutes: 2, mailbox: projects })
      m.deliver({ id: 'e3', minutes: 3, mailbox: 'se' })
    })
    const until = new Date(Date.now() + 60_000)
    await actions.snooze(actions.messages(['e1', 'e2', 'e3']), until, 'in')
    const snoozed = store.ids.snoozed
    expect(model.emails.get('e2')!.mailboxIds).toEqual({ [snoozed]: true })
    expect(model.emails.get('e3')!.mailboxIds).toEqual({ se: true, [snoozed]: true })
    expect((await actions.wakeDue(until.getTime() + 1)).sort()).toEqual(['e1', 'e2', 'e3'])
    expect(model.emails.get('e2')!.mailboxIds).toEqual({ in: true })
    expect(model.emails.get('e3')!.mailboxIds).toEqual({ se: true, in: true })
  })

  it('refuses bad folder names before any request and protects system folders', async () => {
    const { model, actions } = await setup()
    await actions.createFolder('Projects')
    const sets = model.methods.filter((method) => method === 'Mailbox/set').length
    for (const name of ['', ' ', 'x'.repeat(101), 'Bad‮name', 'projects', 'Inbox']) {
      await expect(actions.createFolder(name)).rejects.toThrow()
    }
    await expect(actions.renameFolder('in', 'Mail')).rejects.toThrow(/System folders/)
    await expect(actions.deleteFolder('tr', 0)).rejects.toThrow(/System folders/)
    expect(model.methods.filter((method) => method === 'Mailbox/set').length).toBe(sets)
  })

  it('deletes a folder with mail only for the confirmed count and moves its mail to Trash', async () => {
    const { model, actions, store, sync } = await setup()
    const projects = await actions.createFolder('Projects')
    model.deliver({ id: 'e1', mailbox: projects, minutes: 1 })
    model.deliver({ id: 'e2', mailbox: projects, minutes: 2 })
    await sync.delta()
    expect(actions.folderDeletePlan(projects)).toEqual({ messages: 2, subfolders: 0 })
    await expect(actions.deleteFolder(projects, 1)).rejects.toThrow(/changed/)
    expect(model.mailboxes.has(projects)).toBe(true)
    await actions.deleteFolder(projects, 2)
    expect(model.mailboxes.has(projects)).toBe(false)
    expect(model.emails.get('e1')!.mailboxIds).toEqual({ tr: true })
    expect(store.folders.some((folder) => folder.id === projects)).toBe(false)
  })

  it('deletes forever only what the server destroyed', async () => {
    const { model, actions, store } = await setup((m) => {
      m.deliver({ id: 'e1', mailbox: 'tr', minutes: 1 })
      m.deliver({ id: 'e2', mailbox: 'tr', minutes: 2 })
    })
    model.failKeywordIds.add('e2')
    expect(await actions.destroyForever(['e1', 'e2'])).toEqual({ destroyed: ['e1'], kept: [], failed: ['e2'] })
    expect(store.has('e1')).toBe(false)
    expect(store.has('e2')).toBe(true)
  })

  const deletions = [
    ['Delete forever', (actions: MailActions, _: JmapClient, ids = ['e1', 'e2']) => actions.destroyForever(ids)],
    ['Empty Trash', (_: MailActions, client: JmapClient, __?: string[], signedIn = () => true) => client.emptyMailbox('tr', signedIn)],
  ] as const
  const inTrash = (model: JmapModel) => {
    for (const id of ['e1', 'e2']) model.deliver({ id, mailbox: 'tr', minutes: 1 })
  }

  describe.each(deletions)('%s', (name, run) => {
    it.each([
      ['took out of Trash', { in: true }],
      ['also put in another folder', { in: true, tr: true }],
    ])('keeps mail that another device just %s', async (_, boxes) => {
      for (const when of ['Email/query', 'Email/get', 'Email/set']) {
        const { model, client, actions } = await setup(inTrash)
        const rescue = () => model.update('e1', (email) => { email.mailboxIds = { ...boxes } as Record<string, boolean> })
        if (when === 'Email/query') rescue()
        else model.hook = (method) => {
          if (method !== when) return
          model.hook = null
          rescue()
        }
        await run(actions, client)
        expect(model.hook).toBeNull()
        expect(model.emails.get('e1')?.mailboxIds).toEqual(boxes)
        expect(model.emails.has('e2')).toBe(false)
      }
    })

    it('deletes while new mail keeps arriving, and keeps everything when it never gets through', async () => {
      const { model, client, actions } = await setup(inTrash)
      let arriving = Infinity
      let tries = 0
      model.hook = (method) => {
        if (method !== 'Email/set') return
        tries += 1
        if (arriving-- > 0) model.deliver({ id: `new${tries}` })
      }
      await run(actions, client)
      expect(tries).toBe(10)
      expect(model.emails.has('e1') && model.emails.has('e2')).toBe(true)
      arriving = 9
      await run(actions, client)
      expect(model.emails.has('e1') || model.emails.has('e2')).toBe(false)
    })

    const inside = (id: string, mailboxIds: unknown = { tr: true }) => ({ id, mailboxIds })
    it.each([
      ['no state', { list: [inside('e1'), inside('e2')], notFound: [] }],
      ['no list', { state: 's', notFound: ['e1', 'e2'] }],
      ['no messages', { state: 's', list: [], notFound: [] }],
      ['one message missing', { state: 's', list: [inside('e1')], notFound: [] }],
      ['one message without folders', { state: 's', list: [inside('e1'), { id: 'e2' }], notFound: [] }],
      ['one message with no folder turned on', { state: 's', list: [inside('e1'), inside('e2', { tr: false })], notFound: [] }],
      ['one message with a list of folders', { state: 's', list: [inside('e1'), inside('e2', [true])], notFound: [] }],
      ['one message with an unnamed folder', { state: 's', list: [inside('e1'), inside('e2', { '': true })], notFound: [] }],
      ['one message with an unclear folder', { state: 's', list: [inside('e1'), inside('e2', { tr: 'yes' })], notFound: [] }],
      ['an unreadable list of missing messages', { state: 's', list: [inside('e1'), inside('e2')], notFound: '' }],
      ['one message in two places, Trash last', { state: 's', list: [inside('e1'), inside('e2', { in: true }), inside('e2')], notFound: [] }],
      ['one message in two places, Trash first', { state: 's', list: [inside('e1'), inside('e2'), inside('e2', { in: true })], notFound: [] }],
      ['one message both found and gone', { state: 's', list: [inside('e1'), inside('e2')], notFound: ['e2'] }],
      ['a message nobody asked for', { state: 's', list: [inside('e1'), inside('e2'), inside('e3')], notFound: [] }],
    ])('deletes nothing when the look up answers with %s', async (_, answer) => {
      const { model, connection, actions } = await setup(inTrash)
      const client = new JmapClient('https://mail.example.test', 'fictional-token', async (url, init) =>
        String(init?.body).includes('"Email/get"') ? Response.json({ methodResponses: [['Email/get', answer, 'g0']] }) : model.fetch(url, init),
      )
      connection.client = client
      await expect(run(actions, client)).rejects.toThrow('JMAP response is malformed.')
      expect(model.methods).not.toContain('Email/set')
    })

    it.each([
      ...(name === 'Empty Trash' ? [['Email/query', 0] as const] : []),
      ['Email/get', 0],
      ['Email/set', 1],
    ] as const)('deletes nothing more when the person signs out during %s', async (during, deleted) => {
      const ids = ['e1', 'e2', 'e3']
      for (const refused of during === 'Email/set' ? [false, true] : [false]) {
        const { model, client, connection, actions } = await setup((m) => {
          m.maxObjectsInSet = 1
          for (const id of ids) m.deliver({ id, mailbox: 'tr', minutes: 1 })
        })
        const before = model.methods.length
        model.hook = (method) => {
          if (method !== during) return
          model.hook = null
          connection.client = null
          if (refused) model.deliver({ id: 'late', mailbox: 'tr' })
        }
        const deleting = run(actions, client, ids, () => connection.client === client)
        await expect(deleting).rejects.toThrow('Mail is not connected.')
        expect(model.methods.slice(before).at(-1)).toBe(during)
        expect(ids.filter((id) => !model.emails.has(id))).toHaveLength(refused ? 0 : deleted)
      }
    })

    it('asks nothing more when the person signs out during the last part', async () => {
      const { model, client, connection, actions } = await setup(inTrash)
      model.hook = (method) => {
        if (method === 'Email/set') connection.client = null
      }
      await run(actions, client, ['e1', 'e2'], () => connection.client === client).catch(() => undefined)
      expect(model.methods.at(-1)).toBe('Email/set')
      expect(model.emails.size).toBe(0)
    })

    it('leaves both mailboxes alone when another person signs in while Mail looks', async () => {
      const first = await setup(inTrash)
      const second = await setup(inTrash)
      const before = [...second.model.methods]
      first.model.hook = (method) => {
        if (method === 'Email/get') first.connection.client = second.client
      }
      const deleting = run(first.actions, first.client, ['e1', 'e2'], () => first.connection.client === first.client)
      await expect(deleting).rejects.toThrow('Mail is not connected.')
      expect(first.model.methods).not.toContain('Email/set')
      expect(second.model.methods).toEqual(before)
      for (const { model } of [first, second]) expect([...model.emails.keys()]).toEqual(['e1', 'e2'])
      expect(first.store.has('e1') && first.store.has('e2')).toBe(true)
    })

    it.each([
      null,
      ...(name === 'Empty Trash' ? ['Email/query'] : []),
      'Email/get',
    ])('deletes nothing when the person signs out while Mail renews access after %s', async (after) => {
      const { model, connection, actions } = await setup(inTrash)
      let now = 0
      let renewed!: () => void
      const tokens = new LiveTokens(
        { accessToken: 'access-a', refreshToken: 'refresh-a', expiresAt: RENEW_EARLY_MS * 2 },
        () => new Promise((resolve) => { renewed = () => resolve({ accessToken: 'access-b', expiresAt: RENEW_EARLY_MS * 9 }) }),
        () => now,
      )
      const client = new JmapClient('https://mail.example.test', tokens, model.fetch)
      await client.discover()
      connection.client = client
      const runOut = () => { now = RENEW_EARLY_MS + 1 }
      if (!after) runOut()
      model.hook = (method) => {
        if (method === after) runOut()
      }
      const before = model.methods.length
      const deleting = run(actions, client, ['e1', 'e2'], () => connection.client === client)
      const stopped = expect(deleting).rejects.toThrow('Mail is not connected.')
      await vi.waitFor(() => expect(renewed).toBeTruthy())
      connection.client = null
      tokens.close()
      renewed()
      await stopped
      expect(model.methods.slice(before).at(-1) ?? null).toBe(after)
      expect([...model.emails.keys()]).toEqual(['e1', 'e2'])
    })

    it('looks again before each part of a large deletion', async () => {
      const ids = ['e1', 'e2', 'e3']
      const { model, client, actions } = await setup((m) => {
        m.maxObjectsInSet = 1
        for (const id of ids) m.deliver({ id, mailbox: 'tr', minutes: 1 })
      })
      const asked: unknown[] = []
      model.hook = (method, args) => {
        if (method === 'Email/get') asked.push(args.ids)
        if (method === 'Email/set' && asked.length === 1) model.update('e3', (email) => { email.mailboxIds = { in: true } })
      }
      await run(actions, client, ids)
      expect(asked.every((part) => (part as string[]).length === 1)).toBe(true)
      expect([...model.emails.keys()]).toEqual(['e3'])
      expect(model.emails.get('e3')!.mailboxIds).toEqual({ in: true })
    })
  })

  it('shows kept mail where it is now and takes away what is already gone', async () => {
    const { model, actions, store } = await setup(inTrash)
    model.update('e1', (email) => { email.mailboxIds = { in: true } })
    model.destroy('e2')
    expect(await actions.destroyForever(['e1', 'e2'])).toEqual({ destroyed: ['e2'], kept: ['e1'], failed: [] })
    expect(store.has('e2')).toBe(false)
    await vi.waitFor(() => expect(store.get('e1')!.mailboxIds).toEqual(['in']))
  })

  it('finishes when you try again after the answer was lost', async () => {
    const { model, connection, client, actions, store } = await setup(inTrash)
    connection.client = new JmapClient('https://mail.example.test', 'fictional-token', async (url, init) => {
      const response = await model.fetch(url, init)
      if (String(init?.body).includes('"Email/set"')) throw new TypeError('Failed to fetch')
      return response
    })
    await expect(actions.destroyForever(['e1', 'e2'])).rejects.toThrow('Failed to fetch')
    connection.client = client
    expect((await actions.destroyForever(['e1', 'e2'])).destroyed).toEqual(['e1', 'e2'])
    expect(store.has('e1') || store.has('e2')).toBe(false)
  })
})

describe('mail actions without a server', () => {
  function localSetup(local: boolean) {
    const store = new MailStore({ localCounts: true })
    store.setMailboxes([
      { id: 'in', name: 'Inbox', role: 'inbox', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
      { id: 'ar', name: 'Archive', role: 'archive', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
      { id: 'ju', name: 'Junk', role: 'junk', parentId: null, sortOrder: 0, totalEmails: 0, unreadEmails: 0 },
    ])
    store.upsert([
      {
        id: 'd1',
        mailbox: 'inbox',
        mailboxIds: ['in'],
        unread: true,
        from: { name: 'Kai', email: 'kai@example.test' },
        to: [],
        receivedAt: '2026-12-01T10:00:00Z',
        subject: 'Plans',
        preview: '',
        textBody: '',
        security: { encrypted: false, decrypted: true, signed: false, verified: false },
      },
    ])
    const actions = new MailActions({ store, client: () => null, markKeyword: async () => ['d1'], refresh: async () => undefined, local })
    return { store, actions }
  }

  it('changes the sample mail on this device only in the demo', async () => {
    const { store, actions } = localSetup(true)
    expect(await actions.setKeyword(['d1'], '$seen', true)).toEqual([])
    expect(store.get('d1')!.unread).toBe(false)
    const moved = await actions.move(actions.messages(['d1']), 'ar', 'in')
    expect(moved.moved).toEqual(['d1'])
    expect(store.get('d1')!.mailboxIds).toEqual(['ar'])
    await actions.undoMove(moved)
    expect(store.get('d1')!.mailboxIds).toEqual(['in'])
    await actions.junk(actions.messages(['d1']), true)
    expect(store.get('d1')!.keywords).toContain('$junk')
    expect((await actions.destroyForever(['d1'])).destroyed).toEqual(['d1'])
    expect(store.get('d1')).toBeUndefined()
    await expect(actions.createFolder('Bills')).rejects.toThrow('Sign in to use this.')
  })

  it('refuses every change when a signed in client is missing', async () => {
    const { store, actions } = localSetup(false)
    await expect(actions.move(actions.messages(['d1']), 'ar', 'in')).rejects.toThrow('Mail is not connected.')
    await expect(actions.setKeyword(['d1'], '$seen', true)).rejects.toThrow('Mail is not connected.')
    expect(store.get('d1')!.unread).toBe(true)
  })
})

class FakeClock implements WakeClock {
  time = 1_000_000
  timers: Array<{ at: number; handler: () => void; id: number }> = []
  private nextId = 1

  now(): number {
    return this.time
  }

  setTimeout(handler: () => void, ms: number): unknown {
    const id = this.nextId++
    this.timers.push({ at: this.time + ms, handler, id })
    return id
  }

  clearTimeout(handle: unknown): void {
    this.timers = this.timers.filter((timer) => timer.id !== handle)
  }

  async advance(ms: number): Promise<void> {
    this.time += ms
    for (;;) {
      const due = this.timers.filter((timer) => timer.at <= this.time).sort((a, b) => a.at - b.at)[0]
      if (!due) break
      this.timers = this.timers.filter((timer) => timer !== due)
      due.handler()
      for (let i = 0; i < 5; i += 1) await Promise.resolve()
    }
  }
}

describe('wake timer', () => {
  it('finds the earliest wake time among snoozed mail only', () => {
    const snoozed = (id: string, at: number, box = 'sn') => ({ id, mailboxIds: [box], keywords: [wakeKeyword(new Date(at))] }) as never
    const base = Date.UTC(2026, 11, 13, 8)
    expect(nextWakeTime([snoozed('a', base + 9_000_000), snoozed('b', base + 5_000_000), snoozed('c', base, 'in')], 'sn')).toBe(base + 5_000_000)
    expect(nextWakeTime([snoozed('a', base)], '')).toBeNull()
  })

  it('wakes at the earliest time with no sync, then arms for the next one', async () => {
    const clock = new FakeClock()
    const times = [clock.time + 60_000, clock.time + 120_000]
    const woke: number[] = []
    const timer = new WakeTimer(() => times[0] ?? null, async () => {
      woke.push(clock.now())
      times.shift()
    }, clock)
    timer.arm()
    await clock.advance(60_000)
    expect(woke).toEqual([])
    await clock.advance(WAKE_GRACE_MS)
    expect(woke).toEqual([1_000_000 + 60_000 + WAKE_GRACE_MS])
    await clock.advance(60_000)
    expect(woke).toHaveLength(2)
    expect(clock.timers).toHaveLength(0)
  })

  it('does not arm again when stopped while a wake is running', async () => {
    const clock = new FakeClock()
    let release: () => void = () => undefined
    const timer = new WakeTimer(() => clock.time + 1000, () => new Promise<void>((resolve) => (release = resolve)), clock)
    timer.arm()
    await clock.advance(1000 + WAKE_GRACE_MS)
    timer.stop()
    release()
    for (let i = 0; i < 5; i += 1) await Promise.resolve()
    expect(clock.timers).toHaveLength(0)
  })

  it('retries a wake that did not happen after a pause, and stops on sign out', async () => {
    const clock = new FakeClock()
    let calls = 0
    const timer = new WakeTimer(() => clock.time - 1000, async () => {
      calls += 1
      throw new Error('offline')
    }, clock)
    timer.arm()
    await clock.advance(WAKE_RETRY_MS - 1)
    expect(calls).toBe(0)
    await clock.advance(1)
    expect(calls).toBe(1)
    expect(clock.timers).toHaveLength(1)
    timer.stop()
    expect(clock.timers).toHaveLength(0)
    await clock.advance(WAKE_RETRY_MS * 3)
    expect(calls).toBe(1)
  })
})
