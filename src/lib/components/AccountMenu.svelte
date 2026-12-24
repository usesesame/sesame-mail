<script lang="ts">
  import { tick } from 'svelte'
  import type { AccountLinks } from '../accountLinks'
  import { handleMenuItemKeydown, handleMenuTriggerKeydown, menuItemsIn } from '../menuKeys'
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
    onOpenMail: () => void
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
    onOpenMail,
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

  function chooseMail(): void {
    close(false)
    onOpenMail()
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
    <div class="account-popover">
      <div class="account-heading">
        {#if name.trim()}<strong>{name}</strong>{/if}
        <span class="account-address">{address}</span>
        {#if storage}<span class="account-storage">{storage}</span>{/if}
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
            Account
          </a>
        {/if}
        <button type="button" role="menuitem" tabindex="-1" aria-current="true" onclick={chooseMail} onkeydown={itemKeydown}>
          Mail
        </button>
        <div class="account-separator" role="separator"></div>
        <button type="button" role="menuitem" tabindex="-1" onclick={chooseSettings} onkeydown={itemKeydown}>
          Settings
        </button>
        <div class="account-theme" role="group" aria-label="Theme">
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
            Help
          </a>
        {/if}
        {#if onLockKey}
          <button type="button" role="menuitem" tabindex="-1" onclick={chooseLockKey} onkeydown={itemKeydown}>
            Lock mail
          </button>
        {:else if onUnlockKey}
          <button type="button" role="menuitem" tabindex="-1" onclick={chooseUnlockKey} onkeydown={itemKeydown}>
            Unlock mail
          </button>
        {/if}
        {#if onSignOut}
          <div class="account-separator" role="separator"></div>
          <button type="button" role="menuitem" tabindex="-1" onclick={chooseSignOut} onkeydown={itemKeydown}>
            Sign out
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
    min-height: 44px;
    align-items: center;
    gap: 9px;
    border: 0;
    border-radius: var(--radius-sm);
    padding: 0 var(--space-2);
    color: var(--text);
    background: transparent;
    text-align: left;
    font-size: var(--type-2);
    transition: background-color 0.14s ease, color 0.14s ease;
  }

  .account-trigger:hover,
  .account-trigger[aria-expanded='true'] {
    color: var(--mail-ink);
    background: color-mix(in srgb, var(--text) 6%, transparent);
  }

  .compact .account-trigger {
    width: auto;
    min-height: 0;
    padding: 4px;
    border-radius: var(--radius-pill);
  }

  .account-initial {
    display: grid;
    width: 28px;
    height: 28px;
    flex: none;
    place-items: center;
    border-radius: 50%;
    color: var(--gold-text);
    background: var(--gold-soft-bg);
    font-size: var(--type-2);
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
    color: var(--mail-muted);
  }

  .down .account-chevron {
    transform: rotate(180deg);
  }

  .account-popover {
    position: absolute;
    z-index: 60;
    bottom: calc(100% + 6px);
    left: 0;
    display: grid;
    width: 100%;
    max-height: calc(100dvh - 80px);
    overflow-y: auto;
    gap: 2px;
    padding: 5px;
    border-radius: var(--radius-md);
    color: var(--text);
    background: var(--mail-item);
    box-shadow: var(--shadow-pop);
    transform-origin: bottom;
    animation: account-menu-in 0.14s var(--ease-out) both;
  }

  .compact:not(.down) .account-popover {
    width: 248px;
  }

  .down .account-popover {
    top: calc(100% + 6px);
    right: 0;
    bottom: auto;
    left: auto;
    width: min(288px, calc(100vw - 2 * var(--space-4)));
    transform-origin: top;
  }

  .account-heading {
    display: grid;
    gap: 2px;
    min-width: 0;
    padding: var(--space-2) var(--space-3);
  }

  .account-heading strong {
    overflow: hidden;
    color: var(--mail-ink);
    font-size: var(--type-2);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .account-address,
  .account-storage {
    overflow: hidden;
    color: var(--mail-muted);
    font-size: var(--type-2);
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .account-address {
    overflow-wrap: anywhere;
    white-space: normal;
  }

  .account-separator {
    height: 1px;
    margin: 3px var(--space-2);
    background: var(--mail-line);
  }

  .account-items {
    display: grid;
    gap: 2px;
  }

  .account-items > button,
  .account-items > a {
    display: flex;
    min-height: 34px;
    align-items: center;
    border: 0;
    border-radius: var(--radius-sm);
    padding: var(--space-2) var(--space-3);
    color: var(--text);
    background: transparent;
    font-size: var(--type-2);
    text-align: left;
    text-decoration: none;
  }

  .account-items > button:hover,
  .account-items > a:hover,
  .account-items > button:focus-visible,
  .account-items > a:focus-visible {
    color: var(--mail-ink);
    background: var(--control-hover);
    outline: none;
  }

  .account-items > button:focus-visible,
  .account-items > a:focus-visible {
    box-shadow: inset 0 0 0 2px var(--focus-ring);
  }

  .account-items > button[aria-current] {
    color: var(--mail-ink);
    background: var(--mail-selected);
    font-weight: var(--weight-bold);
  }

  .account-theme {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-1) var(--space-1) var(--space-1) var(--space-3);
  }

  .account-theme-label {
    color: var(--text);
    font-size: var(--type-2);
  }

  .account-theme-options {
    position: relative;
    display: inline-flex;
    gap: 2px;
    padding: 2px;
    border-radius: var(--radius-md);
    background: var(--mail-control);
  }

  .account-theme-options button {
    position: relative;
    z-index: 1;
    display: grid;
    width: 32px;
    height: 28px;
    place-items: center;
    border: 0;
    border-radius: var(--radius-sm);
    padding: 0;
    color: var(--mail-muted);
    background: transparent;
    transition: color 0.16s ease;
  }

  .account-theme-options svg {
    width: 16px;
    height: 16px;
  }

  .account-theme-options button:hover {
    color: var(--mail-ink);
  }

  .account-theme-options button:focus-visible {
    color: var(--mail-ink);
    outline: none;
    box-shadow: 0 0 0 2px var(--focus-ring);
  }

  .account-theme-options button.selected {
    color: var(--accent-link);
  }

  @keyframes account-menu-in {
    from {
      opacity: 0;
      transform: translateY(4px);
    }
    to {
      opacity: 1;
      transform: none;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .account-popover {
      animation: none;
    }
  }
</style>
