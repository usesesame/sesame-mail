import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { ListChoice } from '../src/lib/listChoice.svelte'
import { ACCOUNT_API, ADDRESS, FakeServer, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'

vi.mock('../src/lib/navigate', () => ({ navigateTo: () => undefined }))

let server: FakeServer

function mail(id: string, mailbox: string, minutes: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    threadId: `t-${id}`,
    blobId: `blob-${id}`,
    mailboxIds: { [mailbox]: true },
    subject: `Subject ${id}`,
    from: [{ name: `Sender ${id}`, email: 'lena@example.test' }],
    to: [{ name: 'Mira', email: ADDRESS }],
    receivedAt: new Date(Date.UTC(2026, 11, 7, 10, minutes)).toISOString(),
    preview: `Preview ${id}`,
    keywords: { $seen: true },
    textBody: [{ partId: '1' }],
    bodyValues: { '1': { value: `Body ${id}` } },
    ...extra,
  }
}

function stored(id: string): Record<string, unknown> {
  return server.messages.find((item) => item.id === id) as Record<string, unknown>
}

function boxesOf(id: string): string[] {
  return Object.keys((stored(id).mailboxIds as Record<string, boolean>) ?? {}).sort()
}

function keywordsOf(id: string): string[] {
  return Object.keys((stored(id).keywords as Record<string, boolean>) ?? {}).sort()
}

function jmapCalls(name: string): Array<Record<string, unknown>> {
  return server.calls.flatMap((call) => {
    const calls = (call.body as { methodCalls?: Array<[string, Record<string, unknown>, string]> } | undefined)?.methodCalls ?? []
    return calls.filter((item) => item[0] === name).map((item) => item[1])
  })
}

function row(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
}

function check(id: string): HTMLInputElement {
  return row(id)!.parentElement!.querySelector('input[type="checkbox"]') as HTMLInputElement
}

function nav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Mail folders' })
}

function pane(): HTMLElement {
  return document.querySelector('.reading-pane') as HTMLElement
}

async function signIn(first: string): Promise<void> {
  render(App)
  await waitFor(() => expect(row(first)).toBeTruthy())
}

async function openMore(item: string): Promise<void> {
  await fireEvent.click(within(pane()).getByRole('button', { name: 'More actions' }))
  await fireEvent.click(within(pane()).getByRole('menuitem', { name: item }))
}

beforeEach(() => {
  window.localStorage.clear()
  server = new FakeServer()
  server.route(`GET ${ACCOUNT_API}/v1/mail/key-pins`, () => json({ version: 0, sealed: null }))
  server.mailboxes = [
    { id: 'mb-in', name: 'Inbox', role: 'inbox' },
    { id: 'mb-sent', name: 'Sent Items', role: 'sent' },
    { id: 'mb-drafts', name: 'Drafts', role: 'drafts' },
    { id: 'mb-junk', name: 'Junk Mail', role: 'junk' },
    { id: 'mb-trash', name: 'Deleted Items', role: 'trash' },
  ]
  startLiveSession(server)
})

afterEach(() => {
  cleanup()
  endLiveSession()
})

describe('conversations', () => {
  it('returns from an older message to the row for its conversation', async () => {
    server.messages = [mail('first', 'mb-in', 1, { threadId: 'plan' }), mail('latest', 'mb-in', 2, { threadId: 'plan' })]
    await signIn('latest')
    await fireEvent.click(row('latest')!)
    await fireEvent.click(await within(pane()).findByText('Preview first'))
    await fireEvent.click(pane().querySelector('.back-button')!)
    await waitFor(() => expect(document.activeElement === row('latest')).toBe(true))
    expect(row('latest')?.getAttribute('aria-current')).toBe('true')
  })

  it('resets the reader and closes stale actions when switching messages', async () => {
    server.messages = [mail('first', 'mb-in', 1), mail('latest', 'mb-in', 2)]
    await signIn('latest')
    await fireEvent.click(within(pane()).getByRole('button', { name: 'More actions' }))
    pane().scrollTop = 500
    await fireEvent.click(row('first')!)
    expect(pane().scrollTop).toBe(0)
    expect(pane().querySelector('[role="menu"]')).toBeNull()
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Reply' }))
    await waitFor(() => expect(document.activeElement?.matches('.inline-reply .editor')).toBe(true))
  })

  it('distinguishes older mail from mail received today and labels a blank subject', async () => {
    const today = new Date()
    const older = new Date(today)
    older.setDate(today.getDate() - 3)
    server.messages = [
      mail('new', 'mb-in', 2, { receivedAt: today.toISOString() }),
      mail('old', 'mb-in', 1, { receivedAt: older.toISOString(), subject: '' }),
    ]
    await signIn('new')
    expect(row('new')?.querySelector('.message-time')?.textContent).toBe(today.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' }))
    expect(row('old')?.querySelector('.message-time')?.textContent).toBe(older.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: older.getFullYear() === today.getFullYear() ? undefined : 'numeric' }))
    await fireEvent.click(row('old')!)
    expect(pane().querySelector('h2')?.textContent).toBe('No subject')
  })

  it('shows one row per conversation and leaves out its Trash copy', async () => {
    server.messages = [
      mail('a1', 'mb-in', 1, { threadId: 't-plan', keywords: {} }),
      mail('a2', 'mb-in', 2, { threadId: 't-plan', keywords: {} }),
      mail('a3', 'mb-trash', 3, { threadId: 't-plan' }),
      mail('a4', 'mb-sent', 4, { threadId: 't-plan', from: [{ name: 'Mira', email: ADDRESS }] }),
      mail('b1', 'mb-in', 0),
    ]
    await signIn('a2')
    expect(document.querySelectorAll('.message-row')).toHaveLength(2)
    expect(row('a1')).toBeNull()
    expect(within(row('a2')!).getByLabelText('2 messages').textContent).toBe('2')
    await fireEvent.click(row('a2')!)
    await waitFor(() => expect(jmapCalls('Thread/get')).toEqual([expect.objectContaining({ ids: ['t-plan'] })]))
    const previews = () =>
      within(within(pane()).getByRole('list', { name: 'Conversation' }))
        .getAllByRole('button')
        .map((item) => item.querySelector('.thread-preview')?.textContent)
    await waitFor(() => expect(previews()).toEqual(['Preview a1', 'Preview a2', 'Preview a4']))
    await waitFor(() => expect(keywordsOf('a2')).toContain('$seen'))
    await waitFor(() => expect(keywordsOf('a1')).toContain('$seen'))
  })
})

function selectedCount(): string | undefined {
  const bar = screen.getByRole('toolbar', { name: 'Selected conversations' })
  return within(bar).getByRole('status').textContent?.replace('\u00a0', ' ')
}

