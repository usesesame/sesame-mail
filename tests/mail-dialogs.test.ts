import { describe, expect, it, vi } from 'vitest'
import type { MailAccountApi } from '../src/lib/accountApi'
import type { MailActions } from '../src/lib/actions'
import type { DraftManager } from '../src/lib/drafts.svelte'
import type { JmapClient } from '../src/lib/jmap'
import { MailDialogs } from '../src/lib/mailDialogs.svelte'
import { NoticeCenter } from '../src/lib/notices.svelte'
import { blockedNotice } from '../src/lib/serverSettings'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { MailFolder, MailMessage } from '../src/lib/types'

const message = { id: 'm-1', from: { name: 'Pine Cinema', email: 'news@pine-cinema.test' } } as MailMessage
const folder = { id: 'f-1', name: 'Travel', role: 'folder' } as MailFolder
const moved = { moved: ['m-1'], failed: [], left: [], undo: new Map() }

function setUp() {
  let answer!: () => void
  const answered = new Promise<void>((resolve) => { answer = resolve })
  const later = <T>(value: T) => vi.fn(() => answered.then(() => value))
  const guard = new SessionGuard()
  const notices = new NoticeCenter()
  const show = vi.spyOn(notices, 'show')
  const server = { blockSender: later(undefined), getServerSettings: later({ foreignScript: null, blocked: [] as Array<{ address: string }> }) }
  const actions = {
    destroyForever: later({ destroyed: ['m-1'], kept: [] as string[], failed: [] as string[] }),
    messages: vi.fn(() => [message]),
    snooze: later(moved),
    createFolder: later('f-2'),
    renameFolder: later(undefined),
    deleteFolder: later(undefined),
    folderDeletePlan: () => ({ subfolders: false, messages: 0 }),
  }
  const after = { folderCreated: vi.fn(), folderDeleted: vi.fn(), deleted: vi.fn(), snoozed: vi.fn(), reportSpam: vi.fn(async () => undefined) }
  const chooseToMove = vi.fn(() => vi.fn())
  const chooseSpam = vi.fn(() => after.reportSpam)
  const dialogs = new MailDialogs({
    api: () => ({ oneClickUnsubscribe: later(undefined) }) as unknown as MailAccountApi,
    client: () => server as unknown as JmapClient,
    ownAddresses: () => ['mira@mail.example.test'],
    openMessage: () => 'm-1',
    actions: actions as unknown as MailActions,
    drafts: {} as DraftManager,
    notices,
    guard,
    chooseToMove,
    chooseSpam,
    ...after,
  })
  return { chooseToMove, chooseSpam, dialogs, guard, notices, show, actions, server, after, answer }
}

type Parts = ReturnType<typeof setUp>

const requests: Array<[string, (parts: Parts) => Promise<void>, string[]]> = [
  ['deleting forever', ({ dialogs }) => { dialogs.askDeleteForever(['m-1']); return dialogs.deleteForever() }, ['deleted', 'Deleted forever.']],
  ['snoozing', ({ dialogs }) => { dialogs.askSnooze(['m-1'], 'inbox'); return dialogs.snoozeUntil(new Date('2026-12-09T08:00:00Z')) }, ['snoozed']],
  ['making a folder', ({ dialogs }) => { dialogs.askFolder('create'); return dialogs.saveFolder() }, ['folderCreated']],
  ['renaming a folder', ({ dialogs }) => { dialogs.askFolder('rename', folder); return dialogs.saveFolder() }, []],
  ['deleting a folder', ({ dialogs }) => { dialogs.askDeleteFolder(folder); return dialogs.deleteFolder() }, ['folderDeleted', 'Folder deleted.']],
  ['unsubscribing', ({ dialogs }) => { dialogs.askUnsubscribe(message, { oneClick: 'https://pine-cinema.test/leave', page: null, mailto: null }); return dialogs.unsubscribe() }, ['Unsubscribe request sent.']],
  ['blocking', ({ dialogs }) => {
    dialogs.askBlock(message, ['m-1'])
    if (dialogs.shown?.kind === 'block') dialogs.shown.checked = true
    return dialogs.block()
  }, ['reportSpam', blockedNotice('news@pine-cinema.test')]],
]

