import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { ACCOUNT_API, ADDRESS, FakeServer, ISSUER, endLiveSession, json, startLiveSession } from './support/liveServer'
import { openSettings } from './support/ui'

let server: FakeServer

beforeEach(() => {
  window.localStorage.clear()
  server = new FakeServer()
  startLiveSession(server)
})

afterEach(() => {
  cleanup()
  endLiveSession()
})

async function signIn(): Promise<void> {
  render(App)
  await waitFor(() => expect(screen.getAllByRole('button', { name: /Account menu/ }).length).toBeGreaterThan(0))
}

function emailSetCalls(): number {
  return server.count((call) => {
    const calls = (call.body as { methodCalls?: unknown[][] } | undefined)?.methodCalls
    return Array.isArray(calls) && calls[0]?.[0] === 'Email/set'
  })
}

describe('signed-in mail', () => {
  it('signs in from the callback and shows the mailbox', async () => {
    await signIn()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    expect(screen.getByText(ADDRESS)).toBeTruthy()
    expect(screen.getByRole('menuitem', { name: 'Sign out' })).toBeTruthy()
  })

  it('holds a sent message on the server and keeps quiet when the refresh after it fails', async () => {
    server.failRefresh = true
    await signIn()
    await compose('lena@example.test')
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Sending'))
    await settle()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(emailSetCalls()).toBe(1)
    expect(server.submissions).toHaveLength(1)
    const envelope = server.submissions[0].envelope as { mailFrom: { email: string; parameters?: Record<string, string> }; rcptTo: unknown }
    expect(envelope.mailFrom).toEqual({ email: ADDRESS, parameters: { HOLDFOR: '10' } })
    expect(envelope.rcptTo).toEqual([{ email: 'lena@example.test' }])
    expect(server.submissions[0].onSuccessUpdateEmail).toEqual({
      '#sub0': { 'mailboxIds/mb-drafts': null, 'mailboxIds/mb-sent': true, 'keywords/$draft': null },
    })
  })

  it.each([
    { mode: 'rich' }, { mode: 'plain' }, { mode: 'converted' }, { mode: 'missing' },
    { mode: 'single newline', space: '' },
    { mode: 'final newline', space: '\n' },
    { mode: 'blank paragraph', space: '\n\n' },
    { mode: 'trailing space', space: ' ' },
  ])('keeps primary details off an alias after editing in the $mode case', async ({ mode, space }) => {
    const email = 'work@mail.example.test'
    server.identities[0].textSignature = "Personal signature\nMira's <team> & friends"
    if (mode !== 'missing') server.identities.push({ id: 'id-2', email, name: '', textSignature: '' })
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () => json({
      primaryAddress: ADDRESS,
      aliases: [{ id: 'al-1', address: email, note: 'Work', active: true, createdAt: '2026-12-01T10:00:00Z' }],
      customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 1e9,
    }))
    await signIn()
    await compose('lena@example.test')
    const from = document.querySelector('[data-composer] select') as HTMLSelectElement
    expect(document.querySelector('[data-composer]')?.textContent).toContain('Personal signature')
    if (space !== undefined) {
      await fireEvent.click(screen.getByRole('button', { name: 'Plain text' }))
      const area = document.querySelector('[data-composer] textarea') as HTMLTextAreaElement
      await fireEvent.input(area, { target: { value: `Hello from the team\n${area.value}${space}` } })
    } else {
      const editor = document.querySelector('[data-composer] [contenteditable="true"]') as HTMLElement
      editor.querySelector('p')!.textContent = 'Hello from the team'
      await fireEvent.input(editor)
      if (mode === 'plain' || mode === 'converted') await fireEvent.click(screen.getByRole('button', { name: 'Plain text' }))
    }
    if (mode === 'converted' || space !== undefined) await fireEvent.click(screen.getByRole('button', { name: 'Rich text' }))
    await fireEvent.change(from, { target: { value: email } })
    expect(document.querySelector('[data-composer]')?.textContent).not.toContain('Personal signature')
    if (mode === 'missing') {
      await fireEvent.click(screen.getByRole('button', { name: 'Send' }))
      expect((await screen.findAllByText(/This address cannot send mail/)).length).toBeGreaterThan(0)
      expect(server.submissions).toHaveLength(0)
      return
    }
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(server.submissions).toHaveLength(1))
    const request = server.calls.find(({ body }) =>
      (body as { methodCalls?: unknown[][] } | undefined)?.methodCalls?.[1]?.[0] === 'EmailSubmission/set')
    const calls = (request?.body as { methodCalls: [string, { create: { d0: { from: unknown; bodyValues: unknown } } }][] }).methodCalls
    const message = calls[0][1].create.d0
    expect(message.from).toStrictEqual([{ email }])
    expect(JSON.stringify(message.bodyValues)).toContain('Hello from the team')
    expect(JSON.stringify(message.bodyValues)).not.toContain('Personal signature')
  })

  it('sends once when Send is pressed twice', async () => {
    server.holdEmailSet = true
    await signIn()
    await compose('lena@example.test')
    const send = screen.getByRole('button', { name: 'Send' })
    await fireEvent.click(send)
    await fireEvent.click(send)
    await waitFor(() => expect(server.heldEmailSet.length).toBe(1))
    await fireEvent.keyDown(document.body, { key: 'Enter', ctrlKey: true })
    for (const release of server.heldEmailSet) release()
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Sending'))
    expect(emailSetCalls()).toBe(1)
    expect(server.submissions).toHaveLength(1)
  })

  it('takes a held message back with Undo and reopens it as a draft', async () => {
    await signIn()
    await compose('lena@example.test')
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Sending undone'))
    expect(server.canceled).toHaveLength(1)
    const reopened = document.querySelector('[data-composer]') as HTMLElement
    expect(reopened).toBeTruthy()
    expect(reopened.textContent).toContain('lena@example.test')
  })

  it('waits in the browser when the undo time is longer than the server can hold, and warns before leaving', async () => {
    server.maxDelayedSend = 5
    await signIn()
    await compose('lena@example.test')
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy())
    await settle()
    expect(server.submissions).toHaveLength(0)
    expect(screen.queryByRole('alert')).toBeNull()
    const leaving = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(leaving)
    expect(leaving.defaultPrevented).toBe(true)
    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Sending undone'))
    const after = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(after)
    expect(after.defaultPrevented).toBe(false)
    expect(server.submissions).toHaveLength(0)
  })

  it('says the message already went out when the server can no longer stop it', async () => {
    server.cannotUnsend = true
    await signIn()
    await compose('lena@example.test')
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    await waitFor(() => expect(screen.getByRole('button', { name: 'Undo' })).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Already sent'))
    expect(document.querySelector('[data-composer]')).toBeNull()
  })
})