describe('bulk actions', () => {
  beforeEach(() => {
    server.messages = [mail('m1', 'mb-in', 4), mail('m2', 'mb-in', 3), mail('m3', 'mb-in', 2), mail('m4', 'mb-in', 1)]
  })

  it.each(['clear', 'uncheck', 'search'])('starts a new Shift selection after %s', async (action) => {
    await signIn('m1')
    await fireEvent.click(check('m1'))
    if (action === 'clear') {
      await fireEvent.click(screen.getByRole('button', { name: 'Done selecting' }))
    } else if (action === 'uncheck') {
      await fireEvent.click(check('m1'))
    } else {
      const search = screen.getByRole('searchbox', { name: 'Search mail' })
      await fireEvent.input(search, { target: { value: 'm3' } })
      expect(screen.queryByRole('toolbar', { name: 'Selected conversations' })).toBeNull()
      await fireEvent.input(search, { target: { value: '' } })
    }
    await fireEvent.click(check('m4'), { shiftKey: true })
    expect(selectedCount()).toBe('1 selected')
    expect(check('m1').checked).toBe(false)
    expect(check('m4').checked).toBe(true)
  })

  it('selects a range with shift, archives only those, creates Archive and undoes the move', async () => {
    await signIn('m1')
    await fireEvent.click(check('m1'))
    await fireEvent.click(check('m3'), { shiftKey: true })
    expect(selectedCount()).toBe('3 selected')
    await fireEvent.click(screen.getByRole('button', { name: 'Archive selected' }))
    await waitFor(() => expect(boxesOf('m1')).toEqual([String(server.mailboxes!.find((box) => box.role === 'archive')!.id)]))
    expect(Object.values(jmapCalls('Mailbox/set')[0].create as Record<string, unknown>)).toEqual([expect.objectContaining({ name: 'Archive', role: 'archive' })])
    expect(boxesOf('m2')).toEqual(boxesOf('m1'))
    expect(boxesOf('m3')).toEqual(boxesOf('m1'))
    expect(boxesOf('m4')).toEqual(['mb-in'])
    await waitFor(() => expect(row('m2')).toBeNull())
    await fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(boxesOf('m2')).toEqual(['mb-in']))
    expect(boxesOf('m1')).toEqual(['mb-in'])
  })

  it('marks the checked rows and clears them with Escape, but not while a menu is open', async () => {
    await signIn('m1')
    await fireEvent.click(check('m2'))
    expect([...document.querySelectorAll('.message-item.checked [data-message-id]')].map((item) => item.getAttribute('data-message-id'))).toEqual(['m2'])
    const more = screen.getByRole('button', { name: 'More for selected' })
    for (const target of [more, document.body]) {
      await fireEvent.click(more)
      expect(screen.queryByRole('menu')).toBeTruthy()
      await fireEvent.keyDown(target, { key: 'Escape' })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(document.activeElement).toBe(more)
      expect(selectedCount()).toBe('1 selected')
    }
    await fireEvent.keyDown(document.body, { key: 'Escape' })
    expect(screen.queryByRole('toolbar', { name: 'Selected conversations' })).toBeNull()
    expect(check('m2').checked).toBe(false)
  })

  it('selects every listed conversation and then none from the same checkbox', async () => {
    await signIn('m1')
    await fireEvent.click(check('m1'))
    const all = () => screen.getByRole<HTMLInputElement>('checkbox', { name: 'Select all' })
    expect(all().indeterminate).toBe(true)
    await fireEvent.click(all())
    expect(selectedCount()).toBe('4 selected')
    expect(all().checked).toBe(true)
    expect(all().indeterminate).toBe(false)
    await fireEvent.click(all())
    expect(screen.queryByRole('toolbar', { name: 'Selected conversations' })).toBeNull()
  })

  it('offers read or unread, whichever changes the selection', async () => {
    server.messages = [mail('u1', 'mb-in', 2, { keywords: {} }), mail('u2', 'mb-in', 1)]
    await signIn('u1')
    await fireEvent.click(check('u1'))
    await fireEvent.click(check('u2'))
    const flag = screen.getByRole('button', { name: 'Mark selected as read' })
    flag.focus()
    await fireEvent.click(flag)
    await waitFor(() => expect(keywordsOf('u1')).toEqual(['$seen']))
    const unread = await screen.findByRole('button', { name: 'Mark selected as unread' })
    expect(document.activeElement).toBe(unread)
    await fireEvent.click(unread)
    await waitFor(() => expect(keywordsOf('u2')).toEqual([]))
  })

  it('says how many messages failed and moves the rest', async () => {
    server.failUpdates.add('m2')
    await signIn('m1')
    await fireEvent.click(check('m1'))
    await fireEvent.click(check('m2'))
    await fireEvent.click(screen.getByRole('button', { name: 'Move selected to trash' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('1 message could not be moved.'))
    expect(boxesOf('m1')).toEqual(['mb-trash'])
    expect(boxesOf('m2')).toEqual(['mb-in'])
    expect(row('m2')).toBeTruthy()
    expect(check('m2').checked).toBe(false)
  })

  it('moves only the part of a chosen conversation that is in the open folder', async () => {
    server.messages.push(mail('s1', 'mb-sent', 3, { threadId: 't-m1' }))
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    await waitFor(() => expect(within(row('m1')!).getByLabelText('2 messages')).toBeTruthy())
    await fireEvent.click(check('m1'))
    await fireEvent.click(screen.getByRole('button', { name: 'Move selected to trash' }))
    await waitFor(() => expect(boxesOf('m1')).toEqual(['mb-trash']))
    expect(boxesOf('s1')).toEqual(['mb-sent'])
  })

  it('forgets what was chosen in one folder when another folder opens', async () => {
    server.messages.push(mail('s1', 'mb-sent', 8, { threadId: 't-m1' }), mail('s2', 'mb-sent', 7))
    await signIn('m1')
    await fireEvent.click(check('m1'))
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Sent/ }))
    await waitFor(() => expect(row('s1')).toBeTruthy())
    await fireEvent.click(check('s2'))
    await fireEvent.click(screen.getByRole('button', { name: 'Move selected to trash' }))
    await waitFor(() => expect(boxesOf('s2')).toEqual(['mb-trash']))
    expect(boxesOf('s1')).toEqual(['mb-sent'])
    expect(boxesOf('m1')).toEqual(['mb-in'])
  })

  it('brings chosen mail back from Junk, from the menu and from the keyboard', async () => {
    server.messages.push(mail('j1', 'mb-junk', 6), mail('j2', 'mb-junk', 5))
    await signIn('m1')
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Junk/ }))
    await waitFor(() => expect(row('j2')).toBeTruthy())
    await fireEvent.click(check('j1'))
    await fireEvent.click(screen.getByRole('button', { name: 'More for selected' }))
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Not spam' }))
    await waitFor(() => expect(boxesOf('j1')).toEqual(['mb-in']))
    await waitFor(() => expect(row('j1')).toBeNull())
    await fireEvent.click(check('j2'))
    await fireEvent.keyDown(document.body, { key: '!' })
    await waitFor(() => expect(boxesOf('j2')).toEqual(['mb-in']))
  })

  it('stars chosen mail, then takes the star away', async () => {
    await signIn('m1')
    await fireEvent.click(check('m1'))
    await fireEvent.click(screen.getByRole('button', { name: 'More for selected' }))
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Star' }))
    await waitFor(() => expect(keywordsOf('m1')).toEqual(['$flagged', '$seen']))
    await fireEvent.click(screen.getByRole('button', { name: 'More for selected' }))
    await fireEvent.click(await screen.findByRole('menuitem', { name: 'Remove star' }))
    await waitFor(() => expect(keywordsOf('m1')).toEqual(['$seen']))
  })

  it('stops selecting when the search is cleared', async () => {
    await signIn('m1')
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search mail' }), { target: { value: 'm3' } })
    await waitFor(() => expect(row('m1')).toBeNull())
    await fireEvent.click(screen.getByRole('button', { name: 'Select messages' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    await waitFor(() => expect(row('m1')).toBeTruthy())
    expect(screen.queryByRole('button', { name: 'Done selecting' })).toBeNull()
  })

  it('forgets chosen mail and the filter at sign out', async () => {
    const shown = vi.spyOn(ListChoice.prototype, 'show')
    await signIn('m1')
    await fireEvent.click(screen.getByRole('button', { name: 'Filter mail' }))
    await fireEvent.click(screen.getByRole('menuitemradio', { name: /^Unread/ }))
    const choice = shown.mock.contexts[0] as ListChoice
    shown.mockRestore()
    choice.toggle('t:t-m1', false)
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    await screen.findByRole('button', { name: 'Sign in' })
    expect(choice.filter).toBe('all')
    expect(choice.has('t:t-m1')).toBe(false)
  })
})

describe('select button', () => {
  beforeEach(() => {
    server.messages = [mail('m1', 'mb-in', 3), mail('m2', 'mb-in', 2), mail('m3', 'mb-in', 1)]
  })

  it('picks rows by pressing them and opens nothing until Done', async () => {
    await signIn('m1')
    const button = screen.getByRole('button', { name: 'Select messages' })
    await fireEvent.click(button)
    expect(button.textContent?.trim()).toBe('Done')
    expect(screen.queryByRole('toolbar', { name: 'Selected conversations' })).toBeNull()
    await fireEvent.click(row('m2')!)
    expect(check('m2').checked).toBe(true)
    expect(row('m2')?.getAttribute('aria-pressed')).toBe('true')
    expect(row('m2')?.getAttribute('aria-current')).toBeNull()
    await fireEvent.click(row('m2')!)
    expect(check('m2').checked).toBe(false)
    expect(button.textContent?.trim()).toBe('Done')
    await fireEvent.click(row('m3')!)
    await fireEvent.click(button)
    expect(check('m3').checked).toBe(false)
    expect(row('m3')?.getAttribute('aria-pressed')).toBeNull()
    await fireEvent.click(row('m2')!)
    expect(row('m2')?.getAttribute('aria-current')).toBe('true')
  })

  it('deletes, archives and opens nothing from the keyboard while no message is picked', async () => {
    server.messages[2].keywords = {}
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    await fireEvent.click(screen.getByRole('button', { name: 'Select messages' }))
    await fireEvent.click(row('m2')!)
    await fireEvent.click(row('m2')!)
    for (const key of ['j', 'j', 'o', 'Delete', 'e', '!', 's', 'u', 'r', 'f']) await fireEvent.keyDown(document.body, { key })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(jmapCalls('Email/set')).toEqual([])
    expect(document.querySelector('[data-composer]')).toBeNull()
    await fireEvent.click(row('m2')!)
    await fireEvent.keyDown(document.body, { key: 'Delete' })
    await waitFor(() => expect(boxesOf('m2')).toEqual(['mb-trash']))
    expect(boxesOf('m1')).toEqual(['mb-in'])
  })

  it('shows the list instead of the open message while selecting on a narrow window', async () => {
    const narrow = () => document.querySelector('.mail-layout')!.classList.contains('message-open')
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    expect(narrow()).toBe(true)
    await fireEvent.keyDown(document.body, { key: 'x' })
    expect(narrow()).toBe(false)
    await fireEvent.click(screen.getByRole('button', { name: 'Done selecting' }))
    expect(narrow()).toBe(true)
  })

  it('leaves with Escape before anything is picked and keeps focus on the button', async () => {
    await signIn('m1')
    await fireEvent.click(screen.getByRole('button', { name: 'Select messages' }))
    await fireEvent.keyDown(document.body, { key: 'Escape' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Select messages' })))
  })

  it('leaves the keyboard focus alone on Escape while nothing is being selected', async () => {
    await signIn('m1')
    row('m2')!.focus()
    await fireEvent.keyDown(row('m2')!, { key: 'Escape' })
    await new Promise((done) => setTimeout(done, 20))
    expect(document.activeElement).toBe(row('m2'))
  })

  it('scrolls a chosen row into view, and not one that is let go', async () => {
    const scrolled: Array<string | undefined> = []
    const before = Element.prototype.scrollIntoView
    Element.prototype.scrollIntoView = function (this: HTMLElement) { scrolled.push(this.dataset.messageId) }
    try {
      await signIn('m1')
      await fireEvent.click(check('m2'))
      await waitFor(() => expect(scrolled).toEqual(['m2']))
      await fireEvent.click(check('m2'))
      await new Promise((done) => setTimeout(done, 20))
      expect(scrolled).toEqual(['m2'])
    } finally {
      Element.prototype.scrollIntoView = before
    }
  })

  it('keeps selecting while the person searches for the next message', async () => {
    await signIn('m1')
    await fireEvent.click(screen.getByRole('button', { name: 'Select messages' }))
    await fireEvent.click(row('m1')!)
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search mail' }), { target: { value: 'm3' } })
    await waitFor(() => expect(row('m1')).toBeNull())
    expect(screen.getByRole('button', { name: 'Done selecting' })).toBeTruthy()
    expect(screen.queryByRole('toolbar', { name: 'Selected conversations' })).toBeNull()
  })
})

describe('mail filter', () => {
  const listed = () => [...document.querySelectorAll('.message-row')].map((item) => item.getAttribute('data-message-id'))
  const trigger = () => screen.getByRole('button', { name: 'Filter mail' })

  async function filterBy(name: RegExp): Promise<void> {
    await fireEvent.click(trigger())
    await fireEvent.click(screen.getByRole('menuitemradio', { name }))
  }

  beforeEach(() => {
    server.messages = [
      mail('read', 'mb-in', 6),
      mail('new1', 'mb-in', 5, { keywords: {} }),
      mail('star', 'mb-in', 4, { keywords: { $seen: true, $flagged: true } }),
      mail('file', 'mb-in', 3, { hasAttachment: true }),
      mail('new2', 'mb-in', 2, { keywords: {} }),
      mail('sent', 'mb-sent', 1),
    ]
  })

  it('counts each choice and lists only the mail that matches', async () => {
    await signIn('read')
    await waitFor(() => expect(listed()).toHaveLength(5))
    await fireEvent.click(trigger())
    await waitFor(() => expect(screen.getAllByRole('menuitemradio').map((item) => item.textContent?.replace(/\s+/g, ' ').trim())).toEqual(['All mail 5', 'Unread 2', 'Starred 1', 'With files 1']))
    await fireEvent.click(screen.getByRole('menuitemradio', { name: /Starred/ }))
    expect(listed()).toEqual(['star'])
    await filterBy(/With files/)
    expect(listed()).toEqual(['file'])
    await filterBy(/All mail/)
    expect(listed()).toEqual(['read', 'new1', 'star', 'file', 'new2'])
  })

  it('keeps an opened message in Unread and in the reader until the filter is picked again', async () => {
    await signIn('read')
    await filterBy(/Unread/)
    await fireEvent.click(row('new1')!)
    await waitFor(() => expect(keywordsOf('new1')).toContain('$seen'))
    expect(pane().querySelector('h2')?.textContent).toBe('Subject new1')
    await fireEvent.click(row('new2')!)
    await waitFor(() => expect(keywordsOf('new2')).toContain('$seen'))
    expect(listed()).toEqual(['new1', 'new2'])
    expect(pane().querySelector('h2')?.textContent).toBe('Subject new2')
    await filterBy(/Starred/)
    await filterBy(/Unread/)
    expect(listed()).toEqual([])
    expect(screen.getByText('No unread mail.')).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Show all mail' }))
    expect(listed()).toHaveLength(5)
  })

  it('shows a matching message in the reader instead of one the filter hides', async () => {
    await signIn('read')
    await fireEvent.click(row('read')!)
    await filterBy(/Starred/)
    expect(pane().querySelector('h2')?.textContent).toBe('Subject star')
    await filterBy(/All mail/)
    expect(pane().querySelector('h2')?.textContent).toBe('Subject star')
  })

  it('keeps the first match open when its star is removed', async () => {
    server.messages.push(mail('star2', 'mb-in', 0, { keywords: { $seen: true, $flagged: true } }))
    await signIn('read')
    await fireEvent.click(row('read')!)
    await filterBy(/Starred/)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Remove star' }))
    await waitFor(() => expect(keywordsOf('star')).toEqual(['$seen']))
    expect(listed()).toEqual(['star', 'star2'])
    expect(pane().querySelector('h2')?.textContent).toBe('Subject star')
  })

  it('shows the next match after the open message is binned', async () => {
    server.messages.push(mail('star2', 'mb-in', 0, { keywords: { $seen: true, $flagged: true } }))
    await signIn('read')
    await filterBy(/Starred/)
    await fireEvent.click(row('star')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(row('star')).toBeNull())
    expect(pane().querySelector('h2')?.textContent).toBe('Subject star2')
  })

  it('selects and moves only the mail the filter shows', async () => {
    await signIn('read')
    await fireEvent.click(check('read'))
    await fireEvent.click(screen.getByRole('button', { name: 'Done selecting' }))
    await filterBy(/Unread/)
    await fireEvent.click(screen.getByRole('button', { name: 'Select messages' }))
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    expect(selectedCount()).toBe('2 selected')
    await fireEvent.click(screen.getByRole('button', { name: 'Move selected to trash' }))
    await waitFor(() => expect(boxesOf('new2')).toEqual(['mb-trash']))
    expect(boxesOf('new1')).toEqual(['mb-trash'])
    for (const id of ['read', 'star', 'file']) expect(boxesOf(id)).toEqual(['mb-in'])
  })

  it('keeps every row and its check when all unread mail is marked as read, and clears them when Unread is picked again', async () => {
    await signIn('read')
    await filterBy(/Unread/)
    await fireEvent.click(screen.getByRole('button', { name: 'Select messages' }))
    await fireEvent.click(screen.getByRole('checkbox', { name: 'Select all' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Mark selected as read' }))
    await waitFor(() => expect(keywordsOf('new2')).toContain('$seen'))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Mark selected as unread' })).toBeTruthy())
    expect(listed()).toEqual(['new1', 'new2'])
    expect(selectedCount()).toBe('2 selected')
    expect(document.querySelectorAll('.message-list .row-check:checked')).toHaveLength(2)
    await fireEvent.click(screen.getByRole('button', { name: 'Done selecting' }))
    await filterBy(/Unread/)
    expect(listed()).toEqual([])
  })

  it('keeps the message that took the place of a binned one when its star is removed', async () => {
    server.messages.push(mail('star2', 'mb-in', 0, { keywords: { $seen: true, $flagged: true } }), mail('star3', 'mb-in', -1, { keywords: { $seen: true, $flagged: true } }))
    await signIn('read')
    await filterBy(/Starred/)
    await fireEvent.click(row('star')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(pane().querySelector('h2')?.textContent).toBe('Subject star2'))
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Remove star' }))
    await waitFor(() => expect(keywordsOf('star2')).toEqual(['$seen']))
    expect(listed()).toEqual(['star2', 'star3'])
    expect(pane().querySelector('h2')?.textContent).toBe('Subject star2')
  })

  it('never acts on a message the filter hides after Undo or a search', async () => {
    server.messages = [mail('seen', 'mb-in', 3), mail('new1', 'mb-in', 2, { keywords: {} }), mail('new2', 'mb-in', 1, { keywords: {} })]
    await signIn('seen')
    await fireEvent.click(row('seen')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Move to trash' }))
    await waitFor(() => expect(boxesOf('seen')).toEqual(['mb-trash']))
    await waitFor(() => expect(document.activeElement === row('new1')).toBe(true))
    await filterBy(/Unread/)
    await fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(boxesOf('seen')).toEqual(['mb-in']))
    expect(listed()).toEqual(['new1', 'new2'])
    expect(pane().querySelector('h2')?.textContent).toBe('Subject new1')
    await fireEvent.click(row('new1')!)
    await waitFor(() => expect(keywordsOf('new1')).toContain('$seen'))
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search mail' }), { target: { value: 'from:lena' } })
    await waitFor(() => expect(listed()).toEqual(['new2']))
    expect(pane().querySelector('h2')?.textContent).toBe('Subject new2')
    await fireEvent.keyDown(document.body, { key: 'Delete' })
    await waitFor(() => expect(boxesOf('new2')).toEqual(['mb-trash']))
    expect(boxesOf('new1')).toEqual(['mb-in'])
    expect(boxesOf('seen')).toEqual(['mb-in'])
  })

  it('deletes and stars the shown result, never a hidden message of the same conversation', async () => {
    const same = { threadId: 'plan' }
    server.messages = [
      mail('i1', 'mb-in', 1),
      mail('hidden', 'mb-trash', 3, same),
      mail('shown', 'mb-trash', 2, { ...same, keywords: { $seen: true, $flagged: true } }),
    ]
    await signIn('i1')
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Trash/ }))
    await waitFor(() => expect(listed()).toEqual(['hidden']))
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Inbox/ }))
    await waitFor(() => expect(listed()).toEqual(['i1']))
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search mail' }), { target: { value: 'in:trash' } })
    await waitFor(() => expect(listed()).toEqual(['hidden', 'shown']))
    await fireEvent.click(row('hidden')!)
    await filterBy(/Starred/)
    expect(listed()).toEqual(['shown'])
    expect(pane().querySelector('h2')?.textContent).toBe('Subject shown')
    await fireEvent.keyDown(document.body, { key: 's' })
    await waitFor(() => expect(keywordsOf('shown')).toEqual(['$seen']))
    expect(keywordsOf('hidden')).toEqual(['$seen'])
    await fireEvent.keyDown(document.body, { key: 'Delete' })
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    await waitFor(() => expect(server.messages.map((item) => item.id)).toEqual(['i1', 'hidden']))
  })

  it('keeps to the results when a search is narrowed or an opened result is binned', async () => {
    const same = { threadId: 'plan' }
    server.messages = [mail('one', 'mb-in', 3, same), mail('two', 'mb-in', 2, same)]
    await signIn('one')
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    await fireEvent.input(search, { target: { value: 'from:lena' } })
    await waitFor(() => expect(listed()).toEqual(['one', 'two']))
    await fireEvent.click(row('one')!)
    expect(within(pane()).getByRole('list', { name: 'Conversation' }).children).toHaveLength(2)
    await fireEvent.input(search, { target: { value: 'subject:two' } })
    await waitFor(() => expect(listed()).toEqual(['two']))
    expect(pane().querySelector('h2')?.textContent).toBe('Subject two')
    expect(within(pane()).queryByRole('list', { name: 'Conversation' })).toBeNull()
    await fireEvent.click(row('two')!)
    await fireEvent.keyDown(document.body, { key: 'Delete' })
    await waitFor(() => expect(boxesOf('two')).toEqual(['mb-trash']))
    expect(boxesOf('one')).toEqual(['mb-in'])
  })

  it('docks a reply being written when a search takes its message out of the results', async () => {
    const same = { threadId: 'plan' }
    server.messages = [mail('one', 'mb-in', 3, same), mail('two', 'mb-in', 2, same)]
    await signIn('one')
    await fireEvent.click(row('one')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Reply' }))
    await waitFor(() => expect(document.querySelector('.inline-reply .editor')).toBeTruthy())
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search mail' }), { target: { value: 'subject:two' } })
    await waitFor(() => expect(listed()).toEqual(['two']))
    expect(document.querySelector('.inline-reply')).toBeNull()
    await waitFor(() => expect(document.querySelector('.dock-bar')?.textContent).toContain('Re: Subject one'))
  })

  it('shows all mail again after a change of folder', async () => {
    await signIn('read')
    await filterBy(/Starred/)
    await fireEvent.click(within(nav()).getByTitle('Sent'))
    await waitFor(() => expect(listed()).toEqual(['sent']))
    expect(trigger().getAttribute('value')).toBe('all')
  })

  it('shows all mail again after a change to People', async () => {
    await signIn('read')
    await filterBy(/Starred/)
    await fireEvent.click(within(nav()).getByTitle('People'))
    await waitFor(() => expect(trigger().getAttribute('value')).toBe('all'))
  })
})

describe('message actions', () => {
  it('closes the menu on a press outside it, and gives focus back after Escape and after a dialog', async () => {
    server.messages = [mail('c1', 'mb-in', 1)]
    await signIn('c1')
    const more = within(pane()).getByRole('button', { name: 'More actions' })
    await fireEvent.click(more)
    await fireEvent.pointerDown(within(pane()).getByRole('menuitem', { name: 'Snooze' }))
    expect(screen.queryByRole('menu')).toBeTruthy()
    await fireEvent.pointerDown(document.querySelector('.message-list')!)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(more.getAttribute('aria-expanded')).toBe('false')

    await fireEvent.keyDown(more, { key: 'ArrowDown' })
    await waitFor(() => expect(document.activeElement?.textContent?.trim()).toBe('Mark as unread'))
    await fireEvent.keyDown(document.activeElement!, { key: 'ArrowUp' })
    expect(document.activeElement?.textContent?.trim()).toBe('Export EML')
    await fireEvent.keyDown(document.activeElement!, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(more)

    await openMore('Snooze')
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Snooze until' })).getByRole('button', { name: 'Close' }))
    await waitFor(() => expect(document.activeElement).toBe(more))
  })

  it('stars a message and puts the star back when the server refuses', async () => {
    server.messages = [mail('s1', 'mb-in', 2), mail('s2', 'mb-in', 1)]
    server.failUpdates.add('s2')
    await signIn('s1')
    await fireEvent.click(row('s1')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Star' }))
    await waitFor(() => expect(keywordsOf('s1')).toContain('$flagged'))
    expect(within(pane()).getByRole('button', { name: 'Remove star' }).getAttribute('aria-pressed')).toBe('true')
    await fireEvent.click(row('s2')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Star' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('1 message could not be changed.'))
    expect(within(pane()).getByRole('button', { name: 'Star' }).getAttribute('aria-pressed')).toBe('false')
  })

  it('reports spam with $junk and brings it back with Not spam and $notjunk', async () => {
    server.messages = [mail('j1', 'mb-in', 1, { keywords: { $seen: true, $notjunk: true } })]
    await signIn('j1')
    await fireEvent.click(row('j1')!)
    await openMore('Report spam')
    await waitFor(() => expect(boxesOf('j1')).toEqual(['mb-junk']))
    expect(keywordsOf('j1')).toEqual(['$junk', '$seen'])
    await fireEvent.click(within(nav()).getByTitle('Junk'))
    await waitFor(() => expect(row('j1')).toBeTruthy())
    await fireEvent.click(row('j1')!)
    await openMore('Not spam')
    await waitFor(() => expect(boxesOf('j1')).toEqual(['mb-in']))
    expect(keywordsOf('j1')).toEqual(['$notjunk', '$seen'])
  })

  it('asks before deleting mail in Trash forever', async () => {
    server.messages = [mail('in1', 'mb-in', 2), mail('tr1', 'mb-trash', 1)]
    await signIn('in1')
    await fireEvent.click(within(nav()).getByTitle('Trash'))
    await waitFor(() => expect(row('tr1')).toBeTruthy())
    await fireEvent.click(row('tr1')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Delete forever' }))
    const dialog = await screen.findByRole('dialog', { name: 'Delete forever' })
    expect(jmapCalls('Email/set').some((args) => args.destroy)).toBe(false)
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(server.messages.some((item) => item.id === 'tr1')).toBe(true)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Delete forever' }))
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    await waitFor(() => expect(server.messages.some((item) => item.id === 'tr1')).toBe(false))
    expect(jmapCalls('Email/set').filter((args) => args.destroy)).toEqual([expect.objectContaining({ destroy: ['tr1'] })])
  })

  it('deletes only the message in Trash when a sent reply of the same conversation is open', async () => {
    const same = { threadId: 'plan' }
    server.messages = [mail('i1', 'mb-in', 1), mail('letter', 'mb-trash', 2, same), mail('reply', 'mb-sent', 3, same)]
    await signIn('i1')
    await fireEvent.click(within(nav()).getByTitle('Trash'))
    await waitFor(() => expect(row('letter')).toBeTruthy())
    await fireEvent.click(row('letter')!)
    await fireEvent.click(await within(pane()).findByText('Preview reply'))
    await waitFor(() => expect(pane().querySelector('h2')?.textContent).toBe('Subject reply'))
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Delete forever' }))
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    await waitFor(() => expect(server.messages.some((item) => item.id === 'letter')).toBe(false))
    expect(jmapCalls('Email/set').filter((args) => args.destroy)).toEqual([expect.objectContaining({ destroy: ['letter'] })])
    expect(boxesOf('reply')).toEqual(['mb-sent'])
  })

  it.each([
    ['a Junk reply', 'mb-junk', /^Junk/],
    ['a draft', 'mb-drafts', /^Drafts/],
  ])('deletes the message in Trash, never %s of the same conversation', async (_, box, folder) => {
    const same = { threadId: 'plan' }
    server.messages = [mail('i1', 'mb-in', 1), mail('letter', 'mb-trash', 2, same), mail('reply', box, 3, same)]
    await signIn('i1')
    const open = async (name: RegExp, id: string) => {
      await fireEvent.click(within(nav()).getByRole('button', { name }))
      await waitFor(() => expect(row(id)).toBeTruthy())
    }
    await open(folder, 'reply')
    if (box === 'mb-junk') await fireEvent.click(row('reply')!)
    await open(/^Trash/, 'letter')
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    await fireEvent.input(search, { target: { value: box === 'mb-junk' ? 'in:junk' : 'in:drafts' } })
    await waitFor(() => expect(row('reply')).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Filter mail' }))
    await fireEvent.click(screen.getByRole('menuitemradio', { name: /All mail/ }))
    await fireEvent.input(search, { target: { value: '' } })
    await waitFor(() => expect(row('letter')).toBeTruthy())
    expect(pane().querySelector('h2')?.textContent).toBe('Subject letter')
    await fireEvent.keyDown(document.body, { key: 'Delete' })
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    await waitFor(() => expect(server.messages.map((item) => item.id)).toEqual(['i1', 'reply']))
  })

  it('leaves mail in other folders alone when only a draft of its conversation is in this one', async () => {
    const same = { threadId: 'plan' }
    server.mailboxes!.push({ id: 'mb-arch', name: 'Archive', role: 'archive' })
    server.messages = [mail('kept', 'mb-in', 2, same), mail('odd', 'mb-arch', 3, { ...same, mailboxIds: { 'mb-arch': true, 'mb-drafts': true } })]
    await signIn('kept')
    await fireEvent.click(row('kept')!)
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Archive/ }))
    await waitFor(() => expect(row('odd')).toBeTruthy())
    await fireEvent.keyDown(document.body, { key: 'Delete' })
    await new Promise((done) => setTimeout(done, 50))
    expect(boxesOf('kept')).toEqual(['mb-in'])
    expect(boxesOf('odd')).toEqual(['mb-arch', 'mb-drafts'])
  })

  it('says how many messages could not be deleted forever and keeps them in Trash', async () => {
    server.messages = [mail('i1', 'mb-in', 1), mail('d1', 'mb-trash', 3), mail('d2', 'mb-trash', 2)]
    server.failUpdates.add('d2')
    await signIn('i1')
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Trash/ }))
    await waitFor(() => expect(row('d2')).toBeTruthy())
    await fireEvent.click(check('d1'))
    await fireEvent.click(check('d2'))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete selected forever' }))
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('1 message could not be deleted.'))
    await waitFor(() => expect(row('d1')).toBeFalsy())
    expect(check('d2').checked).toBe(false)
    expect(boxesOf('d2')).toEqual(['mb-trash'])
    expect(document.body.textContent).not.toContain('Deleted forever.')
  })

  it('returns to the list after deleting selected mail that is not open', async () => {
    server.messages = [mail('i1', 'mb-in', 1), mail('d1', 'mb-trash', 3), mail('d2', 'mb-trash', 2)]
    await signIn('i1')
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Trash/ }))
    await waitFor(() => expect(row('d2')).toBeTruthy())
    await fireEvent.click(row('d1')!)
    await fireEvent.click(check('d2'))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete selected forever' }))
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    await waitFor(() => expect(server.messages.some((item) => item.id === 'd2')).toBe(false))
    await waitFor(() => expect(document.activeElement).toBe(row('d1')))
  })

  it.each([
    ['archived', /^Inbox/, async () => { await fireEvent.click(within(pane()).getByRole('button', { name: 'Archive' })) }, 'Archived'],
    ['snoozed', /^Inbox/, async () => {
      await openMore('Snooze')
      await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Snooze until' })).getByRole('button', { name: /^Tomorrow/ }))
    }, 'Snoozed until'],
    ['deleted forever', /^Trash/, async () => {
      await fireEvent.click(within(pane()).getByRole('button', { name: 'Delete forever' }))
      await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    }, 'Deleted forever.'],
  ])('goes back to the list on a narrow window once the open message is %s', async (_, folder, act, notice) => {
    const layout = () => document.querySelector('.mail-layout')!.classList
    server.mailboxes!.push({ id: 'mb-arch', name: 'Archive', role: 'archive' }, { id: 'mb-snz', name: 'Snoozed', role: 'snoozed' })
    server.messages = ['mb-in', 'mb-trash'].flatMap((box) => [mail(`${box}-1`, box, 2), mail(`${box}-2`, box, 1)])
    const id = folder.test('Trash') ? 'mb-trash-1' : 'mb-in-1'
    await signIn('mb-in-1')
    await fireEvent.click(within(nav()).getByRole('button', { name: folder }))
    await waitFor(() => expect(row(id)).toBeTruthy())
    await fireEvent.click(row(id)!)
    expect(layout().contains('message-open')).toBe(true)
    await act()
    await waitFor(() => expect(row(id)).toBeNull())
    await waitFor(() => expect(document.body.textContent).toContain(notice))
    await waitFor(() => expect(layout().contains('message-open')).toBe(false))
  })

  it('snoozes until tomorrow and brings back mail whose time has passed', async () => {
    server.mailboxes!.push({ id: 'mb-snz', name: 'Snoozed', role: 'snoozed' })
    const past = Math.floor(Date.now() / 1000) - 60
    server.messages = [mail('n1', 'mb-in', 2), mail('w1', 'mb-snz', 1, { keywords: { $seen: true, [`wake_${past}`]: true } })]
    await signIn('n1')
    await waitFor(() => expect(boxesOf('w1')).toEqual(['mb-in']))
    expect(keywordsOf('w1')).toEqual(['$seen'])
    await fireEvent.click(row('n1')!)
    await openMore('Snooze')
    const dialog = await screen.findByRole('dialog', { name: 'Snooze until' })
    await fireEvent.click(within(dialog).getByRole('button', { name: /^Tomorrow/ }))
    await waitFor(() => expect(boxesOf('n1')).toEqual(['mb-snz']))
    const wake = keywordsOf('n1').find((keyword) => keyword.startsWith('wake_'))!
    expect(Number(wake.slice(5)) * 1000).toBeGreaterThan(Date.now())
  })

  it('wakes snoozed mail when its time comes, with no change on the server', async () => {
    server.mailboxes!.push({ id: 'mb-snz', name: 'Snoozed', role: 'snoozed' })
    const soon = Math.ceil(Date.now() / 1000) + 1
    server.messages = [mail('n1', 'mb-in', 2), mail('w2', 'mb-snz', 1, { keywords: { $seen: true, [`wake_${soon}`]: true } })]
    await signIn('n1')
    expect(boxesOf('w2')).toEqual(['mb-snz'])
    await waitFor(() => expect(boxesOf('w2')).toEqual(['mb-in']), { timeout: 5000 })
    expect(keywordsOf('w2')).toEqual(['$seen'])
  }, 10_000)

  it('wakes snoozed mail that lies past the first page of the Snoozed folder', async () => {
    server.mailboxes!.push({ id: 'mb-snz', name: 'Snoozed', role: 'snoozed' })
    const later = Math.floor(Date.now() / 1000) + 86_400
    const past = Math.floor(Date.now() / 1000) - 60
    const waiting = Array.from({ length: 120 }, (_, index) => mail(`s${index}`, 'mb-snz', 30 + index, { keywords: { $seen: true, [`wake_${later}`]: true } }))
    server.messages = [mail('n1', 'mb-in', 200), ...waiting, mail('old', 'mb-snz', 0, { keywords: { $seen: true, [`wake_${past}`]: true } })]
    await signIn('n1')
    await waitFor(() => expect(boxesOf('old')).toEqual(['mb-in']))
    expect(boxesOf('s0')).toEqual(['mb-snz'])
  })

  it('moves the selected conversations to the chosen folder without scrolling the list', async () => {
    server.mailboxes!.push({ id: 'mb-trip', name: 'Trips' })
    server.messages = [mail('t1', 'mb-in', 3), mail('t2', 'mb-in', 2), mail('t3', 'mb-in', 1)]
    await signIn('t1')
    await fireEvent.click(check('t2'))
    await fireEvent.click(screen.getByRole('button', { name: 'Move selected to folder' }))
    const focused = vi.spyOn(HTMLElement.prototype, 'focus')
    const bounds = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockImplementation(function (this: Element) {
      return new DOMRect(0, this.getAttribute('data-message-id') === 't1' ? -40 : 0, 0, 0)
    })
    try {
      await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Move to' })).getByRole('button', { name: 'Trips' }))
      await waitFor(() => expect(boxesOf('t2')).toEqual(['mb-trip']))
      expect(boxesOf('t1')).toEqual(['mb-in'])
      await waitFor(() => expect(document.activeElement).toBe(row('t3')))
      expect(focused.mock.calls.at(-1)).toEqual([{ preventScroll: true }])
    } finally {
      focused.mockRestore()
      bounds.mockRestore()
    }
  })

  it('moves a large message from Storage to Trash, and Undo puts it back where it was', async () => {
    server.messages = [mail('m1', 'mb-in', 1), mail('big', 'mb-sent', 2, { size: 24_800_000 })]
    await signIn('m1')
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Sent/ }))
    await waitFor(() => expect(row('big')).toBeTruthy())
    await fireEvent.click(document.querySelector('.storage-meter') as HTMLElement)
    await fireEvent.click(await screen.findByRole('button', { name: 'Move Subject big to Trash' }))
    await waitFor(() => expect(boxesOf('big')).toEqual(['mb-trash']))
    await fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(boxesOf('big')).toEqual(['mb-sent']))
  })

  it.each([true, false])('keeps every folder of a large message after Undo in Storage and Empty Trash, loaded before it changed: %s', async (loaded) => {
    server.mailboxes!.push({ id: 'mb-work', name: 'Work' })
    const big = mail('big', 'mb-sent', 2, { size: 24_800_000 })
    server.messages = [mail('m1', 'mb-in', 1), mail('old', 'mb-trash', 1), big]
    await signIn('m1')
    if (loaded) {
      await fireEvent.click(within(nav()).getByRole('button', { name: /^Sent/ }))
      await waitFor(() => expect(row('big')).toBeTruthy())
    }
    big.mailboxIds = { 'mb-in': true, 'mb-work': true }
    await fireEvent.click(document.querySelector('.storage-meter') as HTMLElement)
    await fireEvent.click(await screen.findByRole('button', { name: 'Move Subject big to Trash' }))
    await waitFor(() => expect(boxesOf('big')).toEqual(['mb-trash']))
    await fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(boxesOf('big')).toEqual(['mb-in', 'mb-work']))
    await fireEvent.click(screen.getByRole('button', { name: 'Empty Trash' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(stored('old')).toBeUndefined())
    expect(boxesOf('big')).toEqual(['mb-in', 'mb-work'])
  })

  it('moves a large message from Storage on the second try when another device had moved it', async () => {
    server.mailboxes!.push({ id: 'mb-work', name: 'Work' })
    const big = mail('big', 'mb-sent', 2, { size: 24_800_000 })
    server.messages = [mail('m1', 'mb-in', 1), big]
    await signIn('m1')
    await fireEvent.click(document.querySelector('.storage-meter') as HTMLElement)
    const move = await screen.findByRole('button', { name: 'Move Subject big to Trash' })
    big.mailboxIds = { 'mb-work': true }
    await fireEvent.click(move)
    await screen.findAllByText('1 message had changed and was left alone.')
    expect(boxesOf('big')).toEqual(['mb-work'])
    await waitFor(() => expect(document.querySelector('.storage-row')?.textContent).toContain('Archive'))
    await fireEvent.click(screen.getByRole('button', { name: 'Move Subject big to Trash' }))
    await waitFor(() => expect(boxesOf('big')).toEqual(['mb-trash']))
  })

  it.each(['Email/query', 'Email/get'])('deletes nothing when another tab signs out while Empty Trash waits for %s', async (during) => {
    server.messages = [mail('m1', 'mb-in', 1), mail('old', 'mb-trash', 1)]
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    let emptying = false
    let waiting = false
    server.route(`POST ${JMAP}/jmap/api`, async (_url, _init, body) => {
      const [[method, args]] = (body as { methodCalls: Array<[string, { ids?: string[]; filter?: { inMailbox?: string } }]> }).methodCalls
      if (emptying && method === during && (args.filter?.inMailbox === 'mb-trash' || args.ids?.includes('old'))) {
        waiting = true
        await held
      }
      return server.handleJmap(body)
    })
    const other = new BroadcastChannel('sesame-mail')
    try {
      await signIn('m1')
      await fireEvent.click(document.querySelector('.storage-meter') as HTMLElement)
      await fireEvent.click(await screen.findByRole('button', { name: 'Empty Trash' }))
      emptying = true
      await fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
      await waitFor(() => expect(waiting).toBe(true))
      other.postMessage('signed-out')
      await screen.findByText("You're signed out.")
      server.messages.push(mail('late', 'mb-trash', 2))
      release()
      await new Promise((resolve) => setTimeout(resolve, 50))
      expect(server.messages.map((item) => item.id)).toEqual(['m1', 'old', 'late'])
      expect(screen.queryByRole('alert')).toBeNull()
    } finally {
      other.close()
    }
  })

  it('leaves Junk, Snoozed, Sent and Drafts out of Move to, since those need their own action', async () => {
    server.mailboxes!.push({ id: 'mb-snz', name: 'Snoozed', role: 'snoozed' })
    server.messages = [mail('v1', 'mb-in', 1)]
    await signIn('v1')
    await fireEvent.click(row('v1')!)
    await openMore('Move to folder')
    const dialog = await screen.findByRole('dialog', { name: 'Move to' })
    const names = within(dialog).getAllByRole('button').map((button) => button.textContent?.trim()).filter((name) => name && name !== 'Close')
    expect(names.length).toBeGreaterThan(0)
    expect(names.some((name) => /junk|spam|snoozed|sent|drafts/i.test(name!))).toBe(false)
  })
})

