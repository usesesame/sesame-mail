import { describe, expect, it, vi } from 'vitest'
import { MailActions } from '../src/lib/actions'
import type { EmailMove, JmapClient } from '../src/lib/jmap'
import { MailStore } from '../src/lib/mailStore'
import { MessageChanges } from '../src/lib/messageChanges'
import { NoticeCenter } from '../src/lib/notices.svelte'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { MailMessage } from '../src/lib/types'

const MAILBOXES = [
  { id: 'in', name: 'Inbox', role: 'inbox' },
  { id: 'ar', name: 'Archive', role: 'archive' },
  { id: 'tr', name: 'Trash', role: 'trash' },
  { id: 'ju', name: 'Junk', role: 'junk' },
  { id: 'bi', name: 'Bills', role: null },
]

function mail(id: string, box = 'in'): MailMessage {
  return {
    id,
    mailbox: 'inbox',
    mailboxIds: [box],
    unread: false,
    from: { name: 'Pine Cinema', email: 'news@pine-cinema.test' },
    to: [],
    receivedAt: '2026-12-06T16:40:00Z',
    subject: 'Two tickets',
    preview: '',
    textBody: '',
    security: { encrypted: false, decrypted: true, signed: false, verified: false },
  }
}

function setUp(folder: string | null = 'in') {
  const elsewhere = new Map<string, string[]>()
  const state = { folder, answered: Promise.resolve() as Promise<void>, refused: false }
  const store = new MailStore({ localCounts: true })
  store.setMailboxes(MAILBOXES)
  store.upsert([mail('m-1'), mail('m-2'), mail('m-3', 'tr')])
  const answer = async <T>(value: T): Promise<T> => {
    await state.answered
    if (state.refused) throw new Error('The server is busy.')
    return value
  }
  const client = {
    moveAsSeen: vi.fn(async (moves: Map<string, EmailMove>) => {
      const as = (id: string) => [...(elsewhere.get(id) ?? store.get(id)?.mailboxIds ?? [])].sort().join() === [...moves.get(id)!.seen.mailboxIds].sort().join()
      const ids = [...moves.keys()]
      return answer({ updated: ids.filter(as), failed: [] as string[], left: ids.filter((id) => !as(id)) })
    }),
  }
  const guard = new SessionGuard()
  const notices = new NoticeCenter()
  const show = vi.spyOn(notices, 'show').mockImplementation(() => 0)
  const showError = vi.spyOn(notices, 'showError').mockImplementation(() => undefined)
  const markKeyword = vi.fn((ids: string[]) => answer(ids))
  const actions = new MailActions({ store, client: () => client as unknown as JmapClient, markKeyword, refresh: async () => undefined })
  const after = { askDeleteForever: vi.fn(), left: vi.fn(), settled: vi.fn() }
  const changes = new MessageChanges({ folder: () => state.folder, openMessage: () => 'm-1', store, actions, notices, guard, ...after })
  const boxes = (id: string) => store.get(id)?.mailboxIds
  const undo = () => show.mock.lastCall?.[1]?.action?.run()
  return { changes, elsewhere, state, store, client, guard, show, showError, after, boxes, undo }
}

type Parts = ReturnType<typeof setUp>

const requests: Array<[string, (parts: Parts) => Promise<unknown>]> = [
  ['a move', ({ changes }) => changes.move(['m-1'], 'ar')],
  ['a spam report', ({ changes }) => changes.reportJunk(['m-1'], true)],
  ['a star', ({ changes }) => changes.setFlag(['m-1'], '$flagged', true)],
  ['a move from Storage', ({ changes, store }) => changes.moveStored(store.get('m-1')!, 'tr')],
]