async function compose(to: string): Promise<void> {
  await fireEvent.click(screen.getAllByRole('button', { name: 'Compose' })[0])
  const field = screen.getByRole('combobox', { name: 'To' })
  await fireEvent.input(field, { target: { value: to } })
  await fireEvent.keyDown(field, { key: 'Enter' })
  await fireEvent.input(screen.getByRole('textbox', { name: 'Subject' }), { target: { value: 'Plans' } })
}

async function settle(): Promise<void> {
  for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
}

const navigation = vi.hoisted(() => ({ urls: [] as string[] }))
vi.mock('../src/lib/navigate', () => ({
  navigateTo: (url: string) => {
    navigation.urls.push(url)
  },
}))

describe('scheduled mail', () => {
  function schedule(): void {
    server.scheduled = [
      { id: 'sub-later', emailId: 'em-later', sendAt: new Date(Date.now() + 2 * 86_400_000).toISOString(), subject: 'Quarterly plan', to: 'lena@example.test' },
    ]
  }

  async function openScheduled(): Promise<void> {
    await waitFor(() => expect(screen.getByRole('button', { name: /^Scheduled/ })).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: /^Scheduled/ }))
  }

  it('lists mail set to send later and moves a canceled one to Drafts', async () => {
    schedule()
    await signIn()
    await openScheduled()
    expect(screen.getByText('Quarterly plan')).toBeTruthy()
    server.scheduled = []
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel sending Quarterly plan' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Moved to Drafts.'))
    expect(server.canceled).toEqual(['sub-later'])
    expect(screen.getByText('Nothing is scheduled.')).toBeTruthy()
  })

  it('says the message already went out when it can no longer be canceled', async () => {
    schedule()
    server.cannotUnsend = true
    await signIn()
    await openScheduled()
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel sending Quarterly plan' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Already sent.'))
    expect(server.canceled).toEqual([])
  })

  it('says the message stayed in Sent when it cannot move back to Drafts', async () => {
    schedule()
    server.failDraftMove = true
    await signIn()
    await openScheduled()
    server.scheduled = []
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel sending Quarterly plan' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Canceled. The message is in Sent.'))
    expect(server.canceled).toEqual(['sub-later'])
    expect(screen.queryByText('Moved to Drafts.')).toBeNull()
  })

  it('keeps the newest list when an older load finishes last', async () => {
    schedule()
    await signIn()
    await openScheduled()
    expect(screen.getByText('Quarterly plan')).toBeTruthy()
    server.holdQuery = true
    await fireEvent.click(screen.getByRole('button', { name: /^Scheduled/ }))
    await waitFor(() => expect(server.heldQueries.length).toBe(1))
    server.holdQuery = false
    server.scheduled = []
    await fireEvent.click(screen.getByRole('button', { name: /^Scheduled/ }))
    await waitFor(() => expect(screen.getByText('Nothing is scheduled.')).toBeTruthy())
    server.heldQueries[0]()
    await settle()
    expect(screen.queryByText('Quarterly plan')).toBeNull()
  })

  it('does nothing when a cancel finishes after sign out', async () => {
    schedule()
    server.holdCancel = true
    await signIn()
    await openScheduled()
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel sending Quarterly plan' }))
    await waitFor(() => expect(server.heldCancels.length).toBe(1))
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    const calls = server.calls.length
    server.heldCancels[0]()
    await settle()
    expect(screen.queryByText('Moved to Drafts.')).toBeNull()
    const later = server.calls.slice(calls).map((call) => (call.body as { methodCalls?: unknown[][] } | undefined)?.methodCalls?.[0]?.[0])
    expect(later).not.toContain('Mailbox/get')
    expect(later).not.toContain('EmailSubmission/query')
  })
})

