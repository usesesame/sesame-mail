import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { ACCOUNT_API, ADDRESS, FakeServer, endLiveSession, json, startLiveSession } from './support/liveServer'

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



function row(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
}

function check(id: string): HTMLInputElement {
  return row(id)!.parentElement!.querySelector('input[type="checkbox"]') as HTMLInputElement
}



async function signIn(first: string): Promise<void> {
  render(App)
  await waitFor(() => expect(row(first)).toBeTruthy())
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

describe('search', () => {
  it('searches every folder but Trash and Junk, and drops a result the moment it moves to Trash', { timeout: 30_000 }, async () => {
    server.mailboxes!.push({ id: 'mb-proj', name: 'Projects', role: null })
    server.messages = [
      mail('s1', 'mb-in', 5, { subject: 'Ferry tickets' }),
      mail('s2', 'mb-proj', 4, { subject: 'Ferry timetable' }),
      mail('s3', 'mb-sent', 3, { subject: 'Re: ferry', from: [{ name: 'Mira', email: ADDRESS }] }),
      mail('s4', 'mb-trash', 2, { subject: 'Old ferry' }),
      mail('s5', 'mb-junk', 1, { subject: 'Cheap ferry' }),
      mail('s6', 'mb-in', 0, { subject: 'Lunch' }),
    ]
    await signIn('s1')
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    await fireEvent.input(search, { target: { value: 'ferry' } })
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Search'))
    await waitFor(() => expect(['s1', 's2', 's3'].filter((id) => row(id))).toEqual(['s1', 's2', 's3']), { timeout: 12_000 })
    expect(row('s4')).toBeNull()
    expect(row('s5')).toBeNull()
    expect(row('s6')).toBeNull()
    await fireEvent.input(search, { target: { value: 'ferry in:trash' } })
    await waitFor(() => expect(row('s4')).toBeTruthy(), { timeout: 12_000 })
    expect(row('s1')).toBeNull()
    await fireEvent.input(search, { target: { value: 'ferry' } })
    await waitFor(() => expect(row('s1')).toBeTruthy())
    await fireEvent.click(check('s2'))
    await fireEvent.click(screen.getByRole('button', { name: 'Move selected to trash' }))
    await waitFor(() => expect(boxesOf('s2')).toEqual(['mb-trash']))
    await waitFor(() => expect(row('s2')).toBeNull())
    expect(row('s1')).toBeTruthy()
  })

  it('says a date is wrong when the date is the whole query', async () => {
    server.messages = [mail('d1', 'mb-in', 1, { subject: 'Dated note' })]
    await signIn('d1')
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    await fireEvent.input(search, { target: { value: 'before:2026-13-45' } })
    await waitFor(() => expect(document.querySelector('.search-note')?.textContent).toBe('Use dates like 2026-12-31.'))
  })

  it('offers Delete forever and Not spam for results that are in Trash or Junk', async () => {
    server.messages = [mail('t1', 'mb-trash', 1, { subject: 'Binned ferry' }), mail('j1', 'mb-junk', 1, { subject: 'Junk ferry' }), mail('i1', 'mb-in', 2, { subject: 'Inbox note' })]
    await signIn('i1')
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    await fireEvent.input(search, { target: { value: 'ferry in:trash' } })
    await waitFor(() => expect(row('t1')).toBeTruthy(), { timeout: 15_000 })
    await fireEvent.click(check('t1'))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete selected forever' }))
    const forever = await screen.findByRole('dialog', { name: 'Delete forever' })
    await fireEvent.click(within(forever).getByRole('button', { name: 'Cancel' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    await fireEvent.click(row('t1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await waitFor(() => expect(within(pane).getByRole('button', { name: 'Delete forever' })).toBeTruthy())
    await fireEvent.input(search, { target: { value: 'ferry in:junk' } })
    await waitFor(() => expect(row('j1')).toBeTruthy())
    await fireEvent.click(check('j1'))
    const bar = screen.getByRole('toolbar', { name: 'Selected conversations' })
    await fireEvent.click(within(bar).getByRole('button', { name: 'More for selected' }))
    expect(within(bar).getByRole('menuitem', { name: 'Not spam' })).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Clear selection' }))
    await fireEvent.click(row('j1')!)
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    expect(within(pane).getByRole('menuitem', { name: 'Not spam' })).toBeTruthy()
  }, 30_000)

  it('shows an empty Search view for a query of only symbols', async () => {
    server.messages = [mail('i1', 'mb-in', 2, { subject: 'Inbox note' })]
    await signIn('i1')
    await fireEvent.input(screen.getByRole('searchbox', { name: 'Search mail' }), { target: { value: '\u{1F389} -&' } })
    await waitFor(() => expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Search'))
    expect(row('i1')).toBeNull()
  })

  it('says when a date is wrong, when older mail is still loading and when encrypted mail needs the key', async () => {
    server.messages = [
      mail('e1', 'mb-in', 2, {
        subject: 'Sealed note',
        preview: '-----BEGIN PGP MESSAGE-----',
        bodyValues: { '1': { value: '-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake9902\n-----END PGP MESSAGE-----' } },
      }),
      mail('e2', 'mb-in', 1, { subject: 'Plain note' }),
      mail('e3', 'mb-trash', 0, { subject: 'Old note' }),
    ]
    await signIn('e1')
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    await fireEvent.input(search, { target: { value: 'note before:2026-02-31' } })
    await waitFor(() => expect(document.querySelector('.search-note')?.textContent).toBe('Use dates like 2026-12-31.'))
    await fireEvent.input(search, { target: { value: 'note in:anywhere' } })
    await waitFor(() => expect(document.querySelector('.search-note')?.textContent).toBe('Older mail is still loading. Unlock your mail to search inside encrypted mail.'))
    expect(row('e3')).toBeNull()
    await waitFor(() => expect(document.querySelector('.search-note')?.textContent).toBe('Unlock your mail to search inside encrypted mail.'), { timeout: 15_000 })
    expect(row('e1')).toBeTruthy()
    expect(row('e2')).toBeTruthy()
    expect(row('e3')).toBeTruthy()
    await fireEvent.input(search, { target: { value: 'from:lena' } })
    await waitFor(() => expect(document.querySelector('.search-note')).toBeNull())
  }, 30_000)
})