describe('folders', () => {
  it('refuses a bad name before any request, then creates, renames and deletes an empty folder', async () => {
    server.messages = [mail('f1', 'mb-in', 1)]
    await signIn('f1')
    await fireEvent.click(within(nav()).getByRole('button', { name: 'New folder' }))
    const dialog = await screen.findByRole('dialog', { name: 'New folder' })
    const name = within(dialog).getByRole('textbox', { name: 'Name' })
    await fireEvent.input(name, { target: { value: 'Inbox' } })
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(within(dialog).getByRole('alert').textContent).toBe('That name is used by a system folder.'))
    expect(jmapCalls('Mailbox/set')).toHaveLength(0)
    await fireEvent.input(name, { target: { value: 'Receipts 2026' } })
    await waitFor(() => expect(within(dialog).queryByRole('alert')).toBeNull())
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Create' }))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Receipts 2026'))
    await fireEvent.click(screen.getByRole('button', { name: 'Rename' }))
    const rename = await screen.findByRole('dialog', { name: 'Rename folder' })
    await fireEvent.input(within(rename).getByRole('textbox', { name: 'Name' }), { target: { value: 'Bills' } })
    await fireEvent.click(within(rename).getByRole('button', { name: 'Rename' }))
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Bills'))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete folder' }))
    const remove = await screen.findByRole('dialog', { name: 'Delete folder' })
    expect(remove.textContent).toContain('Delete Bills?')
    await fireEvent.click(within(remove).getByRole('button', { name: 'Delete folder' }))
    await waitFor(() => expect(server.mailboxes!.some((box) => box.name === 'Bills')).toBe(false))
  })

  it('moves the mail of a deleted folder to Trash after the count is confirmed', async () => {
    server.mailboxes!.push({ id: 'mb-proj', name: 'Projects', role: null, totalEmails: 1 })
    server.messages = [mail('p0', 'mb-in', 2), mail('p1', 'mb-proj', 1)]
    await signIn('p0')
    await fireEvent.click(within(nav()).getByTitle('Projects'))
    await waitFor(() => expect(row('p1')).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Delete folder' }))
    const remove = await screen.findByRole('dialog', { name: 'Delete folder' })
    expect(remove.textContent).toContain('Its 1 message moves to Trash.')
    await fireEvent.click(within(remove).getByRole('button', { name: 'Delete folder' }))
    await waitFor(() => expect(server.mailboxes!.some((box) => box.id === 'mb-proj')).toBe(false))
    expect(boxesOf('p1')).toEqual(['mb-trash'])
  })
})

