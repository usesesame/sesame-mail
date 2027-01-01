<script lang="ts">
  import { slip } from '../motion'
  import ActionMenu, { type MenuAction } from './ActionMenu.svelte'
  import MailIcon from './MailIcon.svelte'

  const {
    count,
    actions,
    more,
  }: {
    count: number
    actions: Array<MenuAction & { title: string }>
    more: MenuAction[]
  } = $props()
</script>

<div class="bulk-bar" role="toolbar" aria-label="Selected conversations" in:slip out:slip={{ duration: 180 }}>
  <span class="bulk-count" role="status">{count}<span class="bulk-word">&nbsp;selected</span></span>
  <div class="bulk-actions">
    {#each actions as action, index (index)}
      <button type="button" class="icon-button" title={action.title} aria-label={action.label} onclick={action.run}>
        <MailIcon id={action.icon} />
      </button>
    {/each}
    <ActionMenu label="More for selected" items={more} up />
  </div>
</div>
