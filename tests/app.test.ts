import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import App from '../src/App.svelte'
import SanitizedNodes from '../src/lib/components/SanitizedNodes.svelte'
import { sanitizeEmailHtml } from '../src/lib/sanitize'
import { openSettings } from './support/ui'

afterEach(() => {
  cleanup()
})

describe('Sesame Mail UI', () => {
  it('renders Sesame Mail branding without OpenPGP local or no-AI badge bloat', () => {
    render(App)
    expect(screen.getAllByText('Sesame Mail').length).toBeGreaterThan(0)
    expect(screen.getByText('Tracking')).toBeTruthy()
    expect(screen.queryByText(/no AI/i)).toBeNull()
    expect(screen.queryByText(/OpenPGP local/i)).toBeNull()
  })

  it('opens the unlock form from Unlock key in the account menu', async () => {
    render(App)
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Unlock mail' }))
    expect(screen.getByRole('heading', { name: 'Encryption' })).toBeTruthy()
    await waitFor(() => expect(document.activeElement?.getAttribute('aria-label')).toBeNull())
    await waitFor(() => expect(document.activeElement?.textContent).toBe('Choose file'))
  })

  it('turns off an alias only after confirming and opens quiet encryption details only on lock click', async () => {
    render(App)

    await fireEvent.click(screen.getByRole('button', { name: 'Turn off alias' }))
    const confirm = screen.getByRole('group', { name: /^Turn off / })
    await fireEvent.click(within(confirm).getByRole('button', { name: 'Cancel' }))
    expect(screen.queryByRole('group', { name: /^Turn off / })).toBeNull()
    const turnOff = screen.getAllByRole('button', { name: /^Turn off .+@/ })[0]
    const address = (turnOff.getAttribute('aria-label') ?? '').replace('Turn off ', '')
    await fireEvent.click(turnOff)
    await fireEvent.click(within(screen.getByRole('group', { name: `Turn off ${address}` })).getByRole('button', { name: 'Turn off' }))
    expect(screen.queryByRole('button', { name: `Turn off ${address}` })).toBeNull()
    expect(screen.getByRole('status').textContent).toContain(`${address} is turned off.`)
    await fireEvent.click(screen.getByRole('button', { name: /^Inbox/ }))

    const studioRow = screen.getByText('Elena Lind')
    await fireEvent.click(studioRow)
    expect(screen.queryByText(/Body encrypted and signed by/)).toBeNull()

    const lockBtn = screen.getByRole('button', { name: 'Encryption details' })
    await fireEvent.click(lockBtn)
    expect(screen.getByText(/Body encrypted and signed by/)).toBeTruthy()
  })

  it('filters locally and opens aliases in Settings', async () => {
    render(App)
    const search = screen.getByLabelText('Search mail')
    await fireEvent.input(search, { target: { value: 'Birch' } })
    expect(screen.getAllByText('Birch Books').length).toBeGreaterThan(0)
    expect(screen.queryByText('North Atelier')).toBeNull()

    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Addresses' }))
    expect(screen.getByRole('heading', { name: 'Aliases' })).toBeTruthy()
    expect(screen.queryByRole('heading', { name: 'Custom domains' })).toBeNull()
    expect(screen.queryByLabelText('Custom domain')).toBeNull()
    expect(screen.queryByRole('button', { name: 'Add domain' })).toBeNull()
  })

  it('returns from a message to search and clears a miss in the current view', async () => {
    render(App)
    await fireEvent.click(screen.getByRole('button', { name: /^Packages/ }))
    const list = within(document.querySelector('.message-list') as HTMLElement)
    await fireEvent.click(list.getByText('Your lamp has shipped'))
    const layout = screen.getByRole('region', { name: 'Messages' })
    expect(layout.classList.contains('message-open')).toBe(true)
    await fireEvent.keyDown(document.body, { key: '/' })
    const search = screen.getByRole('searchbox', { name: 'Search mail' })
    expect(document.activeElement).toBe(search)
    expect(layout.classList.contains('message-open')).toBe(false)
    expect(search.getAttribute('aria-keyshortcuts')).toBe('/')
    await fireEvent.input(search, { target: { value: 'absentmessage' } })
    expect(list.getByText('No messages match your search.')).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Clear search' }))
    expect(document.activeElement).toBe(search)
    expect(screen.getByRole('heading', { level: 1 }).textContent).toBe('Packages')
    expect(list.getByText('Your lamp has shipped')).toBeTruthy()
    expect(list.queryByText('Birch Books')).toBeNull()
  })

  it('identifies the current conversation and unread messages through keyboard navigation', async () => {
    render(App)
    const list = within(document.querySelector('.message-list') as HTMLElement)
    const current = () => list.getByRole('button', { current: true })
    expect(current().dataset.messageId).toBe('msg-shipment-1')
    expect(within(current()).getByRole('img', { name: 'Unread' })).toBeTruthy()
    await fireEvent.keyDown(document.body, { key: 'j' })
    expect(current().dataset.messageId).toBe('msg-studio-2')
    await fireEvent.keyDown(document.body, { key: 'k' })
    expect(current().dataset.messageId).toBe('msg-shipment-1')
    await fireEvent.click(current())
    expect(within(current()).queryByRole('img', { name: 'Unread' })).toBeNull()
    expect(list.getAllByRole('checkbox').every((box) => !(box as HTMLInputElement).checked)).toBe(true)
  })

  it('keeps remote images out of the DOM until showImages is explicitly enabled', () => {
    const body = sanitizeEmailHtml(
      '<p>Hello</p><img src="https://tracker.invalid/pixel.gif" alt="pixel">',
    )
    const first = render(SanitizedNodes, { props: { nodes: body.nodes, showImages: false } })
    expect(first.container.querySelector('img')).toBeNull()
    cleanup()

    const second = render(SanitizedNodes, { props: { nodes: body.nodes, showImages: true } })
    const img = second.container.querySelector('img')
    expect(img?.getAttribute('src')).toBe('https://tracker.invalid/pixel.gif')
    expect(img?.getAttribute('referrerpolicy')).toBe('no-referrer')
  })

  it('uses a multiline autocomplete-off textarea for armored private keys in Encryption settings', async () => {
    render(App)
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Encryption' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Paste the key instead' }))
    const keyField = screen.getByLabelText('Armored private key')
    expect(keyField.tagName).toBe('TEXTAREA')
    expect(keyField.getAttribute('autocomplete')).toBe('off')
    const passField = screen.getByLabelText('Unlock passphrase')
    expect(passField.getAttribute('autocomplete')).toBe('off')
  })
})
