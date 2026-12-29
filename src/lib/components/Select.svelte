<script lang="ts" generics="Value extends string">
  import { tick, type Snippet } from 'svelte'
  import { handleMenuItemKeydown, handleMenuTriggerKeydown, menuItemsIn } from '../menuKeys'
  import type { ActionIcon } from './ActionMenu.svelte'

  const {
    label,
    options,
    value,
    onpick,
    icon,
    kind = 'field',
  }: {
    label: string
    options: ReadonlyArray<{ value: Value; label: string; icon?: ActionIcon; count?: string }>
    value: Value
    onpick: (value: Value) => void
    icon?: Snippet<[ActionIcon]>
    kind?: 'field' | 'filter'
  } = $props()

  const id = $props.id()
  let container = $state<HTMLDivElement>()
  let trigger = $state<HTMLButtonElement>()
  let open = $state(false)
  let above = $state(false)
  const selected = $derived(options.findIndex((option) => option.value === value))

  function close(returnFocus: boolean): void {
    open = false
    if (returnFocus) trigger?.focus({ preventScroll: true })
  }

  async function show(index: number): Promise<void> {
    const { top, bottom } = trigger!.getBoundingClientRect()
    const below = window.innerHeight - bottom
    above = below < Math.min(320, window.innerHeight * 0.4) + 8 && top > below
    open = true
    await tick()
    menuItemsIn(container).at(index)?.focus()
  }

  function outside(event: Event): void {
    if (open && !container?.contains(event.target as Node)) close(false)
  }

  function dropSecondClick(event: MouseEvent): void {
    if (event.detail < 2) return
    event.preventDefault()
    event.stopImmediatePropagation()
  }

  function pick(next: Value): void {
    window.addEventListener('click', dropSecondClick, { capture: true, once: true })
    close(true)
    if (next !== value) onpick(next)
  }
</script>

<svelte:window onpointerdown={outside} onfocusin={outside} />

<div class="select" class:filter={kind === 'filter'} bind:this={container}>
  <button
    type="button"
    class="select-trigger"
    bind:this={trigger}
    {value}
    aria-label={label}
    aria-describedby={id}
    aria-haspopup="menu"
    aria-expanded={open}
    onclick={() => (open ? close(true) : void show(Math.max(0, selected)))}
    onkeydown={(event) => handleMenuTriggerKeydown(event, (index) => void show(index))}
  >
    <span {id}>{options[selected]?.label ?? value}</span>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
  </button>
  {#if open}
    <div class="select-menu" class:above role="menu" aria-label={label}>
      {#each options as option (option.value)}
        <button
          type="button"
          role="menuitemradio"
          aria-checked={option.value === value}
          tabindex="-1"
          onclick={() => pick(option.value)}
          onkeydown={(event) => handleMenuItemKeydown(event, container, close)}
        >
          {#if icon && option.icon}{@render icon(option.icon)}{/if}
          <span>{option.label}</span>
          {#if option.count}<small class="menu-count">{option.count}</small>{/if}
          {#if option.value === value}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10" /></svg>
          {/if}
        </button>
      {/each}
    </div>
  {/if}
</div>
