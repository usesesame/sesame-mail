// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { JmapClient } from '../src/lib/jmap'
import { COPY_PENDING_KEYWORD, keyKeyword, SENT_COPY_KEYWORD, UNFINISHED_COPY_AGE_MS } from '../src/lib/sentCopies'
import { everyOrder, randomOrders, runInOrder, type Actors, type Crash } from './support/interleave'
import { SendingModel, type StoredEmail } from './support/sendingModel'

const OWN = 'mira@mail.example.test'
const ANA = 'ana@elsewhere.example.test'
const BOXES = { draftsMailboxId: 'dr', sentMailboxId: 'se', trashMailboxId: 'tr' }
const MAILBOXES = { drafts: 'dr', sent: 'se', trash: 'tr' }
const TEXT = 'Meet at the harbour 5541'
const HEAD = `From: <${OWN}>\r\nTo: <${ANA}>\r\nSubject: Harbour\r\nMessage-ID: <one@mail.example.test>\r\nDate: Thu, 24 Dec 2026 10:00:00 GMT\r\n`
const SEALED = `${HEAD}Content-Type: multipart/encrypted\r\n\r\nsealed`
const LATER = UNFINISHED_COPY_AGE_MS + 1000

function later(extra = 0): Date {
  return new Date(Date.now() + LATER + extra)
}

const KEY = 'aa11'
const RETIRED = 'bb22'

function finish(client: JmapClient, extra = 0, fingerprint = KEY): Promise<number> {
  return client.finishSentCopies({ mailboxes: MAILBOXES, sealer: async () => ({ fingerprint, seal: async () => SEALED }), now: later(extra) })
}

function send(model: SendingModel, client: JmapClient, held: boolean) {
  return client.sendDraft({
    message: { from: { name: '', email: OWN }, to: [ANA], cc: [], bcc: [], subject: 'Harbour', html: '', text: TEXT, attachments: [] },
    ...BOXES,
    holdUntil: held ? new Date(model.now() + 3 * 3600_000) : undefined,
    copy: { raw: SEALED, messageId: 'one@mail.example.test', date: new Date('2026-12-24T10:00:00Z'), fingerprint: KEY },
  })
}

const returned = new WeakMap<SendingModel, string>()

async function cancelFromList(model: SendingModel, client: JmapClient) {
  const [item] = await client.scheduledSends()
  if (!item) return null
  const outcome = await client.cancelGroup({ ...item, ...BOXES })
  if (outcome.status === 'canceled' && outcome.emailId) returned.set(model, outcome.emailId)
  return outcome
}

async function moveToTrash(client: JmapClient): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    const { ids } = await client.emailIdsIn('se')
    if (!ids.length) return
    await client.patchEmails(new Map(ids.map((id) => [id, { addMailboxes: ['tr'], removeMailboxes: ['se'] }]))).catch(() => undefined)
  }
}

function sealed(email: StoredEmail): boolean {
  return Boolean(email.keywords[SENT_COPY_KEYWORD])
}

type Start = 'sending' | 'no copy' | 'both'

async function begin(start: Start, held: boolean): Promise<{ model: SendingModel; sender: JmapClient }> {
  const model = new SendingModel()
  const sender = model.clientFor('sender')
  await sender.discover()
  if (start === 'sending') return { model, sender }
  model.fault = (name, args) => (name === 'Email/import' && start === 'no copy' ? 'refuse' : name === 'Email/set' && args.destroy ? 'refuse' : undefined)
  await send(model, sender, held)
  model.fault = null
  expect(model.stored('se')).toHaveLength(start === 'both' ? 2 : 1)
  return { model, sender }
}

interface Trial {
  start: Start
  held: boolean
  actors: (model: SendingModel, clients: (name: string) => JmapClient) => Actors
  crash?: Crash
  split?: boolean
  loose?: boolean
  verify: (model: SendingModel) => void
}

