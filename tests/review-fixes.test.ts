import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import AccountMenu from '../src/lib/components/AccountMenu.svelte'
import RichEditor from '../src/lib/components/RichEditor.svelte'
import { buildAccountLinks } from '../src/lib/accountLinks'
import { JmapClient, cleanIdentityInput, type OutgoingMessage } from '../src/lib/jmap'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { ThemePreference } from '../src/lib/preferences'
import { openSettings } from './support/ui'

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

async function settle(): Promise<void> {
  await tick()
  await tick()
}

async function openSettingsSection(name: string): Promise<void> {
  await openSettings()
  await fireEvent.click(screen.getByRole('button', { name }))
}

describe('session guard', () => {
  it('treats work started before sign out as stale', () => {
    const guard = new SessionGuard()
    const before = guard.snapshot()
    expect(guard.isCurrent(before)).toBe(true)
    guard.invalidate()
    expect(guard.isCurrent(before)).toBe(false)
    expect(guard.isCurrent(guard.snapshot())).toBe(true)
  })
})

describe('remote images', () => {
  it('stops showing images already shown once Never load is chosen', async () => {
    render(App)
    await fireEvent.click(within(document.querySelector('.message-list') as HTMLElement).getByText('Birch Books'))
    await fireEvent.click(screen.getByRole('button', { name: 'Show images' }))
    expect(document.querySelector('.reading-body img')).not.toBeNull()
    await openSettingsSection('General')
    await fireEvent.click(screen.getByRole('radio', { name: 'Never load' }))
    await fireEvent.click(screen.getByRole('button', { name: /^Inbox/ }))
    await fireEvent.click(within(document.querySelector('.message-list') as HTMLElement).getByText('Birch Books'))
    expect(document.querySelector('.reading-body img')).toBeNull()
    await openSettingsSection('General')
    await fireEvent.click(screen.getByRole('radio', { name: 'Ask' }))
    await fireEvent.click(screen.getByRole('button', { name: /^Inbox/ }))
    await fireEvent.click(within(document.querySelector('.message-list') as HTMLElement).getByText('Birch Books'))
    expect(document.querySelector('.reading-body img')).toBeNull()
    expect(screen.getByRole('button', { name: 'Show images' })).toBeTruthy()
  })
})

