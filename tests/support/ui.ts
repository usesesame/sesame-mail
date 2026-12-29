import { fireEvent, screen, within } from '@testing-library/svelte'
import { expect } from 'vitest'

export async function openSettings(): Promise<void> {
  await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
  await fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
}

export async function pick(trigger: HTMLElement, option: string): Promise<void> {
  await fireEvent.click(trigger)
  await fireEvent.click(within(trigger.parentElement!).getByRole('menuitemradio', { name: option }))
  expect(trigger.textContent?.trim()).toBe(option)
}

export async function pasteKey(armored: string, passphrase: string): Promise<void> {
  const paste = screen.queryByRole('button', { name: 'Paste the key instead' })
  if (paste) await fireEvent.click(paste)
  await fireEvent.input(screen.getByLabelText('Armored private key'), { target: { value: armored } })
  await enterPassphrase(passphrase)
}

export async function enterPassphrase(passphrase: string): Promise<void> {
  await fireEvent.input(screen.getByLabelText('Unlock passphrase'), { target: { value: passphrase } })
  await fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
}

export async function newPassphrase(passphrase: string, button: string, repeated = passphrase): Promise<void> {
  await fireEvent.input(screen.getByLabelText('New key passphrase'), { target: { value: passphrase } })
  await fireEvent.input(screen.getByLabelText('Repeat passphrase'), { target: { value: repeated } })
  await fireEvent.click(screen.getByRole('button', { name: button }))
}

export function messageRoot(): ShadowRoot | null {
  return document.querySelector('.message-body')?.shadowRoot ?? null
}

export function readingText(): string {
  return messageRoot()?.textContent ?? document.querySelector('.reading-body')?.textContent ?? ''
}