async function trial(input: Trial, choose: (options: string[]) => string): Promise<void> {
  const { model, sender } = await begin(input.start, input.held)
  model.splitWrites = Boolean(input.split)
  model.splitCancels = !input.split
  const clients = new Map<string, JmapClient>()
  for (const name of ['cancel', 'finisher', 'other', 'user']) {
    const client = model.clientFor(name)
    await client.discover()
    clients.set(name, client)
  }
  const actors = input.actors(model, (name) => clients.get(name) as JmapClient)
  let watching = model.emails.size > 0
  model.fewest = Infinity
  if (input.start === 'sending') {
    const submitted = new Promise<void>((resolve) => {
      model.fault = (name) => {
        if (name === 'EmailSubmission/set') {
          model.fault = null
          resolve()
        }
        return undefined
      }
    })
    const ready = { sender: async () => send(model, sender, input.held), ...Object.fromEntries(Object.entries(actors).map(([name, run]) => [name, () => submitted.then(run)])) }
    await runAfterSubmission(model, ready, choose, input.crash)
    watching = true
  } else await runInOrder(model, actors, choose, input.crash)
  expect(watching && model.fewest).toBeGreaterThanOrEqual(1)
  input.verify(model)
  const canceled = [...model.submissions.values()].some((item) => item.undoStatus === 'canceled')
  model.release()
  const sweeper = model.clientFor('sweeper')
  const unsettled = (): boolean => [...model.emails.values()].some((email) => Object.keys(email.keywords).some((key) => /_(pending|waiting)$/.test(key)))
  for (let round = 0; round < 5 && unsettled(); round += 1) await finish(sweeper, round * 3 * 3600_000)
  if (!input.loose) verifySettled(model, canceled, Boolean(input.split))
  else if (canceled) expect(model.stored('se')).toEqual([])
}

async function runAfterSubmission(model: SendingModel, actors: Actors, choose: (options: string[]) => string, crash?: Crash): Promise<void> {
  const { sender, ...others } = actors
  let started: () => void = () => undefined
  const open = new Promise<void>((resolve) => (started = resolve))
  const gated: Actors = {
    sender: async () => {
      const gate = model.gate
      model.gate = null
      const fault = model.fault
      model.fault = (name, args) => {
        const result = fault?.(name, args)
        if (name === 'EmailSubmission/set') {
          model.gate = gate
          started()
        }
        return result
      }
      return sender()
    },
  }
  for (const [name, run] of Object.entries(others)) gated[name] = () => open.then(run)
  await runInOrder(model, gated, choose, crash)
}

function verifySettled(model: SendingModel, canceled: boolean, split: boolean): void {
  const all = [...model.emails.values()]
  const summary = all.map((email) => `${Object.keys(email.mailboxIds)}:${sealed(email) ? 'sealed' : 'readable'}:${Object.keys(email.keywords)}`).join(' | ')
  if (canceled) {
    expect(model.stored('se'), summary).toHaveLength(0)
    if (split) expect(model.stored('dr').length + model.stored('tr').length, summary).toBeGreaterThanOrEqual(1)
    else expect(model.stored('dr'), summary).toHaveLength(1)
    expect(model.stored('tr').every((email) => sealed(email) && email.keywords.$draft), summary).toBe(true)
    return
  }
  expect(all, summary).toHaveLength(1)
  expect(sealed(all[0]), summary).toBe(true)
  expect(Object.keys(all[0].keywords).sort(), summary).toEqual(['$seen', keyKeyword(KEY), SENT_COPY_KEYWORD])
}

const nothing = (): void => undefined

function inSentOnce(model: SendingModel): void {
  expect(model.stored('se')).toHaveLength(1)
}

function noneInSentWhenCanceled(model: SendingModel): void {
  if ([...model.submissions.values()].some((item) => item.undoStatus === 'canceled')) {
    expect(model.stored('se')).toHaveLength(0)
    const drafts = model.stored('dr').map((email) => email.id)
    expect(drafts).toHaveLength(1)
    expect(returned.get(model) ?? drafts[0]).toBe(drafts[0])
  } else inSentOnce(model)
}

const cancelAndFinish = (model: SendingModel, client: (name: string) => JmapClient): Actors => ({
  cancel: () => cancelFromList(model, client('cancel')),
  finisher: () => finish(client('finisher')),
})
const cancelOnly = (model: SendingModel, client: (name: string) => JmapClient): Actors => ({ cancel: () => cancelFromList(model, client('cancel')) })
const finishTwice = (_model: SendingModel, client: (name: string) => JmapClient): Actors => ({
  finisher: () => finish(client('finisher')),
  other: () => finish(client('other')),
})
const finishOnly = (_model: SendingModel, client: (name: string) => JmapClient): Actors => ({ finisher: () => finish(client('finisher')) })
const finishAndTrash = (_model: SendingModel, client: (name: string) => JmapClient): Actors => ({
  finisher: () => finish(client('finisher')),
  user: () => moveToTrash(client('user')),
})