describe('opening a mailbox', () => {
  function withoutMailbox(userinfo: Record<string, unknown>): void {
    let opened = false
    server.route(`GET ${ISSUER}/oauth/userinfo`, () => json(userinfo))
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () =>
      opened
        ? json({ primaryAddress: ADDRESS, aliases: [], customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 0 })
        : json({ error: { code: 'mail_not_found', message: 'The requested mail resource was not found.' } }, 404),
    )
    server.route(`POST ${ACCOUNT_API}/v1/mail/mailbox`, () => {
      if (!userinfo.preferred_username) {
        return json({ error: { code: 'username_required', message: 'Choose a username for your Sesame account first.' } }, 409)
      }
      opened = true
      return json({ primaryAddress: ADDRESS, aliases: [], customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 0 }, 201)
    })
  }

  function activations(): unknown[] {
    return server.calls.filter((call) => call.method === 'POST' && call.url === `${ACCOUNT_API}/v1/mail/mailbox`).map((call) => call.body)
  }

  it('opens the mailbox on the username without a name field', async () => {
    withoutMailbox({ sub: 'pairwise-subject-1', preferred_username: 'mira' })
    render(App)
    await screen.findByRole('heading', { name: 'Open your mailbox' })
    expect(screen.getByText(ADDRESS)).toBeTruthy()
    expect(screen.queryByRole('textbox')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Open mailbox' }))
    await waitFor(() => expect(screen.getAllByRole('button', { name: /Account menu/ }).length).toBeGreaterThan(0))
    expect(activations()).toEqual([{}])
  })

  it('lets the server decide when the token carries no username, and sends an account without one to pick it', async () => {
    withoutMailbox({ sub: 'pairwise-subject-1', email: 'mira@example.test' })
    render(App)
    await screen.findByRole('heading', { name: 'Open your mailbox' })
    expect(screen.getByText('Your mailbox opens on your Sesame username.')).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Open mailbox' }))
    await screen.findByText('Choose a username in your Sesame account first. It becomes your Mail address.')
    const accountLink = screen.getByRole('link', { name: 'Open your account' })
    expect(accountLink.getAttribute('href')).toBe(`${ISSUER}/account`)
    expect(accountLink.classList.contains('primary-button')).toBe(true)
    expect(screen.queryByRole('button', { name: 'Open mailbox' })).toBeNull()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(activations()).toEqual([{}])
  })
})

