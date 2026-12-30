<script lang="ts">
  import type { Snippet } from 'svelte'
  import { slip } from '../motion'
  import ActionMenu, { type ActionIcon, type MenuAction } from './ActionMenu.svelte'

  const {
    count,
    actions,
    more,
    icon,
  }: {
    count: number
    actions: Array<MenuAction & { title: string }>
    more: MenuAction[]
    icon: Snippet<[ActionIcon]>
  } = $props()
</script>

<div class="bulk-bar" role="toolbar" aria-label="Selected conversations" in:slip out:slip={{ duration: 180 }}>
  <span class="bulk-count" role="status">{count}<span class="bulk-word">&nbsp;selected</span></span>
  <div class="bulk-actions">
    {#each actions as action, index (index)}
      <button type="button" class="icon-button" title={action.title} aria-label={action.label} onclick={action.run}>
        {@render icon(action.icon)}
      </button>
    {/each}
    <ActionMenu label="More for selected" items={more} {icon} up />
  </div>
</div>
