import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import type * as OpenPGP from 'openpgp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { deviceKeyName } from '../src/lib/deviceKey'
import { ACCOUNT_API, ADDRESS, FakeServer, endLiveSession, json, startLiveSession } from './support/liveServer'
import { openSettings } from './support/ui'

vi.mock('../src/lib/navigate', () => ({ navigateTo: () => undefined }))

const ARMOR = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nfictional device key\n-----END PGP PRIVATE KEY BLOCK-----'
const PASS = 'fictional passphrase 12'
const FP = 'A1B2C3D4E5F60718293A4B5C6D7E8F9001122334'

vi.mock('../src/lib/pgp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/pgp')>()
  const pub = { getFingerprint: () => FP.toLowerCase() }
  const key = { getFingerprint: () => FP.toLowerCase(), toPublic: () => pub } as unknown as OpenPGP.PrivateKey
  return {
    ...actual,
    unlockPrivateKey: async (armored: string, passphrase: string) => {
      if (armored.trim() !== ARMOR || passphrase !== PASS) throw new Error('Unable to unlock private key.')
      return key
    },
    checkOwnKey: async () => true,
    encryptWithPassphrase: async (text: string, passphrase: string) => `sealed:${btoa(passphrase)}:${btoa(text)}`,
    decryptWithPassphrase: async (sealed: string, passphrase: string) => {
      const [, pass, body] = sealed.split(':')
      if (atob(pass) !== passphrase) throw new Error('Wrong passphrase.')
      return atob(body)
    },
  }
})

let server: FakeServer

function mail(id: string, mailbox: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    blobId: `blob-${id}`,
    mailboxIds: { [mailbox]: true },
    subject: `Subject ${id}`,
    from: [{ name: 'Lena', email: 'lena@example.test' }],
    receivedAt: '2026-12-07T10:00:00Z',
    preview: `Preview ${id}`,
    keywords: {},
    textBody: [{ partId: '1' }],
    bodyValues: { '1': { value: `Body ${id}` } },
    ...extra,
  }
}

beforeEach(() => {
  window.localStorage.clear()
  server = new FakeServer()
  server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () =>
    json({ primaryAddress: ADDRESS, aliases: [], customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 1e9, pgpFingerprint: FP }),
  )
  server.route(`GET ${ACCOUNT_API}/v1/mail/key-pins`, () => json({ version: 0, sealed: null }))
  server.mailboxes = [
    { id: 'mb-in', name: 'Inbox', role: 'inbox', totalEmails: 9, unreadEmails: 7 },
    { id: 'mb-sent', name: 'Sent Items', role: 'sent' },
    { id: 'mb-drafts', name: 'Drafts', role: 'drafts', totalEmails: 2 },
    { id: 'mb-junk', name: 'Junk Mail', role: 'junk', unreadEmails: 2 },
    { id: 'mb-trash', name: 'Deleted Items', role: 'trash' },
    { id: 'mb-proj', name: 'Projects', role: null, unreadEmails: 1 },
  ]
  server.messages = [mail('m-in', 'mb-in'), mail('m-proj', 'mb-proj'), mail('m-junk', 'mb-junk')]
  startLiveSession(server)
})

afterEach(() => {
  cleanup()
  endLiveSession()
})

async function signIn(): Promise<void> {
  render(App)
  await waitFor(() => expect(screen.getAllByRole('button', { name: /Account menu/ }).length).toBeGreaterThan(0))
  await waitFor(() => expect(row('m-in')).toBeTruthy())
}

function row(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
}

function nav(): HTMLElement {
  return screen.getByRole('navigation', { name: 'Mail folders' })
}

function seenSets(): number {
  return server.count((call) => {
    const calls = (call.body as { methodCalls?: Array<[string, Record<string, unknown>]> } | undefined)?.methodCalls
    const update = calls?.[0]?.[0] === 'Email/set' ? (calls[0][1].update as Record<string, Record<string, unknown>> | undefined) : undefined
    return Boolean(update && Object.values(update).some((patch) => 'keywords/$seen' in patch))
  })
}

