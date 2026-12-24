import { readFileSync } from 'node:fs'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import App from '../src/App.svelte'
import AccountMenu from '../src/lib/components/AccountMenu.svelte'
import { buildAccountLinks, formatStorage } from '../src/lib/accountLinks'
import { JmapClient, cleanIdentityInput } from '../src/lib/jmap'
import { openSettings } from './support/ui'
import {
  DEFAULT_PREFERENCES,
  PREFERENCES_STORAGE_KEY,
  loadPreferences,
  parsePreferences,
  resolveTheme,
  savePreferences,
  type ThemePreference,
} from '../src/lib/preferences'

const links = buildAccountLinks('https://account.example.test')

function menuProps(overrides: Record<string, unknown> = {}) {
  const calls = { theme: [] as ThemePreference[], mail: 0, settings: 0, signOut: 0 }
  const props = {
    name: 'Mira Kalne',
    address: 'mira@mail.example.test',
    storage: '2.1 GB of 15 GB used',
    links,
    theme: 'system' as ThemePreference,
    onThemeChange: (value: ThemePreference) => {
      calls.theme.push(value)
    },
    onOpenMail: () => {
      calls.mail += 1
    },
    onOpenSettings: () => {
      calls.settings += 1
    },
    onSignOut: (() => {
      calls.signOut += 1
    }) as (() => void) | undefined,
    ...overrides,
  }
  return { props, calls }
}

beforeEach(() => {
  window.localStorage.clear()
  document.documentElement.removeAttribute('data-theme')
})

afterEach(() => {
  cleanup()
})

describe('mail preferences', () => {
  it('falls back to defaults for malformed, oversized, wrong-typed and unknown values', () => {
    expect(parsePreferences(null)).toEqual(DEFAULT_PREFERENCES)
    expect(parsePreferences('{not json')).toEqual(DEFAULT_PREFERENCES)
    expect(parsePreferences('[]')).toEqual(DEFAULT_PREFERENCES)
    expect(parsePreferences('"dark"')).toEqual(DEFAULT_PREFERENCES)
    expect(parsePreferences(JSON.stringify({ theme: 'dark', pad: 'x'.repeat(2000) }))).toEqual(DEFAULT_PREFERENCES)
    expect(
      parsePreferences(JSON.stringify({ theme: 'purple', remoteImages: 'always', smartCards: 'yes', extra: 1 })),
    ).toEqual(DEFAULT_PREFERENCES)
    expect(parsePreferences(JSON.stringify({ theme: 'dark', remoteImages: 'never', smartCards: false }))).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: 'dark',
      remoteImages: 'never',
      smartCards: false,
    })
    expect(
      parsePreferences(
        JSON.stringify({ theme: 'dark', composeMode: 'floating', undoSendSeconds: 7, sidebarCollapsed: 'yes', listWidth: 'wide' }),
      ),
    ).toEqual({ ...DEFAULT_PREFERENCES, theme: 'dark' })
    expect(parsePreferences(JSON.stringify({ listWidth: 99999, undoSendSeconds: 30, composeMode: 'expanded' }))).toEqual({
      ...DEFAULT_PREFERENCES,
      listWidth: 560,
      undoSendSeconds: 30,
      composeMode: 'expanded',
    })
  })

  it('keeps working when storage is missing or throws', () => {
    const throwing = {
      getItem: () => {
        throw new Error('blocked')
      },
      setItem: () => {
        throw new Error('blocked')
      },
    }
    expect(loadPreferences(null)).toEqual(DEFAULT_PREFERENCES)
    expect(loadPreferences(throwing)).toEqual(DEFAULT_PREFERENCES)
    expect(savePreferences(throwing, { ...DEFAULT_PREFERENCES, theme: 'dark' })).toBe(false)
    expect(savePreferences(null, DEFAULT_PREFERENCES)).toBe(false)
  })

  it('writes only known keys and resolves System from the device setting', () => {
    const written: Record<string, string> = {}
    const storage = { setItem: (key: string, value: string) => (written[key] = value) }
    const dirty = { ...DEFAULT_PREFERENCES, theme: 'light', remoteImages: 'never', smartCards: true, injected: '<script>' }
    expect(savePreferences(storage, dirty as never)).toBe(true)
    expect(JSON.parse(written[PREFERENCES_STORAGE_KEY])).toEqual({
      ...DEFAULT_PREFERENCES,
      theme: 'light',
      remoteImages: 'never',
      smartCards: true,
    })
    expect(resolveTheme('system', true)).toBe('dark')
    expect(resolveTheme('system', false)).toBe('light')
    expect(resolveTheme('light', true)).toBe('light')
  })
})