describe('sign in', () => {
  beforeEach(() => {
    navigation.urls = []
    window.sessionStorage.clear()
    window.history.replaceState({}, '', '/')
  })

  it('asks the account server for its own client id and scopes when the build left the client id empty', async () => {
    vi.stubEnv('VITE_SESAME_OIDC_CLIENT_ID', '')
    render(App)
    await fireEvent.click(await screen.findByRole('button', { name: 'Sign in with Sesame' }))
    await waitFor(() => expect(navigation.urls).toHaveLength(1))
    const target = new URL(navigation.urls[0])
    expect(`${target.origin}${target.pathname}`).toBe(`${ISSUER}/oauth/authorize`)
    expect(target.searchParams.get('client_id')).toBe('sesame-mail')
    expect(target.searchParams.get('scope')).toBe('openid email profile')
    expect(target.searchParams.get('redirect_uri')).toBe(`${window.location.origin}/callback`)
  })
})

describe('sign out', () => {
  beforeEach(() => {
    navigation.urls = []
  })

  async function signOutFromMenu(): Promise<void> {
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
  }

  it('ends the account session through the end session address after clearing Mail', async () => {
    await signIn()
    await signOutFromMenu()
    expect(screen.getByRole('button', { name: 'Sign in with Sesame' })).toBeTruthy()
    expect(navigation.urls).toHaveLength(1)
    const target = new URL(navigation.urls[0])
    expect(`${target.origin}${target.pathname}`).toBe(`${ISSUER}/oauth/end_session`)
    expect(target.searchParams.get('id_token_hint')).toBe('fictional.id.token')
    expect(target.searchParams.get('client_id')).toBe('sesame-mail')
    expect(target.searchParams.get('post_logout_redirect_uri')).toBe(`${window.location.origin}/`)
    expect(navigation.urls[0]).not.toContain('fictional-access')
  })

  it('signs out of Mail only when the server has no end session address', async () => {
    server.route(`GET ${ISSUER}/.well-known/openid-configuration`, () =>
      json({ issuer: ISSUER, authorization_endpoint: `${ISSUER}/oauth/authorize`, token_endpoint: `${ISSUER}/oauth/token` }),
    )
    await signIn()
    await signOutFromMenu()
    expect(screen.getByRole('button', { name: 'Sign in with Sesame' })).toBeTruthy()
    expect(navigation.urls).toEqual([])
  })

  it('ignores an end session address on another origin', async () => {
    server.route(`GET ${ISSUER}/.well-known/openid-configuration`, () =>
      json({
        issuer: ISSUER,
        authorization_endpoint: `${ISSUER}/oauth/authorize`,
        token_endpoint: `${ISSUER}/oauth/token`,
        end_session_endpoint: 'https://elsewhere.example.test/logout',
      }),
    )
    await signIn()
    await signOutFromMenu()
    expect(navigation.urls).toEqual([])
  })

  it('signs out of Mail only when no usable ID token came back', async () => {
    server.route(`POST ${ISSUER}/oauth/token`, () =>
      json({ access_token: 'fictional-access', token_type: 'Bearer', expires_in: 900, id_token: 'not a token' }),
    )
    await signIn()
    await signOutFromMenu()
    expect(navigation.urls).toEqual([])
  })
})

