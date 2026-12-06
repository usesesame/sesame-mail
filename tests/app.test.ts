import { cleanup, fireEvent, render, screen } from '@testing-library/svelte'
import { afterEach, describe, expect, it } from 'vitest'
import App from '../src/App.svelte'
import SanitizedNodes from '../src/lib/components/SanitizedNodes.svelte'
import { sanitizeEmailHtml } from '../src/lib/sanitize'

afterEach(() => {
  cleanup()
})

describe('Sesame Mail UI', () => {
  it('renders Sesame Mail branding without OpenPGP local or no-AI badge bloat', () => {
    render(App)
    expect(screen.getByText('Sesame Mail')).toBeTruthy()
    expect(screen.getByText('Local parser')).toBeTruthy()
    expect(screen.queryByText(/no AI/i)).toBeNull()
    expect(screen.queryByText(/OpenPGP local/i)).toBeNull()
  })

  it('toggles alias pause inline and opens quiet encryption details only on lock click', async () => {
    render(App)

    const pauseBtn = screen.getByRole('button', { name: 'Pause' })
    await fireEvent.click(pauseBtn)
    expect(screen.getByRole('button', { name: 'Resume' })).toBeTruthy()

    const studioRow = screen.getByText('Elena Lind')
    await fireEvent.click(studioRow)
    expect(screen.queryByText('Encrypted and signed')).toBeNull()

    const lockBtn = screen.getByRole('button', { name: 'Encryption details' })
    await fireEvent.click(lockBtn)
    expect(screen.getByText('Encrypted and signed')).toBeTruthy()
  })

  it('filters locally and switches to Aliases view', async () => {
    render(App)
    const search = screen.getByLabelText('Search mail')
    await fireEvent.input(search, { target: { value: 'Birch' } })
    expect(screen.getAllByText('Birch Books').length).toBeGreaterThan(0)
    expect(screen.queryByText('North Atelier')).toBeNull()

    await fireEvent.click(screen.getByRole('button', { name: 'Aliases' }))
    expect(screen.getByText('Active and paused aliases')).toBeTruthy()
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

  it('uses a multiline autocomplete-off textarea for armored private keys in Security view', async () => {
    render(App)
    await fireEvent.click(screen.getByRole('button', { name: 'Security' }))
    const keyField = screen.getByLabelText('Armored private key')
    expect(keyField.tagName).toBe('TEXTAREA')
    expect(keyField.getAttribute('autocomplete')).toBe('off')
    const passField = screen.getByLabelText('Unlock passphrase')
    expect(passField.getAttribute('autocomplete')).toBe('off')
  })
})