describe('live mailbox', () => {
  it('creates aliases without offering domain setup', async () => {
    const alias = 'bookshop@mail.example.test'
    server.route(`POST ${ACCOUNT_API}/v1/mail/aliases`, () => json({ id: 'books', address: alias, active: true }, 201))
    await signIn()
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Addresses' }))
    expect(screen.queryByRole('heading', { name: 'Custom domains' })).toBeNull()
    expect(screen.queryByLabelText('Custom domain')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add domain' })).toBeNull()
    await fireEvent.input(screen.getByLabelText('Alias prefix'), { target: { value: 'bookshop' } })
    await fireEvent.click(screen.getByRole('button', { name: 'New alias' }))
    expect(await screen.findByRole('button', { name: `Turn off ${alias}` })).toBeTruthy()
  })

  it('shows existing domain records without offering setup or DNS instructions', async () => {
    const customDomains = [
      { id: 'a', domain: 'studio.example.test', status: 'verified' },
      { id: 'b', domain: 'shop.example.test', status: 'pending_dns', verificationToken: 'fictional-record' },
      { id: 'c', domain: 'office.example.test', status: 'suspended' },
    ]
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () =>
      json({ primaryAddress: ADDRESS, aliases: [], customDomains, planTier: 'plus', quotaBytes: 25e9, usedBytes: 0 }),
    )
    await signIn()
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Addresses' }))
    expect(screen.getByRole('heading', { name: 'Custom domains' })).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'Add domain' })).toBeNull()
    expect(screen.queryByLabelText('Custom domain')).toBeNull()
    expect(screen.queryByText(/TXT record|fictional-record/)).toBeNull()
    expect(screen.getByText('studio.example.test').parentElement?.textContent).toContain('Ownership verified')
    expect(screen.getByText('shop.example.test').parentElement?.textContent).toContain('Ownership unverified')
    expect(screen.getByText('office.example.test').parentElement?.textContent).toContain('Suspended')
  })

  it('shows the server folders, Junk and custom folders, with counts from the server', async () => {
    await signIn()
    const labels = within(nav())
      .getAllByRole('button')
      .map((button) => button.querySelector('.nav-label')?.textContent?.trim())
      .filter(Boolean)
    expect(labels.slice(0, 6)).toEqual(['Inbox', 'Sent', 'Drafts', 'Junk', 'Trash', 'Projects'])
    expect(labels).not.toContain('Archive')
    expect(within(nav()).getByLabelText('7 unread').textContent).toBe('7')
    expect(within(nav()).getByLabelText('2 unread').textContent).toBe('2')
    expect(row('m-proj')).toBeNull()
    await fireEvent.click(within(nav()).getByTitle('Projects'))
    await waitFor(() => expect(row('m-proj')).toBeTruthy())
    expect(row('m-in')).toBeNull()
    await fireEvent.click(within(nav()).getByTitle('Junk'))
    await waitFor(() => expect(row('m-junk')).toBeTruthy())
  })

  it('sets $seen on the server when a message opens and lowers the count at once', async () => {
    await signIn()
    await fireEvent.click(row('m-in')!)
    await waitFor(() => expect(seenSets()).toBe(1))
    expect(within(nav()).getByLabelText('6 unread').textContent).toBe('6')
    expect((server.messages[0].keywords as Record<string, boolean>).$seen).toBe(true)
  })

  it('keeps the Drafts count steady while a new draft saves again and again', async () => {
    await signIn()
    expect(within(nav()).getByLabelText('2 drafts').textContent).toBe('2')
    const draftCreates = () =>
      server.count((call) => {
        const calls = (call.body as { methodCalls?: Array<[string, Record<string, unknown>]> } | undefined)?.methodCalls
        return calls?.[0]?.[0] === 'Email/set' && Boolean(calls[0][1].create)
      })
    await fireEvent.click(screen.getAllByRole('button', { name: 'Compose' })[0])
    const subject = screen.getByRole('textbox', { name: 'Subject' })
    await fireEvent.input(subject, { target: { value: 'Plans' } })
    await waitFor(() => expect(draftCreates()).toBe(1), { timeout: 4000 })
    await waitFor(() => expect(within(nav()).getByLabelText('3 drafts').textContent).toBe('3'))
    await fireEvent.input(subject, { target: { value: 'Plans for Friday' } })
    await waitFor(() => expect(draftCreates()).toBe(2), { timeout: 4000 })
    await fireEvent.input(subject, { target: { value: 'Plans for Friday night' } })
    await waitFor(() => expect(draftCreates()).toBe(3), { timeout: 4000 })
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(within(nav()).getByLabelText('3 drafts').textContent).toBe('3')
  }, 15_000)

  it('puts the unread mark back and says so when the server refuses it', async () => {
    server.failSeen = true
    await signIn()
    await fireEvent.click(row('m-in')!)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Couldn't mark the message as read."))
    expect(within(nav()).getByLabelText('7 unread').textContent).toBe('7')
    expect(document.querySelector('[data-message-id="m-in"] .unread-dot')).toBeTruthy()
  })

  it('says once that the session ended and offers to sign in again', async () => {
    await signIn()
    server.jmapStatus = 401
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Your session ended.'))
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
    const before = server.calls.length
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(server.calls.length).toBe(before)
    expect(screen.getByRole('alert').textContent).toContain('Your session ended.')
  })

  it('keeps the key on this device only when asked, and forgets it on request', async () => {
    await signIn()
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: /Encryption/ }))
    const keep = screen.getByRole('checkbox', { name: 'Keep my key on this device' }) as HTMLInputElement
    expect(keep.checked).toBe(false)
    await fireEvent.input(screen.getByLabelText('Armored private key'), { target: { value: ARMOR } })
    await fireEvent.input(screen.getByLabelText('Unlock passphrase'), { target: { value: PASS } })
    await fireEvent.click(keep)
    await fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Lock key' })).toBeTruthy())
    const name = await deviceKeyName(ADDRESS)
    await waitFor(() => expect(window.localStorage.getItem(name)).toBeTruthy())
    const stored = window.localStorage.getItem(name)
    expect(name).not.toContain(ADDRESS)
    expect(stored).not.toContain(ADDRESS)
    expect(stored).not.toContain('fictional device key')
    await fireEvent.click(screen.getByRole('button', { name: 'Lock key' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Forget key' })).toBeTruthy())
    expect(screen.queryByLabelText('Armored private key')).toBeNull()
    await fireEvent.input(screen.getByLabelText('Unlock passphrase'), { target: { value: 'wrong fictional words' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Wrong passphrase.'))
    await fireEvent.input(screen.getByLabelText('Unlock passphrase'), { target: { value: PASS } })
    await fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Lock key' })).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Lock key' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Forget key' })).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Forget key' }))
    await waitFor(() => expect(screen.getByLabelText('Armored private key')).toBeTruthy())
    expect(window.localStorage.getItem(name)).toBeNull()
  })

  it('does not keep the key when the box stays unticked', async () => {
    await signIn()
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: /Encryption/ }))
    await fireEvent.input(screen.getByLabelText('Armored private key'), { target: { value: ARMOR } })
    await fireEvent.input(screen.getByLabelText('Unlock passphrase'), { target: { value: PASS } })
    await fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Lock key' })).toBeTruthy())
    expect(window.localStorage.getItem(await deviceKeyName(ADDRESS))).toBeNull()
  })

  it('removes the kept key on sign out', async () => {
    const name = await deviceKeyName(ADDRESS)
    window.localStorage.setItem(name, 'sealed:x:y')
    await signIn()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    await waitFor(() => expect(window.localStorage.getItem(name)).toBeNull())
  })
})