describe('mail settings on the server', () => {
  function putBodies(): Array<Record<string, unknown>> {
    return server.calls
      .filter((call) => call.method === 'PUT' && call.url === `${ACCOUNT_API}/v1/mail/preferences`)
      .map((call) => call.body as Record<string, unknown>)
  }

  async function openGeneral(): Promise<void> {
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'General' }))
  }

  it('loads remote images and summary cards from the server', async () => {
    server.route(`GET ${ACCOUNT_API}/v1/mail/preferences`, () => json({ remoteImages: 'never', summaryCards: false, composeMode: 'docked', undoSendSeconds: 10, version: 4 }))
    await signIn()
    await openGeneral()
    expect((screen.getByRole('radio', { name: 'Never load' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByRole('switch', { name: 'Summary cards' }).getAttribute('aria-checked')).toBe('false')
  })

  it('saves changes in order with the latest version', async () => {
    let version = 3
    server.route(`GET ${ACCOUNT_API}/v1/mail/preferences`, () => json({ remoteImages: 'ask', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version }))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/preferences`, (_url, _init, body) => {
      const next = body as { remoteImages: string; summaryCards: boolean; composeMode: string; undoSendSeconds: number; version: number }
      if (next.version !== version) return json({ error: { code: 'mail_preferences_changed' } }, 409)
      version += 1
      return json({ ...next, version })
    })
    await signIn()
    await openGeneral()
    await fireEvent.click(screen.getByRole('radio', { name: 'Never load' }))
    await fireEvent.click(screen.getByRole('switch', { name: 'Summary cards' }))
    await waitFor(() => expect(putBodies()).toHaveLength(2))
    expect(putBodies()).toEqual([
      { remoteImages: 'never', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version: 3 },
      { remoteImages: 'never', summaryCards: false, composeMode: 'docked', undoSendSeconds: 10, version: 4 },
    ])
    expect(screen.getByRole('status').textContent).toBe('')
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('sends only the fields a server without compose settings knows', async () => {
    server.route(`GET ${ACCOUNT_API}/v1/mail/preferences`, () => json({ remoteImages: 'ask', summaryCards: true, version: 2 }))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/preferences`, (_url, _init, body) => json({ ...(body as object), version: 3 }))
    await signIn()
    await openGeneral()
    await fireEvent.click(screen.getByRole('radio', { name: 'Never load' }))
    await waitFor(() => expect(putBodies()).toHaveLength(1))
    expect(putBodies()[0]).toEqual({ remoteImages: 'never', summaryCards: true, version: 2 })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('reloads settings changed in another window', async () => {
    let calls = 0
    server.route(`GET ${ACCOUNT_API}/v1/mail/preferences`, () => {
      calls += 1
      return calls === 1
        ? json({ remoteImages: 'ask', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version: 1 })
        : json({ remoteImages: 'ask', summaryCards: false, composeMode: 'docked', undoSendSeconds: 10, version: 2 })
    })
    server.route(`PUT ${ACCOUNT_API}/v1/mail/preferences`, () => json({ error: { code: 'mail_preferences_changed' } }, 409))
    await signIn()
    await openGeneral()
    await fireEvent.click(screen.getByRole('radio', { name: 'Never load' }))
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('changed in another window'))
    expect((screen.getByRole('radio', { name: 'Ask' }) as HTMLInputElement).checked).toBe(true)
    expect(screen.getByRole('switch', { name: 'Summary cards' }).getAttribute('aria-checked')).toBe('false')
  })

  it('shows what the server holds after a failed save, on screen and in the browser copy', async () => {
    let held: { remoteImages: string; summaryCards: boolean; composeMode: string; undoSendSeconds: number; version: number } = { remoteImages: 'ask', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version: 1 }
    let puts = 0
    const release: Array<() => void> = []
    server.route(`GET ${ACCOUNT_API}/v1/mail/preferences`, () => json(held))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/preferences`, async (_url, _init, body) => {
      puts += 1
      const next = body as typeof held
      if (puts === 1) await new Promise<void>((resolve) => release.push(resolve))
      if (puts === 3) return json({ error: { code: 'too_many_attempts' } }, 429)
      if (next.version !== held.version) return json({ error: { code: 'mail_preferences_changed' } }, 409)
      held = { remoteImages: next.remoteImages, summaryCards: next.summaryCards, composeMode: 'docked', undoSendSeconds: 10, version: held.version + 1 }
      return json(held)
    })
    await signIn()
    await openGeneral()
    await fireEvent.click(screen.getByRole('radio', { name: 'Never load' }))
    await waitFor(() => expect(release.length).toBe(1))
    await fireEvent.click(screen.getByRole('switch', { name: 'Summary cards' }))
    await fireEvent.click(screen.getByRole('radio', { name: 'Ask' }))
    release[0]()
    await waitFor(() => expect(puts).toBe(3))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Mail settings could not be saved. Try again.'))
    const screenCards = screen.getByRole('switch', { name: 'Summary cards' }).getAttribute('aria-checked') === 'true'
    const screenImages = (screen.getByRole('radio', { name: 'Never load' }) as HTMLInputElement).checked ? 'never' : 'ask'
    expect({ remoteImages: screenImages, summaryCards: screenCards }).toEqual({ remoteImages: held.remoteImages, summaryCards: held.summaryCards })
    const stored = JSON.parse(window.localStorage.getItem('sesame-mail.preferences') ?? '{}')
    expect({ remoteImages: stored.remoteImages, summaryCards: stored.smartCards }).toEqual({ remoteImages: held.remoteImages, summaryCards: held.summaryCards })
  })

  it('writes the server values to the browser copy after a failed save', async () => {
    let gets = 0
    server.route(`GET ${ACCOUNT_API}/v1/mail/preferences`, () => {
      gets += 1
      return json(gets === 1 ? { remoteImages: 'ask', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version: 1 } : { remoteImages: 'ask', summaryCards: false, composeMode: 'docked', undoSendSeconds: 10, version: 2 })
    })
    server.route(`PUT ${ACCOUNT_API}/v1/mail/preferences`, () => json({ error: { code: 'mail_error' } }, 500))
    await signIn()
    await openGeneral()
    await fireEvent.click(screen.getByRole('radio', { name: 'Never load' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Mail settings could not be saved. Try again.'))
    const stored = JSON.parse(window.localStorage.getItem('sesame-mail.preferences') ?? '{}')
    expect({ remoteImages: stored.remoteImages, smartCards: stored.smartCards }).toEqual({ remoteImages: 'ask', smartCards: false })
    expect(screen.getByRole('switch', { name: 'Summary cards' }).getAttribute('aria-checked')).toBe('false')
  })

  it('puts the old setting back when saving fails', async () => {
    server.route(`PUT ${ACCOUNT_API}/v1/mail/preferences`, () => json({ error: { code: 'mail_error' } }, 500))
    await signIn()
    await openGeneral()
    await fireEvent.click(screen.getByRole('radio', { name: 'Never load' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Mail settings could not be saved. Try again.'))
    expect((screen.getByRole('radio', { name: 'Ask' }) as HTMLInputElement).checked).toBe(true)
  })

  it('keeps the theme in this browser only', async () => {
    await signIn()
    await openGeneral()
    await fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(putBodies()).toEqual([])
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })
})
