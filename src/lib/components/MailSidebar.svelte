<script lang="ts">
  import type { Snippet } from 'svelte'
  import { formatBytes, formatStorage } from '../accountLinks'
  import { folderLabel } from '../mailboxes'
  import { unfold } from '../motion'
  import { slidingSelection } from '../slidingSelection'
  import type { MailAlias, MailFolder, NavView, SmartView } from '../types'
  import MailIcon from './MailIcon.svelte'
  import SesameMailMark from './SesameMailMark.svelte'

  interface Props {
    folders: MailFolder[]
    view: NavView
    folderId: string
    aliasId: string
    aliases: MailAlias[]
    aliasCounts: Record<string, number>
    aliasesOpen: boolean
    viewCounts: { codes: number; packages: number; receipts: number }
    folderCount: (folder: MailFolder) => { value: number; label: string; strong: boolean } | null
    scheduledCount: number
    usedBytes: number
    quotaBytes: number
    demo: boolean
    collapsed: boolean
    children: Snippet
    oncollapse: () => void
    oncompose: () => void
    onfolder: (folderId: string) => void
    onview: (view: SmartView, aliasId?: string) => void
    onaliases: () => void
    onscheduled: () => void
    onnewfolder: () => void
    onstorage: () => void
  }

  const {
    folders,
    view,
    folderId,
    aliasId,
    aliases,
    aliasCounts,
    aliasesOpen,
    viewCounts,
    folderCount,
    scheduledCount,
    usedBytes,
    quotaBytes,
    demo,
    collapsed,
    children,
    oncollapse,
    oncompose,
    onfolder,
    onview,
    onaliases,
    onscheduled,
    onnewfolder,
    onstorage,
  }: Props = $props()

  let element = $state<HTMLElement>()
  const storageRatio = $derived(quotaBytes > 0 ? Math.min(1, usedBytes / quotaBytes) : 0)

  export function focusFirst(): void {
    element?.querySelector<HTMLElement>('.nav-item')?.focus()
  }
</script>