describe('the small windows in Mail', () => {
  it.each(requests)('closes and carries on after %s', async (_, ask, expected) => {
    const parts = setUp()
    const done = ask(parts)
    expect(parts.dialogs.shown).not.toBeNull()
    parts.answer()
    await done
    expect(parts.dialogs.shown).toBeNull()
    const ran = Object.entries(parts.after).flatMap(([name, next]) => next.mock.calls.map(() => name))
    expect([...ran, ...parts.show.mock.calls.map(([text]) => text)]).toEqual(expected)
  })

  it('snoozes, moves and reports the messages as they were when the window opened', async () => {
    const { dialogs, actions, chooseToMove, chooseSpam, answer } = setUp()
    answer()
    dialogs.askSnooze(['m-1'], 'inbox')
    actions.messages.mockReturnValue([])
    const until = new Date('2026-12-09T08:00:00Z')
    await dialogs.snoozeUntil(until)
    expect(actions.snooze).toHaveBeenCalledWith([message], until, 'inbox')
    dialogs.askMove(['m-1'])
    expect(chooseToMove).toHaveBeenCalledWith(['m-1'])
    dialogs.moveTo('f-1')
    expect(chooseToMove.mock.results[0].value).toHaveBeenCalledWith('f-1')
    dialogs.askBlock(message, ['m-1'])
    expect(chooseSpam).toHaveBeenCalledWith(['m-1'])
  })

  it.each(requests)('changes nothing when the answer to %s comes after sign out', async (_, ask) => {
    const parts = setUp()
    const done = ask(parts)
    parts.guard.invalidate()
    parts.dialogs.help()
    parts.answer()
    await done
    expect(parts.dialogs.shown?.kind).toBe('help')
    expect(parts.show).not.toHaveBeenCalled()
    for (const next of Object.values(parts.after)) expect(next).not.toHaveBeenCalled()
  })

  it('offers to block everyone at a domain only when it is not your own', () => {
    const { dialogs } = setUp()
    dialogs.askBlock(message, [])
    expect(dialogs.shown).toMatchObject({ domain: 'pine-cinema.test' })
    dialogs.askBlock({ ...message, from: { name: 'Kai', email: 'kai@Mail.example.test' } }, [])
    expect(dialogs.shown).toMatchObject({ email: 'kai@mail.example.test', domain: '' })
  })

  it('waits for your filters before it blocks anyone', async () => {
    const { dialogs, server, answer } = setUp()
    dialogs.askBlock(message, [])
    await dialogs.block()
    expect(server.blockSender).not.toHaveBeenCalled()
    answer()
    await vi.waitFor(() => expect(dialogs.shown).toMatchObject({ checked: true }))
    await dialogs.block()
    expect(server.blockSender).toHaveBeenCalledWith('news@pine-cinema.test')
  })

  it('keeps the message and lets you try again when it could not be deleted', async () => {
    const { dialogs, actions, after, show } = setUp()
    actions.destroyForever.mockRejectedValueOnce(new Error('Mail is offline.'))
    dialogs.askDeleteForever(['m-1'])
    await dialogs.deleteForever()
    expect(dialogs.shown).toMatchObject({ kind: 'forever', ids: ['m-1'], busy: false })
    expect(after.deleted).not.toHaveBeenCalled()
    expect(show).not.toHaveBeenCalledWith('Deleted forever.')
  })

  it.each([
    [['m-1'], [], '1 message is in another folder and was kept.'],
    [['m-1', 'm-2'], ['m-3'], '2 messages are in another folder and were kept.'],
  ])('says when mail was kept instead of deleted', async (kept, destroyed, words) => {
    const { dialogs, actions, after, show } = setUp()
    actions.destroyForever.mockResolvedValueOnce({ destroyed, kept, failed: [] })
    dialogs.askDeleteForever([...kept, ...destroyed])
    await dialogs.deleteForever()
    expect(dialogs.shown).toBeNull()
    expect(after.deleted).toHaveBeenCalledWith(destroyed, expect.anything())
    expect(show.mock.calls.map(([said]) => said)).toEqual([words])
  })

  it('says how much was kept when another message could not be deleted', async () => {
    const { dialogs, actions, notices } = setUp()
    actions.destroyForever.mockResolvedValueOnce({ destroyed: [], kept: ['m-1'], failed: ['m-2'] })
    dialogs.askDeleteForever(['m-1', 'm-2'])
    await dialogs.deleteForever()
    expect(notices.error).toBe('1 message could not be deleted. 1 message is in another folder and was kept.')
  })
})
