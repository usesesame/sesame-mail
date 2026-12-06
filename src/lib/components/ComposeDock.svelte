<script lang="ts">
  import type { DraftManager } from '../drafts.svelte'
  import type { MailAddress } from '../types'
  import Composer from './Composer.svelte'

  const {
    manager,
    fromOptions,
    contacts,
    sendLater,
    sendLaterLimitSeconds,
  }: {
    manager: DraftManager
    fromOptions: string[]
    contacts: MailAddress[]
    sendLater: boolean
    sendLaterLimitSeconds: number
  } = $props()

  const docked = $derived(manager.visible.filter((draft) => draft.host === 'dock'))
  const openDraft = $derived(docked.find((draft) => draft.state === 'open') ?? null)
  const minimised = $derived(docked.filter((draft) => draft.state === 'minimised'))
</script>

{#if docked.length}
  <div class="compose-dock" class:has-expanded={openDraft?.expanded}>
    {#if minimised.length}
      <div class="dock-bars">
        {#each minimised as draft (draft.key)}
          <div class="dock-bar">
            <button type="button" class="dock-bar-open" onclick={() => manager.setLayout(draft.key, { state: 'open' })}>
              {draft.subject.trim() || (draft.replyToId ? 'Reply' : 'New message')}
            </button>
            <button type="button" class="icon-button" aria-label="Close and keep draft" onclick={() => void manager.close(draft.key)}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
            </button>
          </div>
        {/each}
      </div>
    {/if}
    {#if openDraft}
      {#key openDraft.key}
        <Composer draft={openDraft} {manager} {fromOptions} {contacts} {sendLater} {sendLaterLimitSeconds} />
      {/key}
    {/if}
  </div>
{/if}