function inTrash(model: SendingModel): void {
  expect(model.stored('se')).toHaveLength(0)
  expect(model.stored('tr')).toHaveLength(1)
}

describe('Every order of two things happening at once', () => {
  it.each<[string, Trial, number]>([
    ['a cancel while the copy is being saved', { start: 'sending', held: true, actors: cancelOnly, verify: noneInSentWhenCanceled }, 100],
    ['a cancel while an unsaved copy is finished', { start: 'no copy', held: true, actors: cancelAndFinish, verify: noneInSentWhenCanceled }, 10],
    ['a cancel while a leftover readable message is removed', { start: 'both', held: true, actors: cancelAndFinish, verify: noneInSentWhenCanceled }, 10],
    ['two tabs finishing the same message', { start: 'no copy', held: false, actors: finishTwice, verify: inSentOnce }, 50],
    ['two tabs removing the same leftover', { start: 'both', held: false, actors: finishTwice, verify: inSentOnce }, 5],
    ['a sleeping tab that wakes while another finishes', { start: 'sending', held: false, actors: finishOnly, verify: inSentOnce }, 30],
  ])('ends with one message after %s', async (_label, input, least) => {
    expect(await everyOrder((choose) => trial(input, choose))).toBeGreaterThan(least)
  }, 60_000)

  it('leaves a message in Trash when it is moved there while its copy is finished', async () => {
    for (const start of ['no copy', 'both'] as const) {
      const runs = await everyOrder((choose) => trial({ start, held: false, actors: finishAndTrash, verify: inTrash }, choose))
      expect(runs).toBeGreaterThan(5)
    }
  }, 60_000)

  it.each<[string, Trial]>([
    ['a cancel while the copy is being saved', { start: 'sending', held: true, actors: cancelOnly, verify: nothing, split: true }],
    ['two tabs finishing the same message', { start: 'both', held: false, actors: finishTwice, verify: inSentOnce, split: true }],
    ['a sleeping tab that wakes while another finishes', { start: 'sending', held: false, actors: finishOnly, verify: inSentOnce, split: true }],
  ])('never loses a message when the server checks and deletes in two steps during %s', async (_label, input) => {
    expect(await everyOrder((choose) => trial(input, choose))).toBeGreaterThan(20)
  }, 60_000)
})

describe('A tab that closes halfway, in every order', () => {
  it.each<[string, Trial, string[]]>([
    ['a cancel while the copy is being saved', { start: 'sending', held: true, actors: cancelOnly, verify: nothing }, ['sender', 'cancel']],
    ['two tabs finishing the same message', { start: 'no copy', held: false, actors: finishTwice, verify: nothing }, ['finisher']],
    ['a sleeping tab that wakes while another finishes', { start: 'sending', held: false, actors: finishOnly, verify: nothing }, ['sender', 'finisher']],
  ])('is repaired by a later visit after %s', async (_label, input, names) => {
    for (const actor of names) {
      for (let after = 0; after < 7; after += 1) await everyOrder((choose) => trial({ ...input, crash: { actor, after } }, choose))
    }
  }, 120_000)
})

describe('Copies made with different keys', () => {
  it('keeps a message in Sent when a tab with a retired key finishes at the same time', async () => {
    const actors = (_model: SendingModel, client: (name: string) => JmapClient): Actors => ({
      finisher: () => finish(client('finisher')),
      other: () => finish(client('other'), 0, RETIRED),
    })
    const verify = (model: SendingModel): void => {
      expect(model.stored(model.splitWrites ? 'tr' : 'se').length + model.stored('se').length).toBeGreaterThanOrEqual(1)
    }
    const input: Trial = { start: 'no copy', held: false, actors, verify, loose: true }
    expect(await everyOrder((choose) => trial(input, choose))).toBeGreaterThan(20)
    await randomOrders(500, 13, (choose) => trial({ ...input, split: true }, choose))
  }, 60_000)

  it('does not reuse a copy sealed to a retired key', async () => {
    const { model } = await begin('no copy', false)
    model.fault = (name, args) => (name === 'Email/set' && args.destroy ? 'refuse' : undefined)
    await finish(model.clientFor('other'), 0, RETIRED)
    expect(model.stored('se')).toHaveLength(2)
    model.fault = null
    await finish(model.clientFor('finisher'))
    expect(model.stored('se').map((email) => Boolean(email.keywords[keyKeyword(KEY)]))).toEqual([true])
    expect(model.stored('tr').map((email) => Boolean(email.keywords[keyKeyword(RETIRED)]))).toEqual([true])
  })
})

