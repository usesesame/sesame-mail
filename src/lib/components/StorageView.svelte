<script lang="ts">
  import { onMount } from 'svelte'
  import { formatBytes } from '../accountLinks'
  import { slidingSelection } from '../slidingSelection'
  import type { JmapClient, StorageMessage } from '../jmap'
  import type { NoticeCenter } from '../notices.svelte'
  import type { SessionGuard } from '../sessionGuard'
  import type { MailboxRole, StorageSnapshot } from '../types'

  const {
    client,
    trashMailboxId,
    preview,
    usedBytes,
    quotaBytes,
    notices,
    guard,
    onMove,
    onEmptied,
  }: {
    client: JmapClient | null
    trashMailboxId: string
    preview: StorageSnapshot | null
    usedBytes: number
    quotaBytes: number
    notices: NoticeCenter
    guard: SessionGuard
    onMove: (message: StorageMessage, target: MailboxRole) => Promise<boolean>
    onEmptied: (ids: string[] | null) => void
  } = $props()

  const LARGE_BYTES = 5 * 1024 * 1024
  const FOLDERS: ReadonlyArray<{ id: MailboxRole; label: string }> = [
    { id: 'inbox', label: 'Inbox' },
    { id: 'archive', label: 'Archive' },
    { id: 'sent', label: 'Sent' },
    { id: 'trash', label: 'Trash' },
    { id: 'drafts', label: 'Drafts' },
  ]

  let loading = $state(true)
  let loadError = $state('')
  let sizes = $state<Record<MailboxRole, number>>({ inbox: 0, sent: 0, drafts: 0, archive: 0, trash: 0 })
  let partial = $state(false)
  let largest = $state<StorageMessage[]>([])
  let filter = $state<'all' | 'large'>('all')
  let confirmEmpty = $state(false)
  let emptying = $state(false)

  const folderTotal = $derived(FOLDERS.reduce((sum, folder) => sum + sizes[folder.id], 0))
  const total = $derived(quotaBytes > 0 ? quotaBytes : Math.max(folderTotal, 1))
  const used = $derived(usedBytes > 0 ? usedBytes : folderTotal)
  const usedRatio = $derived(Math.min(1, used / total))
  const shownMessages = $derived(filter === 'large' ? largest.filter((message) => message.size >= LARGE_BYTES) : largest)

  onMount(() => {
    void load()
  })

  async function load(): Promise<void> {
    loading = true
    loadError = ''
    if (!client) {
      if (preview) {
        sizes = { ...preview.sizes }
        partial = preview.partial
        largest = [...preview.largest]
      }
      loading = false
      return
    }
    const gen = guard.snapshot()
    try {
      const [summary, list] = await Promise.all([client.mailboxSizes(), client.largestMessages({ limit: 20 })])
      if (!guard.isCurrent(gen)) return
      sizes = summary.sizes
      partial = summary.partial
      largest = list
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      loadError = err instanceof Error ? err.message : 'Storage details could not be loaded.'
    } finally {
      if (guard.isCurrent(gen)) loading = false
    }
  }

  async function moveToTrash(message: StorageMessage): Promise<void> {
    const gen = guard.snapshot()
    const moved = await onMove(message, 'trash')
    if (!moved) {
      if (guard.isCurrent(gen)) void load()
      return
    }
    sizes = { ...sizes, [message.mailbox]: Math.max(0, sizes[message.mailbox] - message.size), trash: sizes.trash + message.size }
    largest = largest.map((item) => (item.id === message.id ? { ...item, mailbox: 'trash' } : item))
  }

  async function emptyTrash(): Promise<void> {
    if (emptying) return
    emptying = true
    const gen = guard.snapshot()
    try {
      if (client) {
        const { deleted: count, kept } = await client.emptyMailbox(trashMailboxId, () => guard.isCurrent(gen))
        if (!guard.isCurrent(gen)) return
        if (count === 0 && kept === 0) notices.show('Trash is empty.')
        else if (count === 0) notices.showError('No messages could be deleted from Trash.')
        else notices.show(count === 1 ? 'Deleted 1 message from Trash.' : `Deleted ${count} messages from Trash.`)
        onEmptied(null)
        confirmEmpty = false
        void load()
        return
      }
      notices.show('Trash is empty.')
      onEmptied(largest.filter((item) => item.mailbox === 'trash').map((item) => item.id))
      sizes = { ...sizes, trash: 0 }
      largest = largest.filter((item) => item.mailbox !== 'trash')
      confirmEmpty = false
    } catch (err) {
      if (!guard.isCurrent(gen)) return
      notices.showError(err instanceof Error ? err.message : 'Trash could not be emptied.')
      if (client) void load()
    } finally {
      if (guard.isCurrent(gen)) emptying = false
    }
  }

  function share(bytes: number): string {
    return `${Math.max(0, Math.min(100, (bytes / total) * 100))}%`
  }

  function folderLabel(role: MailboxRole): string {
    return FOLDERS.find((folder) => folder.id === role)?.label ?? 'Archive'
  }

  function dateText(iso: string): string {
    const date = new Date(iso)
    return Number.isNaN(date.getTime()) ? '' : date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' })
  }