<aside class="sidebar" id="mail-sidebar" bind:this={element}>
  <div class="brand">
    <SesameMailMark size={24} />
    <span class="brand-wordmark">Sesame Mail</span>
    <button
      type="button"
      class="icon-button rail-toggle"
      aria-label={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      aria-pressed={collapsed}
      title={collapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      onclick={oncollapse}
    >
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <rect width="18" height="18" x="3" y="3" rx="2" />
        <path d="M9 3v18" />
      </svg>
    </button>
  </div>

  <button type="button" class="primary-button sidebar-compose" title="Compose" onclick={oncompose}>
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M12 20h9" />
      <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
    </svg>
    <span class="nav-label">Compose</span>
  </button>

  <nav class="sidebar-nav" aria-label="Mail folders" use:slidingSelection>
    <div class="nav-group">
      {#each folders.filter((folder) => folder.role !== 'folder') as folder (folder.id)}
        {@const count = folderCount(folder)}
        <button
          type="button"
          class="nav-item"
          class:active={view === 'folder' && folderId === folder.id}
          aria-current={view === 'folder' && folderId === folder.id ? 'page' : undefined}
          title={folderLabel(folder)}
          onclick={() => onfolder(folder.id)}
        >
          {#if folder.role !== 'folder'}<MailIcon id={folder.role} />{/if}
          <span class="nav-label">{folderLabel(folder)}</span>
          {#if count}
            <span class="nav-count" class:strong={count.strong} aria-label={count.label}>{count.value}</span>
          {/if}
        </button>
      {/each}
      {#if scheduledCount > 0 || view === 'scheduled'}
        <button
          type="button"
          class="nav-item"
          class:active={view === 'scheduled'}
          aria-current={view === 'scheduled' ? 'page' : undefined}
          title="Scheduled"
          onclick={onscheduled}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <circle cx="12" cy="12" r="9" />
            <path d="M12 7v5l3 2" />
          </svg>
          <span class="nav-label">Scheduled</span>
          {#if scheduledCount > 0}<span class="nav-count" aria-label={`${scheduledCount} scheduled`}>{scheduledCount}</span>{/if}
        </button>
      {/if}
    </div>

    {#if folders.some((folder) => folder.role === 'folder') || (folders.length > 0 && !collapsed)}
      <div class="nav-group">
        <div class="nav-heading-row">
          <h2 class="nav-heading">Folders</h2>
          <button type="button" class="nav-add" title="New folder" aria-label="New folder" onclick={onnewfolder}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M12 5v14" />
              <path d="M5 12h14" />
            </svg>
          </button>
        </div>
        {#each folders.filter((folder) => folder.role === 'folder') as folder (folder.id)}
          {@const count = folderCount(folder)}
          <button
            type="button"
            class="nav-item nav-folder"
            class:active={view === 'folder' && folderId === folder.id}
            aria-current={view === 'folder' && folderId === folder.id ? 'page' : undefined}
            title={folder.name}
            style={`--folder-depth: ${folder.depth}`}
            onclick={() => onfolder(folder.id)}
          >
            <span class="nav-initial" aria-hidden="true">{folder.name.slice(0, 1).toUpperCase()}</span>
            <span class="nav-label">{folder.name}</span>
            {#if count}
              <span class="nav-count" aria-label={count.label}>{count.value}</span>
            {/if}
          </button>
        {/each}
      </div>
    {/if}

    <div class="nav-group">
      <h2 class="nav-heading">Views</h2>
      {#each [['people', 'People', 0], ['codes', 'Codes', viewCounts.codes], ['newsletters', 'Newsletters', 0], ['packages', 'Packages', viewCounts.packages], ['receipts', 'Receipts', viewCounts.receipts]] as const as [id, label, count] (id)}
        <button
          type="button"
          class="nav-item"
          class:active={view === id}
          aria-current={view === id ? 'page' : undefined}
          title={label}
          onclick={() => onview(id)}
        >
          <MailIcon {id} />
          <span class="nav-label">{label}</span>
          {#if count > 0}<span class="nav-count">{count}</span>{/if}
        </button>
      {/each}
      {#if aliases.length > 0}
        <button
          type="button"
          class="nav-item"
          class:active={view === 'alias' && !aliasesOpen}
          aria-expanded={aliasesOpen}
          aria-controls="alias-views"
          title="By alias"
          onclick={onaliases}
        >
          <MailIcon id="alias" />
          <span class="nav-label">By alias</span>
          <svg class="nav-chevron" class:open={aliasesOpen} viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6" /></svg>
        </button>
        {#if aliasesOpen}
          <div class="nav-sub" id="alias-views" transition:unfold>
            {#each aliases as alias (alias.id)}
              <button
                type="button"
                class="nav-item nav-sub-item"
                class:active={view === 'alias' && aliasId === alias.id}
                aria-current={view === 'alias' && aliasId === alias.id ? 'page' : undefined}
                title={alias.address}
                onclick={() => onview('alias', alias.id)}
              >
                <span class="nav-label">{alias.note || alias.address.split('@')[0]}</span>
                <span class="nav-count">{aliasCounts[alias.id]}</span>
              </button>
            {/each}
          </div>
        {/if}
      {/if}
    </div>
  </nav>

  <div class="sidebar-bottom">
    {#if quotaBytes > 0}
      <button
        type="button"
        class="storage-meter"
        class:warn={storageRatio >= 0.8 && storageRatio < 0.95}
        class:full={storageRatio >= 0.95}
        title={formatStorage(usedBytes, quotaBytes)}
        onclick={onstorage}
      >
        <span class="storage-meter-text">
          <span class="nav-label">Storage</span>
          <span class="storage-meter-value">{formatBytes(usedBytes)} of {formatBytes(quotaBytes)}</span>
        </span>
        <span class="storage-meter-track" aria-hidden="true">
          <span style={`width: ${Math.max(2, storageRatio * 100)}%`}></span>
        </span>
      </button>
    {/if}
    {#if demo}
      <p class="sidebar-status">This preview uses sample mail.</p>
    {/if}
    <div class="sidebar-account">
      {@render children()}
    </div>
  </div>
</aside>
