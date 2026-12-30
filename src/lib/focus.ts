import { tick } from 'svelte'

export async function focusAfterRender(selector: string): Promise<void> {
  await tick()
  document.querySelector<HTMLElement>(selector)?.focus()
}
