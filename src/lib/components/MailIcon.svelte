<script lang="ts" module>
  import type { FolderRole, SmartView } from '../types'

  export type ActionIcon = 'archive' | 'trash' | 'read' | 'unread' | 'star' | 'starred' | 'move' | 'spam' | 'inbox' | 'snooze' | 'close' | 'replyAll' | 'forward' | 'more' | 'refresh' | 'block' | 'export' | 'attach' | 'select'
</script>

<script lang="ts">
  const { id }: { id: ActionIcon | Exclude<FolderRole, 'folder'> | SmartView } = $props()
</script>

<svg viewBox="0 0 24 24" fill={id === 'starred' ? 'currentColor' : 'none'} stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  {#if id === 'inbox'}
    <polyline points="22 12 16 12 14 15 10 15 8 12 2 12" />
    <path d="M5.45 5.11 2 12v6a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-6l-3.45-6.89A2 2 0 0 0 16.76 4H7.24a2 2 0 0 0-1.79 1.11z" />
  {:else if id === 'sent'}
    <line x1="22" y1="2" x2="11" y2="13" />
    <polygon points="22 2 15 22 11 13 2 9 22 2" />
  {:else if id === 'drafts'}
    <path d="M12 20h9" />
    <path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z" />
  {:else if id === 'archive'}
    <rect width="20" height="5" x="2" y="3" rx="1" />
    <path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8" />
    <path d="M10 12h4" />
  {:else if id === 'junk' || id === 'spam'}
    <path d="M12 3 3 7v5c0 5 4 8 9 9 5-1 9-4 9-9V7Z" />
    <path d="M12 8v5" />
    <path d="M12 16h.01" />
  {:else if id === 'snoozed' || id === 'snooze'}
    <circle cx="12" cy="13" r="8" />
    <path d="M12 9v4l2 2" />
    <path d="M5 3 2 6" />
    <path d="m22 6-3-3" />
  {:else if id === 'trash'}
    <path d="M3 6h18" />
    <path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6" />
    <path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" />
  {:else if id === 'read'}
    <path d="M21.2 8.4c.5.38.8.97.8 1.6v10a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V10a2 2 0 0 1 .8-1.6l8-6a2 2 0 0 1 2.4 0Z" />
    <path d="m22 10-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 10" />
  {:else if id === 'unread'}
    <rect width="20" height="16" x="2" y="4" rx="2" />
    <path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
  {:else if id === 'star' || id === 'starred'}
    <path d="m12 2 3.1 6.3 6.9 1-5 4.9 1.2 6.8-6.2-3.2-6.2 3.2L7 14.2 2 9.3l6.9-1Z" />
  {:else if id === 'move'}
    <path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z" />
    <path d="M12 10v6" />
    <path d="m15 13-3 3-3-3" />
  {:else if id === 'block'}
    <circle cx="12" cy="12" r="9" />
    <path d="m5.6 5.6 12.8 12.8" />
  {:else if id === 'attach'}
    <path d="m21 11.5-8.6 8.6a5.5 5.5 0 0 1-7.8-7.8l8.6-8.6a3.7 3.7 0 0 1 5.2 5.2l-8.6 8.6a1.8 1.8 0 0 1-2.6-2.6l8-7.9" />
  {:else if id === 'select'}
    <circle cx="12" cy="12" r="8.2" />
    <path d="m8.6 12.2 2.4 2.4 4.5-5" />
  {:else if id === 'export'}
    <path d="M12 3v12" />
    <path d="m7 10 5 5 5-5" />
    <path d="M5 21h14" />
  {:else if id === 'refresh'}
    <path d="M21 12a9 9 0 1 1-2.64-6.36L21 8.25" />
    <path d="M21 3v5.25h-5.25" />
  {:else if id === 'close'}
    <path d="M18 6 6 18" />
    <path d="m6 6 12 12" />
  {:else if id === 'replyAll'}
    <polyline points="7 17 2 12 7 7" />
    <polyline points="12 17 7 12 12 7" />
    <path d="M22 18v-2a4 4 0 0 0-4-4H7" />
  {:else if id === 'forward'}
    <polyline points="15 17 20 12 15 7" />
    <path d="M4 18v-2a4 4 0 0 1 4-4h12" />
  {:else if id === 'more'}
    <circle cx="12" cy="5" r="1" />
    <circle cx="12" cy="12" r="1" />
    <circle cx="12" cy="19" r="1" />
  {:else if id === 'people'}
    <circle cx="12" cy="8" r="4" />
    <path d="M4 21a8 8 0 0 1 16 0" />
  {:else if id === 'codes'}
    <circle cx="8" cy="15" r="4" />
    <path d="m10.8 12.2 8.7-8.7" />
    <path d="m17 6 3 3" />
    <path d="m14.5 8.5 2 2" />
  {:else if id === 'newsletters'}
    <path d="M4 5h13v14a2 2 0 0 0 2 2H6a2 2 0 0 1-2-2Z" />
    <path d="M17 9h3v10a2 2 0 0 1-2 2" />
    <path d="M8 9h5" />
    <path d="M8 13h5" />
    <path d="M8 17h3" />
  {:else if id === 'packages'}
    <path d="M21 8 12 3 3 8v8l9 5 9-5Z" />
    <path d="m3 8 9 5 9-5" />
    <path d="M12 13v8" />
  {:else if id === 'receipts'}
    <path d="M5 3v18l2.5-1.5L10 21l2-1.5 2 1.5 2.5-1.5L19 21V3l-2.5 1.5L14 3l-2 1.5L10 3 7.5 4.5Z" />
    <path d="M9 9h6" />
    <path d="M9 13h6" />
  {:else}
    <circle cx="12" cy="12" r="4" />
    <path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" />
  {/if}
</svg>