describe('changing messages', () => {
  it.each(requests)('says nothing when the answer to %s comes after sign out', async (_, ask) => {
    for (const refused of [false, true]) {
      const parts = setUp()
      let arrive!: () => void
      parts.state.answered = new Promise<void>((resolve) => { arrive = resolve })
      parts.state.refused = refused
      const done = ask(parts)
      parts.guard.invalidate()
      arrive()
      await done
      expect(parts.show).not.toHaveBeenCalled()
      expect(parts.showError).not.toHaveBeenCalled()
      expect(parts.after.left).not.toHaveBeenCalled()
      expect(parts.after.settled).not.toHaveBeenCalled()
    }
  })

  it.each(requests)('says so when the server refuses %s, and leaves the mail where it was', async (_, ask) => {
    const parts = setUp()
    parts.state.refused = true
    await ask(parts)
    expect(parts.showError).toHaveBeenCalledWith('The server is busy.')
    expect(parts.show).not.toHaveBeenCalled()
    expect(parts.boxes('m-1')).toEqual(['in'])
    expect(parts.after.left).not.toHaveBeenCalled()
  })

  it('leaves the reader only when the open message moved', async () => {
    const { changes, after } = setUp()
    await changes.move(['m-2'], 'ar')
    expect(after.left).not.toHaveBeenCalled()
    expect(after.settled).toHaveBeenCalledTimes(1)
    await changes.move(['m-1'], 'ar')
    expect(after.left).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['from a folder', (parts: Parts) => parts.changes.move(['m-1'], 'tr'), 'Moved to Trash'],
    ['from Storage', (parts: Parts) => parts.changes.moveStored(parts.store.get('m-1')!, 'tr'), 'Moved to Trash'],
  ])('puts a message moved %s back with Undo', async (_, ask, title) => {
    const parts = setUp()
    await ask(parts)
    expect(parts.boxes('m-1')).toEqual(['tr'])
    expect(parts.show).toHaveBeenLastCalledWith(title, expect.anything())
    parts.undo()
    await vi.waitFor(() => expect(parts.show).toHaveBeenLastCalledWith('Moved back.'))
    expect(parts.boxes('m-1')).toEqual(['in'])
  })

  it.each([false, true])('says nothing when Undo is answered after sign out, refused %s', async (refused) => {
    const parts = setUp()
    await parts.changes.move(['m-1'], 'tr')
    const undo = parts.show.mock.lastCall?.[1]?.action?.run
    expect(undo).toBeTypeOf('function')
    parts.show.mockClear()
    parts.state.refused = refused
    undo?.()
    parts.guard.invalidate()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(parts.show).not.toHaveBeenCalled()
    expect(parts.showError).not.toHaveBeenCalled()
  })

  it('takes a message out of the folder that was open at the click when another one opens before Archive is ready', async () => {
    const { changes, state, store, boxes } = setUp()
    store.upsert([{ ...mail('m-1'), mailboxIds: ['in', 'bi'] }])
    let ready!: (id: string) => void
    const moving = changes.move(['m-1'], () => new Promise<string>((resolve) => { ready = resolve }))
    state.folder = 'bi'
    ready('ar')
    await moving
    expect(boxes('m-1')?.sort()).toEqual(['ar', 'bi'])
  })

  it.each([
    ['a search that is cleared', null, 'in', 'bi'],
    ['Inbox before Sent opens', 'in', 'se', 'tr'],
  ])('leaves a message where another device put it after Archive in %s', async (_, clickedIn, openNow, putIn) => {
    for (const arrived of [false, true]) {
      const { changes, client, elsewhere, state, store, show, showError, after } = setUp(clickedIn)
      let ready!: (id: string) => void
      const moving = changes.move(['m-1'], () => new Promise<string>((resolve) => { ready = resolve }))
      state.folder = openNow
      elsewhere.set('m-1', [putIn])
      if (arrived) store.upsert([mail('m-1', putIn)])
      ready('ar')
      await moving
      expect(await client.moveAsSeen.mock.results[0].value).toEqual({ updated: [], failed: [], left: ['m-1'] })
      expect(after.left).not.toHaveBeenCalled()
      expect(show.mock.calls).toEqual([['1 message had changed and was left alone.']])
      expect(showError).not.toHaveBeenCalled()
    }
  })

  it.each(['a move', 'a spam report', 'Undo', 'a move from Storage'])('says in one line that %s left mail alone that had changed', async (what) => {
    const { changes, elsewhere, store, show, boxes, undo } = setUp(null)
    const chosen = [changes.choose(['m-1', 'm-2']), changes.chooseJunk(['m-1', 'm-2'], true)] as const
    const stored = store.get('m-1')!
    if (what === 'Undo') await changes.move(['m-1', 'm-2'], 'ar')
    elsewhere.set('m-1', ['bi'])
    store.upsert([mail('m-1', 'bi')])
    if (what === 'a move') await chosen[0]('ar')
    else if (what === 'a spam report') await chosen[1]()
    else if (what === 'Undo') undo()
    else expect(await changes.moveStored(stored, 'tr')).toBe(false)
    const said = { 'a move': 'Archived. ', 'a spam report': 'Reported as spam. ', Undo: 'Moved back. ', 'a move from Storage': '' }[what]
    await vi.waitFor(() => expect(show.mock.lastCall?.[0]).toBe(`${said}1 message had changed and was left alone.`))
    expect(boxes('m-1')).toEqual(['bi'])
  })

  it('names both the message that had changed and the one that was refused in Undo', async () => {
    const { changes, client, showError, undo } = setUp()
    await changes.move(['m-1', 'm-2'], 'ar')
    client.moveAsSeen.mockResolvedValueOnce({ updated: [], failed: ['m-1'], left: ['m-2'] })
    undo()
    await vi.waitFor(() => expect(showError.mock.calls).toEqual([['1 message could not be moved back. 1 message had changed and was left alone.']]))
  })

  it.each(['ar', 'gone'])('moves nothing and says nothing after sign out while the folder %s is being made', async (made) => {
    const { changes, client, guard, show, showError, boxes } = setUp()
    let ready!: (id: string) => void
    const moving = changes.move(['m-1'], () => new Promise<string>((resolve) => { ready = resolve }))
    guard.invalidate()
    ready(made)
    await moving
    expect(client.moveAsSeen).not.toHaveBeenCalled()
    expect(boxes('m-1')).toEqual(['in'])
    expect(show).not.toHaveBeenCalled()
    expect(showError).not.toHaveBeenCalled()
  })

  it('asks before it deletes, and only when everything is in Trash', () => {
    const search = setUp(null)
    search.changes.remove(['m-1', 'm-3'])
    expect(search.after.askDeleteForever).not.toHaveBeenCalled()
    search.changes.remove(['m-3'])
    expect(search.after.askDeleteForever).toHaveBeenCalledWith(['m-3'])
    const trash = setUp('tr')
    trash.changes.remove([])
    expect(trash.after.askDeleteForever).not.toHaveBeenCalled()
    trash.changes.remove(['m-3'])
    expect(trash.after.askDeleteForever).toHaveBeenCalledWith(['m-3'])
    expect(trash.client.moveAsSeen).not.toHaveBeenCalled()
    const inbox = setUp('in')
    inbox.changes.remove(['m-3'])
    expect(inbox.after.askDeleteForever).not.toHaveBeenCalled()
  })

  it('acts only on mail in the open folder, and on every result of a search', () => {
    expect(setUp('in').changes.here(['m-1', 'm-3'])).toEqual(['m-1'])
    expect(setUp(null).changes.here(['m-1', 'm-3'])).toEqual(['m-1', 'm-3'])
  })

  it('takes a message out of the open folder only, and a search result out of every folder', async () => {
    const both = { ...mail('m-4'), mailboxIds: ['in', 'ju'] }
    const open = setUp('in')
    open.store.upsert([both])
    await open.changes.move(['m-4'], 'ar')
    expect(open.boxes('m-4')).toEqual(['ju', 'ar'])
    const search = setUp(null)
    search.store.upsert([both])
    await search.changes.move(['m-4'], 'ar')
    expect(search.boxes('m-4')).toEqual(['ar'])
  })

  it('leaves the reader when the open message is marked as unread', () => {
    const { changes, after } = setUp()
    changes.markUnread(['m-2'])
    expect(after.left).not.toHaveBeenCalled()
    changes.markUnread(['m-1'])
    expect(after.left).toHaveBeenCalledTimes(1)
  })

  it('moves nothing to a folder that is gone', async () => {
    const { changes, client, store, showError } = setUp()
    await changes.move(['m-1'], 'gone')
    expect(await changes.moveStored(store.get('m-1')!, 'gone')).toBe(false)
    expect(client.moveAsSeen).not.toHaveBeenCalled()
    expect(showError.mock.calls).toEqual([['Destination mailbox is unavailable.'], ['Destination mailbox is unavailable.']])
  })
})
