<script lang="ts">
  import type { Snippet } from 'svelte'
  import ActionMenu, { type ActionIcon, type MenuAction } from './ActionMenu.svelte'

  interface Props {
    messageId: string
    starred: boolean
    inTrash: boolean
    backLabel: string
    more: MenuAction[]
    icon: Snippet<[ActionIcon]>
    onback: () => void
    onreply: () => void
    onreplyall: () => void
    onforward: () => void
    onarchive: () => void
    onremove: () => void
    onstar: () => void
  }

  const { messageId, starred, inTrash, backLabel, more, icon, onback, onreply, onreplyall, onforward, onarchive, onremove, onstar }: Props = $props()
</script>

<div class="reading-head">
  <div class="toolbar">
    <button type="button" class="back-button" aria-label={backLabel} onclick={onback}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <path d="M20 12H4m7 7-7-7 7-7" />
      </svg>
    </button>
    <button type="button" class="icon-button reply-action" title="Reply" aria-label="Reply" onclick={onreply}>
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
        <polyline points="9 17 4 12 9 7" />
        <path d="M20 18v-2a4 4 0 0 0-4-4H4" />
      </svg>
      <span>Reply</span>
    </button>
    <button type="button" class="icon-button" title="Reply all" aria-label="Reply all" onclick={onreplyall}>
      {@render icon('replyAll')}
    </button>
    <button type="button" class="icon-button" title="Forward" aria-label="Forward" onclick={onforward}>
      {@render icon('forward')}
    </button>
    <button type="button" class="icon-button archive-action" title="Archive" aria-label="Archive" onclick={onarchive}>
      {@render icon('archive')}
    </button>
    <button
      type="button"
      class="icon-button"
      title={inTrash ? 'Delete forever' : 'Move to trash'}
      aria-label={inTrash ? 'Delete forever' : 'Move to trash'}
      onclick={onremove}
    >
      {@render icon('trash')}
    </button>
    <button
      type="button"
      class="icon-button star-button"
      class:on={starred}
      title={starred ? 'Remove star' : 'Star'}
      aria-label={starred ? 'Remove star' : 'Star'}
      aria-pressed={starred}
      onclick={onstar}
    >
      {@render icon(starred ? 'starred' : 'star')}
    </button>
    <ActionMenu label="More actions" items={more} {icon} closeOn={messageId} />
  </div>
</div>