describe('settings controls', () => {
  it('uses native radio groups so arrow keys move the choice', async () => {
    render(App)
    await openSettingsSection('General')
    const dark = screen.getByRole('radio', { name: 'Dark' }) as HTMLInputElement
    const light = screen.getByRole('radio', { name: 'Light' }) as HTMLInputElement
    expect(dark.tagName).toBe('INPUT')
    expect(dark.name).toBe(light.name)
    await fireEvent.click(dark)
    expect(dark.checked).toBe(true)
    expect(light.checked).toBe(false)
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    const never = screen.getByRole('radio', { name: 'Never load' }) as HTMLInputElement
    expect(never.name).not.toBe(dark.name)
  })

  it('clears a new app password when leaving Mail apps', async () => {
    render(App)
    await openSettingsSection('Mail apps')
    await fireEvent.input(screen.getByLabelText('App password label'), { target: { value: 'Tablet' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Create password' }))
    const secret = document.querySelector('.new-secret .row-code')?.textContent ?? ''
    expect(secret).not.toBe('')
    await fireEvent.click(screen.getByRole('button', { name: 'General' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Mail apps' }))
    expect(document.querySelector('.new-secret')).toBeNull()
    expect(document.body.textContent).not.toContain(secret)
  })

  it('leaves the message screen after archiving on a phone', async () => {
    render(App)
    const layout = document.querySelector('.mail-layout') as HTMLElement
    await fireEvent.click(within(document.querySelector('.message-list') as HTMLElement).getByText('Birch Books'))
    expect(layout.classList.contains('message-open')).toBe(true)
    await fireEvent.click(within(document.querySelector('.reading-pane') as HTMLElement).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(layout.classList.contains('message-open')).toBe(false))
  })
})

describe('phone focus', () => {
  it('moves focus into an opened message and back to its row', async () => {
    render(App)
    const row = document.querySelector('[data-message-id]') as HTMLElement
    row.focus()
    await fireEvent.click(row)
    await settle()
    const back = document.querySelector('.reading-pane .back-button') as HTMLElement
    expect(document.activeElement).toBe(back)
    await fireEvent.click(back)
    await settle()
    expect(document.activeElement).toBe(document.querySelector(`[data-message-id="${row.dataset.messageId}"]`))
  })

  it('moves focus into a settings section and back to its button', async () => {
    render(App)
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Encryption' }))
    await settle()
    const back = document.querySelector('.settings-content .back-button') as HTMLElement
    expect(document.activeElement).toBe(back)
    await fireEvent.click(back)
    await settle()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Encryption' }))
  })

  it('keeps focus inside the open drawer and returns it to the toggle', async () => {
    render(App)
    const toggle = screen.getByRole('button', { name: 'Folders' })
    await fireEvent.click(toggle)
    await settle()
    const sidebar = document.getElementById('mail-sidebar') as HTMLElement
    expect(sidebar.contains(document.activeElement)).toBe(true)
    expect((document.querySelector('.workspace') as HTMLElement).inert).toBe(true)
    expect((document.querySelector('.mobile-bar') as HTMLElement).inert).toBe(true)
    await fireEvent.keyDown(window, { key: 'Escape' })
    await settle()
    expect(document.activeElement).toBe(toggle)
    expect((document.querySelector('.workspace') as HTMLElement).inert).toBe(false)
  })

  it('focuses the Settings heading when Settings is chosen from the menu', async () => {
    render(App)
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
    await settle()
    expect(document.activeElement).toBe(screen.getByRole('heading', { level: 1, name: 'Settings' }))
  })
})

describe('account menu keys after a click', () => {
  function props() {
    return {
      name: 'Mira Kalne',
      address: 'mira@mail.example.test',
      links: buildAccountLinks('https://account.example.test'),
      theme: 'system' as ThemePreference,
      onThemeChange: () => {},
      onOpenMail: () => {},
      onOpenSettings: () => {},
    }
  }

  it('closes with Escape or Tab on the trigger', async () => {
    render(AccountMenu, { props: props() })
    const trigger = screen.getByRole('button', { name: /Account menu/ })
    trigger.focus()
    await fireEvent.click(trigger)
    await fireEvent.keyDown(trigger, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
    await fireEvent.click(trigger)
    await fireEvent.keyDown(trigger, { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('returns focus to the trigger after a link and keeps the heading out of the menu', async () => {
    render(AccountMenu, { props: props() })
    const trigger = screen.getByRole('button', { name: /Account menu/ })
    await fireEvent.click(trigger)
    const menu = screen.getByRole('menu')
    expect(within(menu).queryByText('mira@mail.example.test')).toBeNull()
    const help = screen.getByRole('menuitem', { name: 'Help' })
    help.addEventListener('click', (event) => event.preventDefault())
    await fireEvent.click(help)
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })
})

describe('identity text', () => {
  const unsafe = [' ', ' ', '‮', '⁦', '‏', '\u0085', '؜']

  it('refuses line separators and direction controls in the name', () => {
    for (const ch of unsafe) {
      expect(() => cleanIdentityInput({ name: `Mira${ch}Kalne`, textSignature: '' })).toThrow('one line')
    }
    expect(cleanIdentityInput({ name: '  Mira Kalne  ', textSignature: '' }).name).toBe('Mira Kalne')
  })

  it('allows tabs and new lines in a signature but nothing else invisible', () => {
    expect(cleanIdentityInput({ name: 'Mira', textSignature: 'Mira\tK\r\nStudio' }).textSignature).toBe('Mira\tK\nStudio')
    for (const ch of unsafe) {
      expect(() => cleanIdentityInput({ name: 'Mira', textSignature: `Mira${ch}K` })).toThrow('cannot be sent')
    }
    expect(() => cleanIdentityInput({ name: 'Mira', textSignature: 'x'.repeat(2001) })).toThrow('2000 characters')
  })

  it('refuses a sender name with a direction control before any request', async () => {
    const fetchImpl = vi.fn()
    const client = new JmapClient('https://mail.example.test', 'tok', fetchImpl as unknown as typeof fetch)
    await expect(
      client.sendDraft({
        message: outgoing({ from: { name: 'Mira\u202egnp.exe', email: 'mira@mail.example.test' } }),
        draftsMailboxId: 'drafts',
        sentMailboxId: 'sent',
      }),
    ).rejects.toThrow('cannot be sent')
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

describe('device theme', () => {
  it('follows the device when it switches between light and dark', async () => {
    const listeners: Array<(event: MediaQueryListEvent) => void> = []
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: false,
      media: query,
      addEventListener: (_type: string, fn: (event: MediaQueryListEvent) => void) => listeners.push(fn),
      removeEventListener: () => {},
    }))
    render(App)
    expect(document.documentElement.getAttribute('data-theme')).toBe('light')
    for (const fn of listeners) fn({ matches: true } as MediaQueryListEvent)
    await settle()
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })
})

describe('compose', () => {
  it('keeps what was typed when the starting text changes', async () => {
    const base = { html: '<p><br></p><p>-- <br>Mira</p>', plain: false, plainText: '', label: 'Message', showToolbar: false, onChange: () => {}, onFiles: () => {}, onSubmitShortcut: () => {} }
    const view = render(RichEditor, { props: base })
    const body = screen.getByRole('textbox', { name: 'Message' })
    expect(body.innerHTML).toBe('<p><br></p><p>-- <br>Mira</p>')
    body.innerHTML = '<p>Draft text</p>'
    await fireEvent.input(body)
    await view.rerender({ ...base, html: '<p>-- <br>Someone else</p>' })
    expect(body.innerHTML).toBe('<p>Draft text</p>')
  })
})

describe('second review fixes', () => {
  it('clears a new app password when going Back on a phone', async () => {
    render(App)
    await openSettingsSection('Mail apps')
    await fireEvent.input(screen.getByLabelText('App password label'), { target: { value: 'Phone' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Create password' }))
    const secret = document.querySelector('.new-secret .row-code')?.textContent ?? ''
    expect(secret).not.toBe('')
    await fireEvent.click(document.querySelector('.settings-content .back-button') as HTMLElement)
    expect(document.body.textContent).not.toContain(secret)
  })

  it('keeps focus on the alias controls through turn off, cancel and confirm', async () => {
    render(App)
    await openSettingsSection('Addresses')
    const turnOff = screen.getAllByRole('button', { name: /^Turn off .+@/ })[0]
    const address = (turnOff.getAttribute('aria-label') ?? '').replace('Turn off ', '')
    await fireEvent.click(turnOff)
    await settle()
    const group = screen.getByRole('group', { name: `Turn off ${address}` })
    expect(document.getElementById(group.getAttribute('aria-describedby') ?? '')?.textContent).toContain('cannot turn it back on')
    expect(document.activeElement).toBe(within(group).getByRole('button', { name: 'Cancel' }))
    await fireEvent.click(within(group).getByRole('button', { name: 'Cancel' }))
    await settle()
    expect(document.activeElement).toBe(screen.getByRole('button', { name: `Turn off ${address}` }))
    await fireEvent.click(screen.getByRole('button', { name: `Turn off ${address}` }))
    await settle()
    await fireEvent.click(within(screen.getByRole('group', { name: `Turn off ${address}` })).getByRole('button', { name: 'Turn off' }))
    await settle()
    expect((document.activeElement as HTMLElement).dataset.aliasRow).toBeTruthy()
  })

  it('focuses the confirm row when Turn off alias is chosen in a message', async () => {
    render(App)
    await fireEvent.click(screen.getByRole('button', { name: 'Turn off alias' }))
    await settle()
    const group = screen.getByRole('group', { name: /^Turn off / })
    expect(document.activeElement).toBe(within(group).getByRole('button', { name: 'Cancel' }))
  })

  it('moves focus to the list after archiving', async () => {
    render(App)
    await fireEvent.click(within(document.querySelector('.message-list') as HTMLElement).getByText('Birch Books'))
    const archive = within(document.querySelector('.reading-pane') as HTMLElement).getByRole('button', { name: 'Archive' })
    archive.focus()
    await fireEvent.click(archive)
    await waitFor(() => expect((document.activeElement as HTMLElement).classList.contains('message-row')).toBe(true))
  })

  it('closes an open menu with Enter or Space on the trigger', async () => {
    render(AccountMenu, {
      props: {
        name: 'Mira Kalne',
        address: 'mira@mail.example.test',
        links: null,
        theme: 'system' as ThemePreference,
        onThemeChange: () => {},
        onOpenMail: () => {},
        onOpenSettings: () => {},
      },
    })
    const trigger = screen.getByRole('button', { name: /Account menu/ })
    for (const key of ['Enter', ' ']) {
      await fireEvent.click(trigger)
      expect(screen.getByRole('menu')).toBeTruthy()
      await fireEvent.keyDown(trigger, { key })
      expect(screen.queryByRole('menu')).toBeNull()
      expect(document.activeElement).toBe(trigger)
    }
  })

  it('refuses a subject with a direction control or line separator', async () => {
    const fetchImpl = vi.fn()
    const client = new JmapClient('https://mail.example.test', 'tok', fetchImpl as unknown as typeof fetch)
    for (const subject of ['Invoice‮fdp.exe', 'Hello Bcc: x@example.test']) {
      await expect(
        client.sendDraft({ message: outgoing({ subject }), draftsMailboxId: 'drafts', sentMailboxId: 'sent' }),
      ).rejects.toThrow('cannot be sent')
    }
    expect(fetchImpl).not.toHaveBeenCalled()
  })
})

function outgoing(patch: Partial<OutgoingMessage> = {}): OutgoingMessage {
  return {
    from: { name: 'Mira', email: 'mira@mail.example.test' },
    to: ['lena@example.test'],
    cc: [],
    bcc: [],
    subject: 'Hello',
    html: '<p>Hi</p>',
    text: 'Hi',
    attachments: [],
    ...patch,
  }
}