describe('account links and storage text', () => {
  it('builds links on the configured origin only', () => {
    expect(links?.overview).toBe('https://account.example.test/account')
    expect(links?.security).toBe('https://account.example.test/account/security')
    expect(links?.help).toBe('https://account.example.test/support')
    expect(buildAccountLinks('https://account.example.test/some/path?next=https://evil.invalid')?.overview).toBe(
      'https://account.example.test/account',
    )
  })

  it('refuses unsafe or missing origins', () => {
    expect(buildAccountLinks('')).toBeNull()
    expect(buildAccountLinks('   ')).toBeNull()
    expect(buildAccountLinks('http://account.example.test')).toBeNull()
    expect(buildAccountLinks('javascript:alert(1)')).toBeNull()
    expect(buildAccountLinks('https://user:pass@account.example.test')).toBeNull()
    expect(buildAccountLinks('not a url')).toBeNull()
    expect(buildAccountLinks('http://127.0.0.1:4100')?.overview).toBe('http://127.0.0.1:4100/account')
  })

  it('formats storage and hides it when the numbers make no sense', () => {
    expect(formatStorage(2_140_000_000, 15_000_000_000)).toBe('2.1 GB of 15 GB used')
    expect(formatStorage(0, 1_000_000_000)).toBe('0 B of 1 GB used')
    expect(formatStorage(950, 1000)).toBe('950 B of 1 KB used')
    expect(formatStorage(16_000_000_000, 15_000_000_000)).toBe('16 GB of 15 GB used')
    expect(formatStorage(10, 0)).toBe('')
    expect(formatStorage(-1, 100)).toBe('')
    expect(formatStorage(Number.NaN, 100)).toBe('')
    expect(formatStorage(10, Number.POSITIVE_INFINITY)).toBe('')
  })
})

