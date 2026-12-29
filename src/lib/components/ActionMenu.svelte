<script lang="ts" module>
  export type ActionIcon = 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'starred' | 'move' | 'spam' | 'inbox' | 'snooze' | 'close' | 'replyAll' | 'forward' | 'more' | 'refresh' | 'block' | 'export' | 'attach' | 'select'

  export interface MenuAction {
    label: string
    icon: ActionIcon
    run: () => void
  }
</script>

<script lang="ts">
  import { tick, type Snippet } from 'svelte'
  import { handleMenuItemKeydown, handleMenuTriggerKeydown, menuItemsIn } from '../menuKeys'
  import { appear, vanish } from '../motion'

  const {
    label,
    items,
    icon,
    up = false,
    closeOn = '',
  }: {
    label: string
    items: MenuAction[]
    icon: Snippet<[ActionIcon]>
    up?: boolean
    closeOn?: string
  } = $props()

  let open = $state(false)
  let container = $state<HTMLDivElement>()
  let trigger = $state<HTMLButtonElement>()

  $effect(() => {
    void closeOn
    open = false
  })

  function close(returnFocus: boolean): void {
    if (returnFocus) trigger?.focus()
    open = false
  }

  async function openAt(index: number): Promise<void> {
    open = true
    await tick()
    menuItemsIn(container).at(index)?.focus()
  }

  function handleOutside(event: Event): void {
    if (open && !container?.contains(event.target as Node)) close(false)
  }

  function handleEscape(event: KeyboardEvent): void {
    if (!open || event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    close(true)
  }

  function triggerKeydown(event: KeyboardEvent): void {
    if (open && event.key === 'Tab') {
      close(false)
      return
    }
    if (open && (event.key === 'Enter' || event.key === ' ')) return
    handleMenuTriggerKeydown(event, (index) => void openAt(index))
  }

  function choose(action: MenuAction): void {
    close(true)
    action.run()
  }
</script>

<svelte:window onpointerdown={handleOutside} />
<svelte:document onkeydown={handleEscape} />

<div class="more-menu" class:up bind:this={container}>
  <button
    type="button"
    class="icon-button"
    title="More"
    aria-label={label}
    aria-haspopup="menu"
    aria-expanded={open}
    bind:this={trigger}
    onclick={() => (open = !open)}
    onkeydown={triggerKeydown}
  >
    {@render icon('more')}
  </button>
  {#if open}
    <div class="menu-list" role="menu" aria-label={label} in:appear={{ y: up ? 4 : -4 }} out:vanish={{ y: up ? 4 : -4 }}>
      {#each items as action (action.label)}
        <button
          type="button"
          role="menuitem"
          tabindex="-1"
          onclick={() => choose(action)}
          onkeydown={(event) => handleMenuItemKeydown(event, container, close)}
        >
          {@render icon(action.icon)}
          <span>{action.label}</span>
        </button>
      {/each}
    </div>
  {/if}
</div>
