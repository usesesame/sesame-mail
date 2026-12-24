<script lang="ts">
  import type { Snippet } from 'svelte'

  const {
    title,
    onclose,
    children,
  }: {
    title: string
    onclose: () => void
    children: Snippet
  } = $props()

  let element = $state<HTMLDialogElement | null>(null)

  $effect(() => {
    const dialog = element
    if (!dialog) return
    const opener = document.activeElement
    if (typeof dialog.showModal === 'function' && !dialog.open) dialog.showModal()
    else dialog.setAttribute('open', '')
    const first = dialog.querySelector<HTMLElement>('input, select, button:not(.dialog-close)')
    first?.focus()
    return () => {
      queueMicrotask(() => {
        const lost = !document.activeElement || document.activeElement === document.body
        if (lost && opener instanceof HTMLElement && opener.isConnected) opener.focus()
      })
    }
  })

  function cancel(event: Event): void {
    event.preventDefault()
    onclose()
  }
</script>

<dialog class="modal mail-dialog" bind:this={element} aria-label={title} oncancel={cancel}>
  <div class="modal-head">
    <h2>{title}</h2>
    <button type="button" class="icon-button dialog-close" aria-label="Close" onclick={onclose}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M18 6 6 18" />
        <path d="m6 6 12 12" />
      </svg>
    </button>
  </div>
  {@render children()}
</dialog>
