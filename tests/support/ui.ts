import { fireEvent, screen } from '@testing-library/svelte'

export async function openSettings(): Promise<void> {
  await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
  await fireEvent.click(screen.getByRole('menuitem', { name: 'Settings' }))
}