describe('Many tabs at once', () => {
  it('keeps one message in Trash or Sent with three finishers and a person moving it', async () => {
    const actors = (_model: SendingModel, client: (name: string) => JmapClient): Actors => ({
      ...finishTwice(_model, client),
      cancel: () => finish(client('cancel')),
      user: () => moveToTrash(client('user')),
    })
    await randomOrders(1500, 7, (choose) => trial({ start: 'no copy', held: false, actors, verify: inTrash }, choose))
  }, 60_000)

  it('gives back one draft when a message is saved, canceled and finished by three tabs', async () => {
    await randomOrders(1500, 11, (choose) => trial({ start: 'sending', held: true, actors: cancelAndFinish, verify: noneInSentWhenCanceled }, choose))
  }, 60_000)

  it('leaves no copy in Sent when the canceled draft is edited before a sleeping tab wakes', async () => {
    const actors = (model: SendingModel, client: (name: string) => JmapClient): Actors => ({
      cancel: async () => {
        const outcome = await cancelFromList(model, client('cancel'))
        if (outcome?.status !== 'canceled' || !outcome.emailId) return
        const edited = model.store(`From: <${OWN}>\r\nSubject: Harbour\r\nMessage-ID: <two@mail.example.test>\r\n\r\nedited`, 'dr', { $draft: true })
        await client('cancel').destroyEmails([outcome.emailId])
        expect(model.emails.has(edited.id)).toBe(true)
      },
    })
    const verify = (model: SendingModel): void => {
      if ([...model.submissions.values()].some((item) => item.undoStatus === 'canceled')) expect(model.stored('se')).toEqual([])
    }
    await everyOrder((choose) => trial({ start: 'sending', held: true, actors, verify, loose: true }, choose))
  }, 60_000)
})

describe('What the orders start from', () => {
  it('has a readable marked message and, in one case, its copy', async () => {
    const { model } = await begin('both', true)
    const [readable] = model.stored('se').filter((email) => !sealed(email))
    expect(readable.keywords[COPY_PENDING_KEYWORD]).toBe(true)
    expect(model.raw(readable)).toContain(TEXT)
  })
})

describe('A device whose clock is fast', () => {
  it.each(['Email/set', 'EmailSubmission/set'])('does not make a message it sees before %s look finished', async (method) => {
    const model = new SendingModel()
    const fast = model.clientFor('finisher')
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    model.between = async (name) => {
      if (name !== method) return
      model.between = null
      await finish(fast)
    }
    await send(model, model.clientFor('sender'), false)
    expect(model.stored('se').map((email) => email.keywords[COPY_PENDING_KEYWORD])).toEqual([true])
    model.fault = null
    await finish(model.clientFor('other'))
    expect(model.stored('se').map(sealed)).toEqual([true])
  })

  it('leaves the marker when the message was sent after it was read as a draft', async () => {
    const model = new SendingModel()
    model.fault = (name) => (name === 'Email/import' ? 'refuse' : undefined)
    const fast = model.clientFor('finisher')
    let open: () => void = () => undefined
    let finishing: Promise<number> | undefined
    const sent = new Promise<void>((resolve) => (open = resolve))
    model.gate = async (actor, step) => (actor === 'finisher' && step === 'write' ? sent : undefined)
    model.between = async (name) => {
      if (name !== 'EmailSubmission/set') return
      model.between = null
      finishing = finish(fast)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await send(model, model.clientFor('sender'), false)
    open()
    await finishing
    expect(model.stored('se').map((email) => email.keywords[COPY_PENDING_KEYWORD])).toEqual([true])
  })
})
