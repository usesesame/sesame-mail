import { cleanup, fireEvent, render, screen } from '@testing-library/svelte'
import { tick } from 'svelte'
import { afterEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import Select from '../src/lib/components/Select.svelte'

const options = [
  { value: 'from', label: 'From' },
  { value: 'to', label: 'To' },
  { value: 'subject', label: 'Subject' },
]

function open(value = 'to') {
  const onpick = vi.fn()
  render(Select, { props: { label: 'Match on', options, value, onpick } })
  return { onpick, trigger: screen.getByRole('button', { name: 'Match on' }) }
}

const press = (key: string) => fireEvent.keyDown(document.activeElement!, { key })

afterEach(cleanup)

describe('dropdown', () => {
  it('starts on the chosen option and picks with the keyboard', async () => {
    const { onpick, trigger } = open()
    await fireEvent.click(trigger)
    await tick()
    expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'To', checked: true }))
    await press('s')
    expect(document.activeElement?.textContent?.trim()).toBe('Subject')
    await fireEvent.click(document.activeElement!)
    expect(onpick).toHaveBeenCalledExactlyOnceWith('subject')
    expect(screen.queryByRole('menu')).toBeNull()
    expect(document.activeElement).toBe(trigger)
  })

  it('shows the chosen option while closed and starts on it from the keyboard', async () => {
    for (const key of ['Enter', ' ', 'ArrowDown', 'ArrowUp']) {
      const { trigger } = open()
      expect(trigger.textContent?.trim()).toBe('To')
      await fireEvent.keyDown(trigger, { key })
      await tick()
      expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: 'To' }))
      cleanup()
    }
  })

  it('leaves the choice alone on Escape, Tab, an outside press or the same option', async () => {
    const { onpick, trigger } = open()
    for (const leave of [() => press('Escape'), () => press('Tab'), () => fireEvent.pointerDown(document.body), () => fireEvent.click(document.activeElement!)]) {
      await fireEvent.click(trigger)
      await tick()
      expect(screen.getByRole('menu')).toBeTruthy()
      await leave()
      expect(screen.queryByRole('menu')).toBeNull()
    }
    expect(onpick).not.toHaveBeenCalled()
  })

  it('does nothing while Enter is held down after it opened', async () => {
    const { onpick, trigger } = open()
    await fireEvent.keyDown(trigger, { key: 'Enter', repeat: true })
    expect(screen.queryByRole('menu')).toBeNull()
    await fireEvent.keyDown(trigger, { key: 'Enter' })
    await tick()
    expect(await fireEvent.keyDown(document.activeElement!, { key: 'Enter', repeat: true })).toBe(false)
    expect(screen.getByRole('menu')).toBeTruthy()
    expect(onpick).not.toHaveBeenCalled()
  })

  it('does not pass the second half of a double click to what lies under the menu', async () => {
    const { trigger } = open()
    const under = document.body.appendChild(document.createElement('button'))
    const pressed = vi.fn()
    under.addEventListener('click', pressed)
    await fireEvent.click(trigger)
    await fireEvent.click(screen.getByRole('menuitemradio', { name: 'Subject' }), { detail: 1 })
    await fireEvent.click(under, { detail: 2 })
    expect(pressed).not.toHaveBeenCalled()
    await fireEvent.click(under, { detail: 1 })
    expect(pressed).toHaveBeenCalledOnce()
    under.remove()
  })

  it('keeps a letter typed in an open menu from acting on the mail behind it', async () => {
    window.localStorage.clear()
    render(App)
    await fireEvent.keyDown(await screen.findByRole('button', { name: 'More actions' }), { key: 'Enter' })
    await tick()
    expect(document.activeElement?.getAttribute('role')).toBe('menuitem')
    await press('x')
    expect(document.querySelector('.bulk-bar')).toBeNull()
    await press('Escape')
    await fireEvent.keyDown(document.body, { key: 'x' })
    expect(document.querySelector('.bulk-bar')).not.toBeNull()
  })

  it('keeps a letter from acting on the mail while a menu opened with the mouse is up', async () => {
    window.localStorage.clear()
    render(App)
    const more = await screen.findByRole('button', { name: 'More actions' })
    more.focus()
    await fireEvent.click(more)
    await press('x')
    expect(document.querySelector('.bulk-bar')).toBeNull()
  })

  it('closes on Escape without putting the message away', async () => {
    window.localStorage.clear()
    render(App)
    await fireEvent.click(screen.getAllByRole('button', { name: 'Compose' })[0])
    await fireEvent.click(await screen.findByRole('button', { name: 'From' }))
    await tick()
    await press('Escape')
    expect(screen.queryByRole('menu', { name: 'From' })).toBeNull()
    expect(document.querySelector('[data-composer]')).not.toBeNull()
  })
})
