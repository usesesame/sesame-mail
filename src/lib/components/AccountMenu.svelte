<script lang="ts">
  import { tick } from 'svelte'
  import type { AccountLinks } from '../accountLinks'
  import { handleMenuItemKeydown, handleMenuTriggerKeydown, menuItemsIn } from '../menuKeys'
  import { appear, vanish } from '../motion'
  import type { ThemePreference } from '../preferences'
  import { slidingSelection } from '../slidingSelection'

  interface Props {
    name: string
    address: string
    storage?: string
    links: AccountLinks | null
    theme: ThemePreference
    placement?: 'up' | 'down'
    compact?: boolean
    onThemeChange: (theme: ThemePreference) => void
    onOpenSettings: () => void
    onSignOut?: () => void
    onLockKey?: () => void
    onUnlockKey?: () => void
  }

  const {
    name,
    address,
    storage = '',
    links,
    theme,
    placement = 'up',
    compact = false,
    onThemeChange,
    onOpenSettings,
    onSignOut,
    onLockKey,
    onUnlockKey,
  }: Props = $props()

  const themes: Array<{ id: ThemePreference; label: string; icon: string }> = [
    { id: 'system', label: 'System', icon: 'M4 5h16v11H4zM8 20h8M12 16v4' },
    {
      id: 'light',
      label: 'Light',
      icon: 'M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41',
    },
    { id: 'dark', label: 'Dark', icon: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' },
  ]

  const ICONS = {
    account: 'M12 4a4 4 0 1 0 0 8 4 4 0 0 0 0-8ZM4.5 20a7.5 7.5 0 0 1 15 0',
    settings: 'M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4',
    theme: 'M12 3.5a8.5 8.5 0 1 0 0 17zM12 3.5a8.5 8.5 0 0 1 0 17',
    help: 'M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17ZM9.6 9.6a2.4 2.4 0 1 1 3.4 2.2c-.7.4-1 .8-1 1.7M12 16.5v.01',
    lock: 'M5 11h14v9H5zM8 11V8a4 4 0 0 1 8 0v3',
    unlock: 'M5 11h14v9H5zM8 11V8a4 4 0 0 1 7.6-1.7',
    leave: 'M10 4H5v16h5M15 8l4 4-4 4M19 12H9.5',
  }

  const menuId = `account-menu-${Math.random().toString(36).slice(2, 10)}`
  let open = $state(false)
  let container = $state<HTMLDivElement | null>(null)
  let trigger = $state<HTMLButtonElement | null>(null)

  const label = $derived(name.trim() || address)
  const shortLabel = $derived(name.trim() || address.split('@')[0] || address)
  const initial = $derived((label.trim()[0] ?? '?').toUpperCase())

  function close(returnFocus: boolean): void {
    if (!open) return
    open = false
    if (returnFocus) trigger?.focus()
  }

  async function openWithFocus(index: number): Promise<void> {
    open = true
    await tick()
    menuItemsIn(container).at(index)?.focus()
  }

  function toggle(): void {
    if (open) close(false)
    else open = true
  }

  function handleOutside(event: PointerEvent): void {
    if (open && container && !container.contains(event.target as Node)) close(false)
  }

  function triggerKeydown(event: KeyboardEvent): void {
    if (open && (event.key === 'Escape' || event.key === 'Enter' || event.key === ' ')) {
      event.preventDefault()
      close(true)
      return
    }
    if (open && event.key === 'Tab') {
      close(false)
      return
    }
    handleMenuTriggerKeydown(event, (index) => void openWithFocus(index))
  }

  function itemKeydown(event: KeyboardEvent): void {
    handleMenuItemKeydown(event, container, close)
  }

  function chooseSettings(): void {
    close(false)
    onOpenSettings()
  }

  function chooseLockKey(): void {
    close(false)
    onLockKey?.()
  }

  function chooseUnlockKey(): void {
    close(false)
    onUnlockKey?.()
  }

  function chooseSignOut(): void {
    close(false)
    onSignOut?.()
  }
</script>

<svelte:window onpointerdown={handleOutside} />

{#snippet glyph(path: string)}
  <svg class="account-glyph" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d={path} /></svg>
{/snippet}

<div class="account-menu" class:compact class:down={placement === 'down'} bind:this={container}>
  <button
    bind:this={trigger}
    type="button"
    class="account-trigger"
    aria-haspopup="menu"
    aria-expanded={open}
    aria-controls={menuId}
    aria-label={`Account menu for ${label}`}
    onclick={toggle}
    onkeydown={triggerKeydown}
  >
    <span class="account-initial" aria-hidden="true">{initial}</span>
    {#if !compact}
      <span class="account-label" title={address}>{shortLabel}</span>
      <svg class="account-chevron" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="m7 15 5-5 5 5" />
      </svg>
    {/if}
  </button>

  {#if open}
    <div class="account-popover" in:appear={{ y: placement === 'up' ? 6 : -6 }} out:vanish={{ y: placement === 'up' ? 4 : -4 }}>
      <div class="account-heading">
        {#if compact && name.trim()}<strong>{name}</strong>{/if}
        <span class="account-address">{address}</span>
        {#if compact && storage}<span class="account-storage">{storage}</span>{/if}
      </div>
      <div class="account-separator"></div>
      <div id={menuId} class="account-items" role="menu" aria-label="Account">
        {#if links}
          <a
            role="menuitem"
            tabindex="-1"
            href={links.overview}
            target="_blank"
            rel="noopener noreferrer"
            onclick={() => close(true)}
            onkeydown={itemKeydown}
          >
            {@render glyph(ICONS.account)}Account
          </a>
        {/if}
        <button type="button" role="menuitem" tabindex="-1" onclick={chooseSettings} onkeydown={itemKeydown}>
          {@render glyph(ICONS.settings)}Settings
        </button>
        <div class="account-theme" role="group" aria-label="Theme">
          {@render glyph(ICONS.theme)}
          <span class="account-theme-label" aria-hidden="true">Theme</span>
          <div class="account-theme-options" use:slidingSelection={'.selected'}>
            {#each themes as option (option.id)}
              <button
                type="button"
                role="menuitemradio"
                tabindex="-1"
                aria-checked={theme === option.id}
                aria-label={option.label}
                title={option.label}
                class:selected={theme === option.id}
                onclick={() => onThemeChange(option.id)}
                onkeydown={itemKeydown}
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                  <path d={option.icon} />
                </svg>
              </button>
            {/each}
          </div>
        </div>
        {#if links}
          <a
            role="menuitem"
            tabindex="-1"
            href={links.help}
            target="_blank"
            rel="noopener noreferrer"
            onclick={() => close(true)}
            onkeydown={itemKeydown}
          >
            {@render glyph(ICONS.help)}Help
          </a>
        {/if}
        {#if onLockKey}
          <button type="button" role="menuitem" tabindex="-1" onclick={chooseLockKey} onkeydown={itemKeydown}>
            {@render glyph(ICONS.lock)}Lock mail
          </button>
        {:else if onUnlockKey}
          <button type="button" role="menuitem" tabindex="-1" onclick={chooseUnlockKey} onkeydown={itemKeydown}>
            {@render glyph(ICONS.unlock)}Unlock mail
          </button>
        {/if}
        {#if onSignOut}
          <div class="account-separator" role="separator"></div>
          <button type="button" role="menuitem" tabindex="-1" onclick={chooseSignOut} onkeydown={itemKeydown}>
            {@render glyph(ICONS.leave)}Sign out
          </button>
        {/if}
      </div>
    </div>
  {/if}
</div>

<style>
  .account-menu {
    position: relative;
  }

  .account-trigger {
    display: flex;
    width: 100%;
    min-height: 2.75rem;
    align-items: center;
    gap: var(--space-2);
    border: 0;
    border-radius: var(--radius-key);
    padding: 0 var(--space-2);
    color: var(--frame-ink);
    background: transparent;
    font-size: var(--type-2);
    text-align: left;
    transition: background-color var(--t-fast);
  }

  .account-trigger:hover,
  .account-trigger[aria-expanded='true'] {
    background: var(--frame-hover);
  }

  .compact .account-trigger {
    width: auto;
    min-height: 0;
    border-radius: var(--radius-pill);
    padding: .25rem;
  }

  .account-initial {
    display: grid;
    width: 28px;
    height: 28px;
    flex: none;
    place-items: center;
    border-radius: 50%;
    color: var(--gold-ink);
    background: var(--gold);
    font-weight: var(--weight-bold);
  }

  .account-label {
    min-width: 0;
    flex: 1;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .account-chevron {
    width: 15px;
    height: 15px;
    flex: none;
    color: var(--frame-ink-2);
    transition: transform .3s var(--glide);
  }

  .account-trigger[aria-expanded='true'] .account-chevron {
    transform: rotate(180deg);
  }

  .account-popover {
    position: absolute;
    z-index: 60;
    bottom: calc(100% + var(--space-1));
    left: 0;
    display: grid;
    width: 100%;
    max-height: calc(100dvh - 5rem);
    overflow-y: auto;
    border-radius: var(--radius-lg);
    padding: var(--space-1);
    color: var(--frame-ink);
    background: var(--frame-key);
    box-shadow: var(--shadow-pop);
  }

  .compact:not(.down) .account-popover {
    width: 15rem;
  }

  .down .account-popover {
    top: calc(100% + .375rem);
    right: 0;
    bottom: auto;
    left: auto;
    width: min(18rem, calc(100vw - 2 * var(--space-4)));
  }

  .account-heading {
    display: grid;
    min-width: 0;
    gap: .125rem;
    padding: var(--space-2);
    font-size: var(--type-2);
  }

  .account-heading strong {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .account-address,
  .account-storage {
    color: var(--frame-ink-2);
    overflow-wrap: anywhere;
  }

  .account-separator {
    height: 1px;
    margin: var(--space-1) var(--space-2);
    background: var(--frame-hover);
  }

  .account-items {
    display: grid;
  }

  .account-items > button,
  .account-items > a,
  .account-theme {
    display: flex;
    min-height: 2.25rem;
    align-items: center;
    gap: var(--space-2);
    border: 0;
    border-radius: var(--radius-key);
    padding: 0 var(--space-2);
    color: inherit;
    background: transparent;
    font-size: var(--type-2);
    text-align: left;
    text-decoration: none;
  }

  .account-items > button,
  .account-items > a {
    transition: background-color var(--t-fast);
  }

  .account-items > button:hover,
  .account-items > a:hover,
  .account-items > button:focus-visible,
  .account-items > a:focus-visible {
    outline: .125rem solid transparent;
    outline-offset: -.125rem;
    background: var(--frame-hover);
  }

  .account-items > button:focus-visible,
  .account-items > a:focus-visible {
    box-shadow: inset 0 0 0 2px var(--gold);
  }

  .account-glyph {
    width: 16px;
    height: 16px;
    flex: none;
    color: var(--frame-ink-2);
  }

  .account-theme {
    padding-right: 0;
  }

  .account-theme-label {
    flex: 1;
  }

  .account-theme-options {
    position: relative;
    display: flex;
    border-radius: var(--radius-md);
    padding: 2px;
    background: var(--frame);
  }

  .account-theme-options :global(.segment-marker) {
    border-radius: var(--radius-sm);
    background: var(--frame-key);
    box-shadow: none;
  }

  .account-theme-options button {
    position: relative;
    z-index: 1;
    display: grid;
    width: 1.875rem;
    height: 1.75rem;
    place-items: center;
    border: 0;
    border-radius: var(--radius-sm);
    padding: 0;
    color: var(--frame-ink-2);
    background: transparent;
    transition: color var(--t-fast);
  }

  .account-theme-options svg {
    width: 16px;
    height: 16px;
  }

  .account-theme-options button:hover {
    color: var(--frame-ink);
  }

  .account-theme-options button:focus-visible {
    outline: 2px solid var(--gold);
    outline-offset: -2px;
  }

  .account-theme-options button.selected {
    color: var(--gold);
  }

  @media (max-width: 860px) {
    .account-items > button,
    .account-items > a,
    .account-theme {
      min-height: 2.75rem;
      font-size: var(--type-3);
    }

    .account-theme-options button {
      width: 2.75rem;
      height: 2.5rem;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .account-chevron {
      transition: none;
    }
  }
</style>
