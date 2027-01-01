import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { ACCOUNT_API, ADDRESS, FakeServer, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'
import { pick } from './support/ui'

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

async function openRules(): Promise<void> {
  await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
  await fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
  await fireEvent.click(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('button', { name: /Rules/ }))
  await waitFor(() => expect(screen.getByRole('heading', { name: 'Filters' })).toBeTruthy())
}

function settingsCalls(name: string): number {
  return server.calls.filter((call) => JSON.stringify(call.body ?? '').includes(`"${name}"`)).length
}

describe('rules the server acts on', () => {
  it('refuses a bad auto reply before any request and saves a good one', async () => {
    server.messages = [mail('m1', 'mb-in', 1)]
    await signIn('m1')
    await openRules()
    const form = screen.getByRole('form', { name: 'Auto reply' })
    await fireEvent.click(within(form).getByRole('switch'))
    await fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    expect(within(form).getByRole('alert').textContent).toBe('Write the reply people get.')
    await fireEvent.input(within(form).getByLabelText('Reply'), { target: { value: 'Back on Monday.' } })
    await fireEvent.input(within(form).getByLabelText('First day'), { target: { value: '2026-12-20' } })
    await fireEvent.input(within(form).getByLabelText('Last day'), { target: { value: '2026-12-19' } })
    await fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    expect(within(form).getByRole('alert').textContent).toBe('The last day is before the first day.')
    expect(settingsCalls('VacationResponse/set')).toBe(0)
    await fireEvent.input(within(form).getByLabelText('Last day'), { target: { value: '2026-12-22' } })
    await fireEvent.click(within(form).getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(server.vacation.isEnabled).toBe(true))
    expect(server.vacation.textBody).toBe('Back on Monday.')
    expect(server.vacation.toDate).toBe(new Date(2026, 11, 23).toISOString().replace('.000Z', 'Z'))
  })

  it('keeps auto reply on while filters and blocks change', async () => {
    server.messages = [mail('m1', 'mb-in', 1)]
    server.vacation = { id: 'singleton', isEnabled: true, subject: 'Away', textBody: 'Back soon.', fromDate: null, toDate: null }
    server.scripts = [{ id: 'sc-managed', name: 'managed', isActive: true }]
    server.mailboxes!.push({ id: 'mb-proj', name: 'Projects', role: null })
    await signIn('m1')
    await openRules()
    const filter = screen.getByRole('form', { name: 'New filter' })
    await pick(within(filter).getByRole('button', { name: 'Match on' }), 'Subject')
    await fireEvent.input(within(filter).getByLabelText('Text to match'), { target: { value: 'invoice' } })
    await pick(within(filter).getByRole('button', { name: 'Folder' }), 'Projects')
    await fireEvent.click(within(filter).getByRole('button', { name: 'Add filter' }))
    await waitFor(() => expect(server.rules).toHaveLength(1))
    expect((server.rules[0].actions as Record<string, unknown>).moveTo).toEqual({ 'mb-proj': true })
    await waitFor(() => expect(screen.getByText('Subject contains invoice')).toBeTruthy())
    expect(screen.getByText('Move to Projects')).toBeTruthy()
    const block = screen.getByRole('form', { name: 'Block a sender' })
    await fireEvent.input(within(block).getByLabelText('Address or domain'), { target: { value: 'Promo.Example.Test' } })
    await fireEvent.click(within(block).getByRole('button', { name: 'Block' }))
    await waitFor(() => expect(server.blocked.map((item) => item.address)).toEqual(['@promo.example.test']))
    expect(server.vacation.isEnabled).toBe(true)
    expect(server.scripts.filter((script) => script.isActive).map((script) => script.name)).toEqual(['managed'])
    await waitFor(() => expect(screen.getByRole('button', { name: 'Delete filter Subject contains invoice' })).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Delete filter Subject contains invoice' }))
    await waitFor(() => expect(server.rules).toHaveLength(0))
  })

  it('saves the comparison and the action that are shown', async () => {
    server.messages = [mail('m1', 'mb-in', 1)]
    server.scripts = [{ id: 'sc-managed', name: 'managed', isActive: true }]
    await signIn('m1')
    await openRules()
    for (const [match, action, saved] of [['is', 'Star', { $flagged: true }], ['contains', 'Mark as read', { $seen: true }]] as const) {
      const filter = screen.getByRole('form', { name: 'New filter' })
      await pick(within(filter).getByRole('button', { name: 'How to match' }), match)
      await pick(within(filter).getByRole('button', { name: 'Then' }), action)
      await fireEvent.input(within(filter).getByLabelText('Text to match'), { target: { value: `kai-${match}@example.test` } })
      const before = server.rules.length
      await fireEvent.click(within(filter).getByRole('button', { name: 'Add filter' }))
      await waitFor(() => expect(server.rules).toHaveLength(before + 1))
      const rule = server.rules.at(-1) as { actions: Record<string, unknown> }
      expect(rule.actions.addKeywords).toEqual(saved)
      expect(JSON.stringify(rule)).toContain(`"operator":"${match}"`)
      expect(rule.actions.moveTo).toBeUndefined()
      await screen.findByText(`From ${match} kai-${match}@example.test`)
    }
  })

  it('asks before replacing filters another app made active', async () => {
    server.messages = [mail('m1', 'mb-in', 1)]
    server.scripts = [{ id: 'sc-1', name: 'Desk filters', isActive: true }]
    await signIn('m1')
    await openRules()
    expect(screen.getByText('Filters from Desk filters are on. Saving here replaces them.')).toBeTruthy()
    const block = screen.getByRole('form', { name: 'Block a sender' })
    await fireEvent.input(within(block).getByLabelText('Address or domain'), { target: { value: 'kai@example.test' } })
    await fireEvent.click(within(block).getByRole('button', { name: 'Block' }))
    const dialog = await screen.findByRole('dialog', { name: 'Replace filters' })
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }))
    expect(server.blocked).toEqual([])
    expect(settingsCalls('x:BlockedSender/set')).toBe(0)
    await fireEvent.click(within(block).getByRole('button', { name: 'Block' }))
    await fireEvent.click(within(await screen.findByRole('dialog', { name: 'Replace filters' })).getByRole('button', { name: 'Replace' }))
    await waitFor(() => expect(server.blocked.map((item) => item.address)).toEqual(['kai@example.test']))
    await waitFor(() => expect(screen.queryByText('Filters from Desk filters are on. Saving here replaces them.')).toBeNull())
  })

  it('stops at the blocked sender limit without a request', async () => {
    server.messages = [mail('m1', 'mb-in', 1)]
    server.blocked = Array.from({ length: 1024 }, (_, i) => ({ id: `bl-${i}`, address: `sender${i}@example.test` }))
    await signIn('m1')
    await openRules()
    const block = screen.getByRole('form', { name: 'Block a sender' })
    await fireEvent.input(within(block).getByLabelText('Address or domain'), { target: { value: 'one.more@example.test' } })
    await fireEvent.click(within(block).getByRole('button', { name: 'Block' }))
    expect(within(block).getByRole('alert').textContent).toBe('You can block up to 1024 senders.')
    expect(settingsCalls('x:BlockedSender/set')).toBe(0)
  })

  it('blocks a sender from the open message and moves it to Junk', async () => {
    server.messages = [mail('m1', 'mb-in', 1, { from: [{ name: 'Promo', email: 'deals@promo.example.test' }] })]
    server.scripts = [{ id: 'sc-1', name: 'Desk filters', isActive: true }]
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    await fireEvent.click(within(pane).getByRole('menuitem', { name: 'Block sender' }))
    const dialog = await screen.findByRole('dialog', { name: 'Block sender' })
    await waitFor(() => expect(within(dialog).getByText('Their mail will go to Junk. Filters from Desk filters will be turned off.')).toBeTruthy())
    await fireEvent.click(within(dialog).getByLabelText('Everyone at promo.example.test'))
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Block' }))
    await waitFor(() => expect(server.blocked.map((item) => item.address)).toEqual(['@promo.example.test']))
    await waitFor(() => expect(boxesOf('m1')).toEqual(['mb-junk']))
  })

  it('leaves a message that is already in Junk alone when its sender is blocked', async () => {
    server.messages = [mail('m1', 'mb-in', 1), mail('j1', 'mb-junk', 1, { from: [{ name: 'Promo', email: 'deals@promo.example.test' }] })]
    await signIn('m1')
    await fireEvent.click(within(document.getElementById('mail-sidebar') as HTMLElement).getByRole('button', { name: /^Junk/ }))
    await waitFor(() => expect(row('j1')).toBeTruthy())
    await fireEvent.click(row('j1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    await fireEvent.click(within(pane).getByRole('menuitem', { name: 'Block sender' }))
    const block = within(await screen.findByRole('dialog', { name: 'Block sender' })).getByRole('button', { name: 'Block' }) as HTMLButtonElement
    await waitFor(() => expect(block.disabled).toBe(false))
    await fireEvent.click(block)
    await waitFor(() => expect(server.blocked.map((item) => item.address)).toEqual(['deals@promo.example.test']))
    await new Promise((done) => setTimeout(done, 50))
    expect(server.messages.find((item) => item.id === 'j1')?.keywords).not.toHaveProperty('$junk')
  })

  it("never offers to block everyone at the user's own mail domain", async () => {
    server.messages = [mail('m1', 'mb-in', 1, { from: [{ name: 'Kai', email: 'kai@mail.example.test' }] })]
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    await fireEvent.click(within(pane).getByRole('menuitem', { name: 'Block sender' }))
    const dialog = await screen.findByRole('dialog', { name: 'Block sender' })
    expect(within(dialog).getAllByRole('radio')).toHaveLength(1)
    expect(within(dialog).queryByText(/Everyone at/)).toBeNull()
  })

  it('saves a signature for one address only and uses it when that address sends', async () => {
    server.messages = [mail('m1', 'mb-in', 1)]
    server.identities = [
      { id: 'id-1', email: ADDRESS, name: 'Mira Kalne', textSignature: 'Mira' },
      { id: 'id-2', email: 'work@mail.example.test', name: 'Mira at Work', textSignature: '' },
    ]
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () =>
      json({
        primaryAddress: ADDRESS,
        aliases: [{ id: 'al-1', address: 'work@mail.example.test', note: 'Work', active: true, createdAt: '2026-12-01T10:00:00Z' }],
        customDomains: [],
        planTier: 'free',
        quotaBytes: 15e9,
        usedBytes: 1e9,
      }),
    )
    await signIn('m1')
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
    await fireEvent.click(within(screen.getByRole('navigation', { name: 'Settings sections' })).getByRole('button', { name: /Addresses/ }))
    await pick(await screen.findByRole('button', { name: 'Address' }), 'work@mail.example.test')
    await fireEvent.input(screen.getByLabelText('Signature'), { target: { value: 'Team lead' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    await waitFor(() => expect(server.identities[1].textSignature).toBe('Team lead'))
    expect(server.identities[0].textSignature).toBe('Mira')
    await waitFor(() => expect(screen.getAllByText('Name and signature saved.').length).toBeGreaterThan(0))
    await fireEvent.click(screen.getAllByRole('button', { name: 'Compose' })[0])
    await waitFor(() => expect(document.querySelector('[data-composer]')?.textContent).toContain('Mira'))
    expect(document.querySelector('[data-composer]')?.textContent).not.toContain('Team lead')
    const composer = document.querySelector('[data-composer]') as HTMLElement
    await pick(within(composer).getByRole('button', { name: 'From' }), 'work@mail.example.test')
    await waitFor(() => expect(composer.textContent).toContain('Team lead'))
  })

  it('waits for the filter check before it lets Block run', async () => {
    server.messages = [mail('m1', 'mb-in', 1, { from: [{ name: 'Promo', email: 'deals@promo.example.test' }] })]
    server.scripts = [{ id: 'sc-1', name: 'Desk filters', isActive: true }]
    let releaseCheck: () => void = () => undefined
    const checkHeld = new Promise<void>((resolve) => {
      releaseCheck = resolve
    })
    server.route(`POST ${JMAP}/jmap/api`, async (_url, _init, body) => {
      const first = (body as { methodCalls: Array<[string]> }).methodCalls[0]?.[0]
      if (first === 'VacationResponse/get') await checkHeld
      return server.handleJmap(body)
    })
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    await fireEvent.click(within(pane).getByRole('menuitem', { name: 'Block sender' }))
    const dialog = await screen.findByRole('dialog', { name: 'Block sender' })
    const block = within(dialog).getByRole('button', { name: 'Block' }) as HTMLButtonElement
    expect(block.disabled).toBe(true)
    await fireEvent.click(block)
    expect(settingsCalls('x:BlockedSender/set')).toBe(0)
    releaseCheck()
    await waitFor(() => expect(within(dialog).getByText('Their mail will go to Junk. Filters from Desk filters will be turned off.')).toBeTruthy())
    expect(block.disabled).toBe(false)
  })

  it('keeps Block off when the filter check fails', async () => {
    server.messages = [mail('m1', 'mb-in', 1, { from: [{ name: 'Promo', email: 'deals@promo.example.test' }] })]
    server.route(`POST ${JMAP}/jmap/api`, async (_url, _init, body) => {
      const first = (body as { methodCalls: Array<[string]> }).methodCalls[0]?.[0]
      if (first === 'VacationResponse/get') return json({}, 503)
      return server.handleJmap(body)
    })
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    await fireEvent.click(within(pane).getByRole('menuitem', { name: 'Block sender' }))
    const dialog = await screen.findByRole('dialog', { name: 'Block sender' })
    await waitFor(() => expect(within(dialog).getByText('Could not check your filters. Close this and try again.')).toBeTruthy())
    expect((within(dialog).getByRole('button', { name: 'Block' }) as HTMLButtonElement).disabled).toBe(true)
    expect(settingsCalls('x:BlockedSender/set')).toBe(0)
  })

  it('refuses a new block from the message menu once the list is full', async () => {
    server.messages = [mail('m1', 'mb-in', 1, { from: [{ name: 'Promo', email: 'deals@promo.example.test' }] })]
    server.blocked = Array.from({ length: 1024 }, (_, i) => ({ id: `b-${i}`, address: `sender${i}@spam.example.test` }))
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    await fireEvent.click(within(pane).getByRole('menuitem', { name: 'Block sender' }))
    const dialog = await screen.findByRole('dialog', { name: 'Block sender' })
    const block = within(dialog).getByRole('button', { name: 'Block' }) as HTMLButtonElement
    await waitFor(() => expect(block.disabled).toBe(false))
    await fireEvent.click(block)
    await waitFor(() => expect(within(dialog).getByText('You can block up to 1024 senders.')).toBeTruthy())
    expect(settingsCalls('x:BlockedSender/set')).toBe(0)
  })

  it('refuses to block a sender who is already blocked from the message menu', async () => {
    server.messages = [mail('m1', 'mb-in', 1, { from: [{ name: 'Promo', email: 'deals@promo.example.test' }] })]
    server.blocked = [{ id: 'b-1', address: 'deals@promo.example.test' }]
    await signIn('m1')
    await fireEvent.click(row('m1')!)
    const pane = document.querySelector('.reading-pane') as HTMLElement
    await fireEvent.click(within(pane).getByRole('button', { name: 'More actions' }))
    await fireEvent.click(within(pane).getByRole('menuitem', { name: 'Block sender' }))
    const dialog = await screen.findByRole('dialog', { name: 'Block sender' })
    const block = within(dialog).getByRole('button', { name: 'Block' }) as HTMLButtonElement
    await waitFor(() => expect(block.disabled).toBe(false))
    await fireEvent.click(block)
    await waitFor(() => expect(within(dialog).getByText('That sender is already blocked.')).toBeTruthy())
    expect(settingsCalls('x:BlockedSender/set')).toBe(0)
  })

  async function alertsAfterRefresh(on: boolean): Promise<string[]> {
    const created: string[] = []
    vi.stubGlobal(
      'Notification',
      Object.assign(
        function Notification(title: string) {
          created.push(title)
        },
        { permission: 'granted', requestPermission: async () => 'granted' },
      ),
    )
    const focus = vi.spyOn(document, 'hasFocus').mockReturnValue(false)
    try {
      if (on) window.localStorage.setItem('sesame-mail.preferences', JSON.stringify({ notifications: true }))
      server.messages = [mail('m1', 'mb-in', 1)]
      await signIn('m1')
      server.messages = [...server.messages, mail('m2', 'mb-in', 2, { keywords: {} })]
      await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      await waitFor(() => expect(row('m2')).toBeTruthy())
      await new Promise((resolve) => setTimeout(resolve, 50))
      return created
    } finally {
      focus.mockRestore()
      vi.unstubAllGlobals()
    }
  }

  it('shows an alert for new Inbox mail once the user turned alerts on', async () => {
    expect(await alertsAfterRefresh(true)).toEqual(['Sender m2'])
  })

  it('shows no alert while alerts are off, even with browser permission', async () => {
    expect(await alertsAfterRefresh(false)).toEqual([])
  })

  it('says when the browser cannot show alerts and never asks again after a denial', async () => {
    server.messages = [mail('m1', 'mb-in', 1)]
    await signIn('m1')
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
    const alerts = screen.getByRole('switch', { name: 'New mail alerts' })
    await fireEvent.click(alerts)
    await waitFor(() => expect(screen.getByText('This browser cannot show alerts.')).toBeTruthy())
    expect(alerts.getAttribute('aria-checked')).toBe('false')
    const request = vi.fn(async () => 'denied')
    vi.stubGlobal('Notification', Object.assign(function Notification() {}, { permission: 'denied', requestPermission: request }))
    try {
      await fireEvent.click(alerts)
      await waitFor(() => expect(screen.getByText('Alerts are blocked in your browser settings for this site.')).toBeTruthy())
      expect(request).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
