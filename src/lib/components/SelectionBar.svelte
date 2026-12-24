<script lang="ts">
  import type { Snippet } from 'svelte'
  import { appear, vanish } from '../motion'
  import ActionMenu, { type ActionIcon, type MenuAction } from './ActionMenu.svelte'

  const {
    count,
    total,
    actions,
    more,
    icon,
    onall,
    onclear,
  }: {
    count: number
    total: number
    actions: Array<MenuAction & { title: string }>
    more: MenuAction[]
    icon: Snippet<[ActionIcon]>
    onall: () => void
    onclear: (event: MouseEvent) => void
  } = $props()

  const everything = $derived(count >= total)
</script>

<div class="bulk-bar" role="toolbar" aria-label="Selected conversations" in:appear={{ y: 12, duration: 240 }} out:vanish={{ y: 12, duration: 140 }}>
  <label class="bulk-all" title={everything ? 'Clear selection' : 'Select all'}>
    <input
      type="checkbox"
      class="row-check"
      aria-label="Select all"
      checked={everything}
      indeterminate={!everything}
      onclick={(event) => (everything ? onclear(event) : onall())}
    />
    <span class="bulk-count" role="status">{count}<span class="bulk-word">&nbsp;selected</span></span>
  </label>
  <div class="bulk-actions">
    {#each actions as action, index (index)}
      <button type="button" class="icon-button" title={action.title} aria-label={action.label} onclick={action.run}>
        {@render icon(action.icon)}
      </button>
    {/each}
    <ActionMenu label="More for selected" items={more} {icon} up />
    <button type="button" class="icon-button" title="Clear selection" aria-label="Clear selection" onclick={onclear}>
      {@render icon('close')}
    </button>
  </div>
</div>