describe('sending identity', () => {
  it('refuses names that could break a header and oversized signatures', () => {
    expect(() => cleanIdentityInput({ name: 'Mira\r\nBcc: evil@invalid', textSignature: '' })).toThrow()
    expect(() => cleanIdentityInput({ name: 'M'.repeat(65), textSignature: '' })).toThrow()
    expect(() => cleanIdentityInput({ name: 'Mira', textSignature: 's'.repeat(2001) })).toThrow()
    expect(() => cleanIdentityInput({ name: 'Mira', textSignature: 'Line\u0000one' })).toThrow()
    expect(cleanIdentityInput({ name: '  Mira Kalne ', textSignature: 'Mira\r\nStudio\tElm\r\n\n' })).toEqual({
      name: 'Mira Kalne',
      textSignature: 'Mira\nStudio\tElm',
    })
  })

  function identityFetch(setResult: Record<string, unknown>, seen: string[]): typeof fetch {
    return async (input, init) => {
      const url = String(input)
      if (url.endsWith('/jmap/session')) {
        return new Response(
          JSON.stringify({ apiUrl: '/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc-1' } }),
          { status: 200 },
        )
      }
      const body = typeof init?.body === 'string' ? init.body : ''
      seen.push(body)
      if (body.includes('Identity/get')) {
        return new Response(
          JSON.stringify({
            methodResponses: [
              [
                'Identity/get',
                {
                  list: [
                    { id: 'id-1', email: 'mira@mail.example.test', name: 'Mira', textSignature: 'Mira K' },
                    { id: '', email: 'broken@mail.example.test' },
                    { email: 'missing-id@mail.example.test' },
                    { id: 'id-2', email: 'shop@mail.example.test', name: 7 },
                  ],
                },
                'i0',
              ],
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(JSON.stringify({ methodResponses: [['Identity/set', setResult, 'u0']] }), { status: 200 })
    }
  }

  it('reads identities and drops malformed entries', async () => {
    const client = new JmapClient('https://mail.example.test', 'tok', identityFetch({ updated: {} }, []))
    expect(await client.getIdentities()).toEqual([
      { id: 'id-1', email: 'mira@mail.example.test', name: 'Mira', textSignature: 'Mira K' },
      { id: 'id-2', email: 'shop@mail.example.test', name: '', textSignature: '' },
    ])
  })

  it('updates name and signature and reports a refused update', async () => {
    const seen: string[] = []
    const client = new JmapClient('https://mail.example.test', 'tok', identityFetch({ updated: { 'id-1': null } }, seen))
    await client.updateIdentity('id-1', { name: 'Mira Kalne', textSignature: 'Mira' })
    const sent = JSON.parse(seen[0])
    expect(sent.methodCalls[0][0]).toBe('Identity/set')
    expect(sent.methodCalls[0][1].update).toEqual({ 'id-1': { name: 'Mira Kalne', textSignature: 'Mira' } })

    const refused = new JmapClient(
      'https://mail.example.test',
      'tok',
      identityFetch({ notUpdated: { 'id-1': { type: 'forbidden' } } }, []),
    )
    await expect(refused.updateIdentity('id-1', { name: 'Mira', textSignature: '' })).rejects.toThrow('failed to update')
    await expect(refused.updateIdentity(' ', { name: 'Mira', textSignature: '' })).rejects.toThrow('Identity ID')
    await expect(refused.updateIdentity('id-1', { name: 'A\nB', textSignature: '' })).rejects.toThrow()
  })
})

describe('account menu', () => {
  it('uses the mailbox name in the sidebar and keeps the full address in the menu', async () => {
    const address = 'avery.longname@mail-test.example.invalid'
    const { props } = menuProps({ name: '', address })
    render(AccountMenu, props)
    const trigger = screen.getByRole('button', { name: 'Account menu for ' + address })
    expect(within(trigger).getByText('avery.longname')).toBeTruthy()
    await fireEvent.click(trigger)
    expect(screen.getByText(address)).toBeTruthy()
  })

  it('names Account and Mail first and Sign out last, like the other products', async () => {
    const names = () => screen.getAllByRole('menuitem').map((item) => item.textContent?.trim())
    const { props } = menuProps({ onLockKey: () => undefined })
    const view = render(AccountMenu, { props })
    await fireEvent.click(screen.getByRole('button', { name: /Account menu/ }))
    expect(names()).toEqual(['Account', 'Mail', 'Settings', 'Help', 'Lock mail', 'Sign out'])
    expect(screen.getByRole('menuitem', { name: 'Mail' }).getAttribute('aria-current')).toBe('true')
    expect(screen.getByRole('menuitem', { name: 'Account' }).getAttribute('aria-current')).toBeNull()
    view.unmount()
    render(AccountMenu, { props: { ...props, links: null } })
    await fireEvent.click(screen.getByRole('button', { name: /Account menu/ }))
    expect(names()).toEqual(['Mail', 'Settings', 'Lock mail', 'Sign out'])
  })

  it('keeps Mail marked under the pointer and rings the item with keyboard focus', () => {
    const css = readFileSync('src/lib/components/AccountMenu.svelte', 'utf8').split('<style>')[1]
    const marked = css.search(/\.account-items > button\[aria-current\] \{[^}]*background: var\(--mail-selected\);/)
    const hovered = css.search(/\.account-items > button:hover,[^{]*\{[^}]*background: var\(--control-hover\);/)
    expect(hovered).toBeGreaterThan(-1)
    expect(marked).toBeGreaterThan(hovered)
    expect(css).toMatch(/\.account-items > button:focus-visible,\s*\.account-items > a:focus-visible \{\s*box-shadow: inset 0 0 0 2px var\(--focus-ring\);/)
  })

  it('opens from the trigger and lists settings, account, theme, help and sign out', async () => {
    const { props } = menuProps()
    render(AccountMenu, { props })
    const trigger = screen.getByRole('button', { name: 'Account menu for Mira Kalne' })
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    await fireEvent.click(trigger)
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(screen.getByText('mira@mail.example.test')).toBeTruthy()
    expect(screen.getByText('2.1 GB of 15 GB used')).toBeTruthy()
    const account = screen.getByRole('menuitem', { name: 'Account' })
    expect(account.getAttribute('href')).toBe('https://account.example.test/account')
    expect(account.getAttribute('target')).toBe('_blank')
    expect(account.getAttribute('rel')).toContain('noopener')
    expect(screen.getByRole('menuitem', { name: 'Help' }).getAttribute('href')).toBe(
      'https://account.example.test/support',
    )
    expect(screen.getByRole('menuitemradio', { name: 'System' }).getAttribute('aria-checked')).toBe('true')
    expect(screen.getByRole('menuitem', { name: 'Sign out' })).toBeTruthy()
  })

  it('moves with arrow keys, closes on Escape and returns focus to the trigger', async () => {
    const { props } = menuProps()
    render(AccountMenu, { props })
    const trigger = screen.getByRole('button', { name: /Account menu/ })
    trigger.focus()
    await fireEvent.keyDown(trigger, { key: 'ArrowDown' })
    await tick()
    const account = screen.getByRole('menuitem', { name: 'Account' })
    expect(document.activeElement).toBe(account)
    await fireEvent.keyDown(account, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Mail' }))
    await fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'End' })
    expect(document.activeElement).toBe(screen.getByRole('menuitem', { name: 'Sign out' }))
    await fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'ArrowDown' })
    expect(document.activeElement).toBe(account)
    await fireEvent.keyDown(account, { key: 'Escape' })
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('closes on an outside press and on Tab without taking focus', async () => {
    const { props } = menuProps()
    render(AccountMenu, { props })
    const trigger = screen.getByRole('button', { name: /Account menu/ })
    await fireEvent.click(trigger)
    await fireEvent.pointerDown(document.body)
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.click(trigger)
    const settings = screen.getByRole('menuitem', { name: 'Settings' })
    await fireEvent.keyDown(settings, { key: 'Tab' })
    expect(screen.queryByRole('menu')).toBeNull()
  })

  it('offers Unlock key only while the key is locked', async () => {
    let unlocks = 0
    const { props } = menuProps({ onUnlockKey: () => (unlocks += 1) })
    const view = render(AccountMenu, { props })
    const trigger = screen.getByRole('button', { name: /Account menu/ })
    await fireEvent.click(trigger)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Unlock mail' }))
    expect(unlocks).toBe(1)
    expect(screen.queryByRole('menu')).toBeNull()
    view.unmount()
    render(AccountMenu, { props: { ...props, onLockKey: () => undefined } })
    await fireEvent.click(screen.getByRole('button', { name: /Account menu/ }))
    expect(screen.getByRole('menuitem', { name: 'Lock mail' })).toBeTruthy()
    expect(screen.queryByRole('menuitem', { name: 'Unlock mail' })).toBeNull()
  })

  it('runs mail, settings, theme and sign out callbacks', async () => {
    const { props, calls } = menuProps()
    render(AccountMenu, { props })
    const trigger = screen.getByRole('button', { name: /Account menu/ })
    await fireEvent.click(trigger)
    await fireEvent.click(screen.getByRole('menuitemradio', { name: 'Dark' }))
    expect(calls.theme).toEqual(['dark'])
    expect(screen.getByRole('menu')).toBeTruthy()
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Mail' }))
    expect(calls.mail).toBe(1)
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.click(trigger)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
    expect(calls.settings).toBe(1)
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.click(trigger)
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    expect(calls.signOut).toBe(1)
  })

  it('leaves out account links and sign out when they are not available', async () => {
    const { props } = menuProps({ links: null, onSignOut: undefined, name: '' })
    render(AccountMenu, { props })
    await fireEvent.click(screen.getByRole('button', { name: 'Account menu for mira@mail.example.test' }))
    expect(screen.queryByRole('menuitem', { name: 'Account' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Help' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Sign out' })).toBeNull()
  })
})

describe('mail app settings', () => {
  it('keeps folders and views in the sidebar and Settings only in the account menu', async () => {
    render(App)
    const sidebar = document.getElementById('mail-sidebar') as HTMLElement
    const labels = [...sidebar.querySelectorAll('.nav-item')].map((item) => item.textContent?.replace(/\d+/g, '').trim())
    expect(labels).toEqual(['Inbox', 'Sent', 'Drafts', 'Archive', 'Trash', 'Scheduled', 'People', 'Codes', 'Newsletters', 'Packages', 'Receipts', 'By alias'])
    expect(within(sidebar).queryByRole('button', { name: 'Settings' })).toBeNull()
    await fireEvent.click(within(sidebar).getByRole('button', { name: 'By alias' }))
    const aliasViews = [...sidebar.querySelectorAll('.nav-sub-item .nav-label')].map((item) => item.textContent)
    expect(aliasViews.length).toBeGreaterThan(0)
    await fireEvent.click(sidebar.querySelector('.nav-sub-item') as HTMLElement)
    const rows = [...document.querySelectorAll('.message-row')]
    expect(rows.length).toBeGreaterThan(0)
    await fireEvent.click(within(sidebar).getByRole('button', { name: /^Packages/ }))
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Packages')
    const packages = [...document.querySelectorAll('.message-subject')].map((item) => item.textContent)
    expect(packages).toEqual(['Order #4819 is out for delivery', 'Your lamp has shipped'])
    expect(screen.queryByText('Light', { selector: '.view-header *' })).toBeNull()
  })

  it('goes to the inbox from Mail in the account menu, wherever the person was', async () => {
    const openMail = async () => {
      const trigger = screen.getAllByRole('button', { name: /Account menu/ })[0]
      trigger.focus()
      await fireEvent.click(trigger)
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Mail' }))
      await tick()
    }
    const heading = () => screen.getByRole('heading', { level: 1 })
    render(App)
    const rows = () => [...document.querySelectorAll('.message-subject')].map((item) => item.textContent)
    const inbox = rows()
    await openSettings()
    expect(heading().textContent).toBe('Settings')
    let shownOnFocus: string | null = null
    heading().addEventListener('focus', () => (shownOnFocus = heading().textContent), { once: true })
    await openMail()
    expect(shownOnFocus).toBe('Inbox')
    expect(heading().textContent).toBe('Inbox')
    expect(document.activeElement).toBe(heading())
    await fireEvent.input(screen.getByRole('searchbox'), { target: { value: 'lamp' } })
    expect(rows()).not.toEqual(inbox)
    await openSettings()
    await openMail()
    expect(heading().textContent).toBe('Inbox')
    expect(rows()).toEqual(inbox)
    await fireEvent.click(screen.getByRole('button', { name: 'Sent' }))
    await openMail()
    expect(heading().textContent).toBe('Inbox')
  })

  it('applies and remembers the theme chosen in Settings', async () => {
    render(App)
    await openSettings()
    await fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
    expect(JSON.parse(window.localStorage.getItem(PREFERENCES_STORAGE_KEY) ?? '{}').theme).toBe('dark')
    cleanup()
    render(App)
    expect(document.documentElement.getAttribute('data-theme')).toBe('dark')
  })

  it('asks before loading remote images by default', async () => {
    render(App)
    await fireEvent.click(screen.getByText('Birch Books'))
    expect(document.querySelector('.reading-body img')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Show images' }))
    expect(document.querySelector('.reading-body img')?.getAttribute('src')).toBe(
      'https://images.birch-books.test/receipt-logo.png',
    )
  })

  it('hides summary cards and the remote image prompt when they are turned off', async () => {
    window.localStorage.setItem(
      PREFERENCES_STORAGE_KEY,
      JSON.stringify({ theme: 'light', remoteImages: 'never', smartCards: false }),
    )
    render(App)
    expect(screen.queryByText('Tracking')).toBeNull()
    await fireEvent.click(screen.getByText('Birch Books'))
    expect(screen.queryByRole('button', { name: 'Show images' })).toBeNull()
    expect(document.querySelector('.reading-body img')).toBeNull()
  })

  it('saves the display name and signature and refuses a name with a control character', async () => {
    render(App)
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Addresses' }))
    const nameField = screen.getByLabelText('Name shown to people you write to') as HTMLInputElement
    await fireEvent.input(nameField, { target: { value: 'Mira\tBcc' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('alert').textContent).toContain('one line')
    await fireEvent.input(nameField, { target: { value: 'Mira K' } })
    await fireEvent.input(screen.getByLabelText('Signature'), { target: { value: 'Mira K\nStudio Elm' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(screen.getByRole('status').textContent).toContain('saved')
    await fireEvent.click(screen.getAllByRole('button', { name: 'Compose' })[0])
    const body = screen.getByRole('textbox', { name: 'Message' })
    expect(body.innerHTML).toBe('<p><br></p><p>-- <br>Mira K<br>Studio Elm</p>')
  })

  it('shows a new app password once with Copy and clears it on Done', async () => {
    render(App)
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Mail apps' }))
    await fireEvent.input(screen.getByLabelText('App password label'), { target: { value: 'Laptop' } })
    await fireEvent.click(screen.getByRole('button', { name: 'Create password' }))
    expect(screen.getByText('Password for Laptop')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Copy' })).toBeTruthy()
    const secret = document.querySelector('.new-secret .row-code')?.textContent ?? ''
    expect(secret).toMatch(/^preview-[0-9a-f]{16}$/)
    await fireEvent.click(screen.getByRole('button', { name: 'Done' }))
    expect(document.querySelector('.new-secret')).toBeNull()
    expect(document.body.textContent).not.toContain(secret)
  })

  it('shows no sign out in preview and no account links without an account origin', async () => {
    render(App)
    const trigger = screen.getAllByRole('button', { name: /Account menu/ })[0]
    await fireEvent.click(trigger)
    expect(screen.queryByRole('menuitem', { name: 'Sign out' })).toBeNull()
    expect(screen.queryByRole('menuitem', { name: 'Account' })).toBeNull()
  })

  it('opens a message on its own screen and goes back to the list', async () => {
    render(App)
    const layout = document.querySelector('.mail-layout') as HTMLElement
    expect(layout.classList.contains('message-open')).toBe(false)
    await fireEvent.click(screen.getByText('Birch Books'))
    expect(layout.classList.contains('message-open')).toBe(true)
    await fireEvent.click(document.querySelector('.reading-pane .back-button') as HTMLElement)
    expect(layout.classList.contains('message-open')).toBe(false)
  })

  it('closes the phone drawer when a folder is chosen or Escape is pressed', async () => {
    render(App)
    const shell = document.querySelector('.app-shell') as HTMLElement
    const toggle = screen.getByRole('button', { name: 'Folders' })
    await fireEvent.click(toggle)
    expect(shell.classList.contains('nav-open')).toBe(true)
    await fireEvent.keyDown(window, { key: 'Escape' })
    expect(shell.classList.contains('nav-open')).toBe(false)
    await fireEvent.click(toggle)
    await fireEvent.click(screen.getByRole('button', { name: 'Sent' }))
    expect(shell.classList.contains('nav-open')).toBe(false)
  })
})