</script>

<div class="storage-view">
  <div class="surface-list">
    <div class="storage-summary">
      <div class="storage-total">
        <strong>{formatBytes(used)}</strong>
        <span>of {formatBytes(total)} used</span>
      </div>
      <div
        class="storage-bar"
        role="img"
        aria-label={`${formatBytes(used)} of ${formatBytes(total)} used`}
        class:warn={usedRatio >= 0.8 && usedRatio < 0.95}
        class:full={usedRatio >= 0.95}
      >
        {#each FOLDERS as folder (folder.id)}
          {#if sizes[folder.id] > 0}
            <span class={`storage-seg seg-${folder.id}`} style={`width: ${share(sizes[folder.id])}`}></span>
          {/if}
        {/each}
      </div>
      {#if loading}
        <p class="row-note">Adding up folders</p>
      {:else if loadError}
        <p class="row-note">{loadError}</p>
      {:else}
        <ul class="storage-legend">
          {#each FOLDERS as folder (folder.id)}
            <li>
              <span class={`legend-dot seg-${folder.id}`} aria-hidden="true"></span>
              <span>{folder.label}</span>
              <span class="legend-size">{formatBytes(sizes[folder.id])}</span>
            </li>
          {/each}
        </ul>
        {#if partial}<p class="row-note">Very large folders are counted in part.</p>{/if}
      {/if}
    </div>
  </div>

  <div class="section-head">
    <h3 class="section-label">Largest messages</h3>
    <div class="segmented compact" use:slidingSelection={'.selected'} role="radiogroup" aria-label="Message size">
      {#each [['all', 'All'], ['large', 'Over 5 MB']] as [id, label] (id)}
        <label class:selected={filter === id}>
          <input type="radio" name="storage-filter" value={id} checked={filter === id} onchange={() => (filter = id as 'all' | 'large')} />
          <span>{label}</span>
        </label>
      {/each}
    </div>
  </div>
  <div class="surface-list">
    {#each shownMessages as message (message.id)}
      <div class="list-row storage-row">
        <div class="storage-row-text">
          <div class="row-title">{message.subject}</div>
          <p class="row-note">{message.from} · {dateText(message.receivedAt)} · {folderLabel(message.mailbox)}</p>
        </div>
        <span class="row-value">{formatBytes(message.size)}</span>
        {#if message.mailbox !== 'trash'}
          <button type="button" class="secondary-button" aria-label={`Move ${message.subject} to Trash`} onclick={() => void moveToTrash(message)}>Move to Trash</button>
        {:else}
          <span class="row-note">In Trash</span>
        {/if}
      </div>
    {:else}
      <p class="list-empty">{loading ? 'Loading' : filter === 'large' ? 'No messages over 5 MB.' : 'No messages yet.'}</p>
    {/each}
  </div>

  <h3 class="section-label">Trash</h3>
  <div class="surface-list">
    {#if !confirmEmpty}
      <div class="list-row">
        <div>
          <div class="row-title">Empty Trash</div>
          <p class="row-note">Frees {formatBytes(sizes.trash)}. Deleted mail counts until Trash is empty.</p>
        </div>
        <button type="button" class="secondary-button" disabled={sizes.trash === 0 && !loading} onclick={() => (confirmEmpty = true)}>Empty Trash</button>
      </div>
    {:else}
      <div class="list-row" role="group" aria-label="Empty Trash">
        <p class="row-note">Messages in Trash are deleted for good.</p>
        <div class="row-actions">
          <button type="button" class="secondary-button" onclick={() => (confirmEmpty = false)}>Cancel</button>
          <button type="button" class="danger-button" disabled={emptying} onclick={() => void emptyTrash()}>
            {emptying ? 'Emptying...' : 'Delete for good'}
          </button>
        </div>
      </div>
    {/if}
  </div>
</div>