describe('reply all and forward', () => {
  it('replies to everyone but me and forwards the attachments by blob id', async () => {
    server.messages = [
      mail('r1', 'mb-in', 1, {
        to: [{ name: 'Mira', email: ADDRESS }, { name: 'Kai', email: 'kai@example.test' }],
        cc: [{ name: 'Ona', email: 'ona@example.test' }, { name: 'Lena', email: 'LENA@example.test' }],
        attachments: [{ partId: '2', blobId: 'Gplan', name: 'plan.pdf', type: 'application/pdf', size: 1200 }],
        hasAttachment: true,
      }),
    ]
    await signIn('r1')
    await fireEvent.click(row('r1')!)
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Reply all' }))
    const chips = () => [...document.querySelectorAll('[data-composer] .chip')].map((chip) => chip.textContent?.trim())
    await waitFor(() => expect(chips()).toEqual(['lena@example.test', 'kai@example.test', 'ona@example.test']))
    await fireEvent.click(within(pane()).getByRole('button', { name: 'Forward' }))
    await waitFor(() => expect(document.body.textContent).toContain('plan.pdf'))
    expect(server.calls.some((call) => call.url.includes('/download/'))).toBe(false)
  })
})

describe('keyboard shortcuts', () => {
  it('reveals the next conversation after scrolling away from the selection', async () => {
    const height = vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(300)
    const bounds = vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 87))
    try {
      server.messages = Array.from({ length: 36 }, (_, i) => mail(`item${i}`, 'mb-in', 36 - i))
      await signIn('item0')
      const list = document.querySelector<HTMLElement>('.message-list')!
      list.scrollTop = 2400
      await fireEvent.scroll(list)
      expect(row('item1')).toBeNull()
      await fireEvent.keyDown(document.body, { key: 'j' })
      await waitFor(() => expect(row('item1')?.getAttribute('aria-current')).toBe('true'))
      expect(document.activeElement === row('item1')).toBe(true)
      expect(list.scrollTop).toBeLessThanOrEqual(90)
    } finally {
      bounds.mockRestore()
      height.mockRestore()
    }
  })

  it.each(['newer', 'letter'])('acts on the row with keyboard focus when that is %s, whichever row is highlighted', async (id) => {
    server.messages = [mail('i1', 'mb-in', 1), mail('newer', 'mb-trash', 4), mail('letter', 'mb-trash', 2)]
    await signIn('i1')
    await fireEvent.click(within(nav()).getByRole('button', { name: /^Trash/ }))
    await waitFor(() => expect(row('letter')).toBeTruthy())
    const other = id === 'newer' ? 'letter' : 'newer'
    await fireEvent.click(row(other)!)
    row(id)!.focus()
    await fireEvent.keyDown(row(id)!, { key: 's' })
    await waitFor(() => expect(keywordsOf(id)).toContain('$flagged'))
    expect(keywordsOf(other)).not.toContain('$flagged')
    await fireEvent.click(row(other)!)
    await fireEvent.keyDown(check(id), { key: 'Delete' })
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Delete forever' })).getByRole('button', { name: 'Delete forever' }))
    await waitFor(() => expect(server.messages.map((item) => item.id)).toEqual(['i1', other]))
  })

  it('moves, archives and opens help, and does nothing while typing or in a dialog', async () => {
    server.mailboxes!.push({ id: 'mb-arch', name: 'Archive', role: 'archive' })
    server.messages = [mail('k1', 'mb-in', 3), mail('k2', 'mb-in', 2), mail('k3', 'mb-in', 1)]
    await signIn('k1')
    await fireEvent.click(row('k1')!)
    await fireEvent.keyDown(document.body, { key: 'j' })
    await waitFor(() => expect(row('k2')!.classList.contains('selected')).toBe(true))
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    await fireEvent.keyDown(search, { key: 'e' })
    await fireEvent.keyDown(document.body, { key: '?' })
    const help = await screen.findByRole('dialog', { name: 'Keyboard shortcuts' })
    await fireEvent.keyDown(help, { key: 'e' })
    await fireEvent.keyDown(document.body, { key: 'e' })
    expect(jmapCalls('Email/set')).toHaveLength(0)
    await fireEvent.click(within(help).getByRole('button', { name: 'Close' }))
    await fireEvent.keyDown(document.body, { key: 'e' })
    await waitFor(() => expect(boxesOf('k2')).toEqual(['mb-arch']))
    expect(boxesOf('k1')).toEqual(['mb-in'])
  })
})
