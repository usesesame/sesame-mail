<script lang="ts">
  import type { MailDialogs } from '../mailDialogs.svelte'
  import { folderLabel } from '../mailboxes'
  import { MAX_FOLDER_NAME, snoozeChoices, snoozeLabel } from '../organise'
  import type { MailFolder } from '../types'
  import { plural } from '../wording'
  import Dialog from './Dialog.svelte'

  interface Props {
    dialogs: MailDialogs
    folders: MailFolder[]
  }

  const { dialogs, folders }: Props = $props()

  const shown = $derived(dialogs.shown)
  const close = (): void => dialogs.close()

  function hostOf(url: string): string {
    try {
      return new URL(url).hostname
    } catch {
      return ''
    }
  }
</script>

{#if shown?.kind === 'folder'}
  <Dialog title={shown.mode === 'create' ? 'New folder' : 'Rename folder'} onclose={close}>
    <form class="compose-form" onsubmit={(event) => { event.preventDefault(); void dialogs.saveFolder() }}>
      <label class="field">
        Name
        <input type="text" maxlength={MAX_FOLDER_NAME} bind:value={shown.name} oninput={() => (shown.error = '')} autocomplete="off" />
      </label>
      {#if shown.error}<p class="form-error" role="alert">{shown.error}</p>{/if}
      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={close}>Cancel</button>
        <button type="submit" class="primary-button" disabled={shown.busy}>{shown.mode === 'create' ? 'Create' : 'Rename'}</button>
      </div>
    </form>
  </Dialog>
{:else if shown?.kind === 'deleteFolder'}
  <Dialog title="Delete folder" onclose={close}>
    <p class="dialog-text">
      {#if shown.messages > 0}
        Delete {shown.name}? Its {plural(shown.messages, 'message moves', 'messages move')} to Trash.
      {:else}
        Delete {shown.name}?
      {/if}
    </p>
    {#if shown.error}<p class="form-error" role="alert">{shown.error}</p>{/if}
    <div class="modal-actions">
      <button type="button" class="secondary-button" onclick={close}>Cancel</button>
      <button type="button" class="danger-button" disabled={shown.busy} onclick={() => void dialogs.deleteFolder()}>Delete folder</button>
    </div>
  </Dialog>
{:else if shown?.kind === 'forever'}
  <Dialog title="Delete forever" onclose={close}>
    <p class="dialog-text">Delete {plural(shown.ids.length, 'message', 'messages')} forever? This cannot be undone.</p>
    <div class="modal-actions">
      <button type="button" class="secondary-button" onclick={close}>Cancel</button>
      <button type="button" class="danger-button" disabled={shown.busy} onclick={() => void dialogs.deleteForever()}>Delete forever</button>
    </div>
  </Dialog>
{:else if shown?.kind === 'block'}
  <Dialog title="Block sender" onclose={close}>
    <div class="block-choices" role="radiogroup" aria-label="Who to block">
      <label class="check-label">
        <input type="radio" name="block-choice" checked={shown.choice === 'address'} onchange={() => (shown.choice = 'address')} />
        <span>{shown.email}</span>
      </label>
      {#if shown.domain}
        <label class="check-label">
          <input type="radio" name="block-choice" checked={shown.choice === 'domain'} onchange={() => (shown.choice = 'domain')} />
          <span>Everyone at {shown.domain}</span>
        </label>
      {/if}
    </div>
    <p class="dialog-text">Their mail will go to Junk.{shown.foreign ? ` Filters from ${shown.foreign} will be turned off.` : ''}</p>
    {#if shown.error}
      <p class="form-error" role="alert">{shown.error}</p>
    {/if}
    <div class="modal-actions">
      <button type="button" class="secondary-button" onclick={close}>Cancel</button>
      <button type="button" class="danger-button" disabled={shown.busy || !shown.checked} onclick={() => void dialogs.block()}>Block</button>
    </div>
  </Dialog>
{:else if shown?.kind === 'unsubscribe'}
  <Dialog title="Unsubscribe" onclose={close}>
    <p class="dialog-text">
      {#if shown.options.oneClick}
        Sesame asks {hostOf(shown.options.oneClick)} to stop sending you {shown.name}.
      {:else if shown.options.page}
        This opens {hostOf(shown.options.page)} in a new tab, where you can unsubscribe from {shown.name}.
      {:else if shown.options.mailto}
        This starts an email to {shown.options.mailto.to} asking to unsubscribe.
      {/if}
    </p>
    {#if shown.error}
      <p class="form-error" role="alert">{shown.error}</p>
    {/if}
    <div class="modal-actions">
      <button type="button" class="secondary-button" onclick={close}>Cancel</button>
      <button type="button" class="primary-button" disabled={shown.busy} onclick={() => void dialogs.unsubscribe()}>Unsubscribe</button>
    </div>
  </Dialog>
{:else if shown?.kind === 'link'}
  <Dialog title="Check this link" onclose={close}>
    <p class="dialog-text">The link says {shown.shown} but opens {shown.real}.</p>
    <div class="modal-actions">
      <button type="button" class="secondary-button" onclick={close}>Cancel</button>
      <button type="button" class="primary-button" onclick={() => dialogs.openCheckedLink()}>Open {shown.real}</button>
    </div>
  </Dialog>
{:else if shown?.kind === 'snooze'}
  <Dialog title="Snooze until" onclose={close}>
    <div class="choice-list">
      {#each snoozeChoices(new Date()) as choice (choice.label)}
        <button type="button" class="choice-row" disabled={shown.busy} onclick={() => void dialogs.snoozeUntil(choice.at)}>
          <span>{choice.label}</span>
          <span class="choice-detail">{snoozeLabel(choice.at)}</span>
        </button>
      {/each}
    </div>
    <form class="compose-form snooze-custom" onsubmit={(event) => { event.preventDefault(); void dialogs.snoozeUntil(new Date(shown.at)) }}>
      <label class="field">
        Pick a time
        <input type="datetime-local" bind:value={shown.at} />
      </label>
      {#if shown.error}<p class="form-error" role="alert">{shown.error}</p>{/if}
      <div class="modal-actions">
        <button type="submit" class="primary-button" disabled={shown.busy || !shown.at}>Snooze</button>
      </div>
    </form>
  </Dialog>
{:else if shown?.kind === 'move'}
  <Dialog title="Move to" onclose={close}>
    <div class="choice-list">
      {#each folders as folder (folder.id)}
        <button type="button" class="choice-row" onclick={() => dialogs.moveTo(folder.id)}>
          <span>{folderLabel(folder)}</span>
        </button>
      {/each}
    </div>
  </Dialog>
{:else if shown?.kind === 'help'}
  <Dialog title="Keyboard shortcuts" onclose={close}>
    <dl class="shortcut-list">
      {#each [['j / k', 'Next or previous conversation'], ['o', 'Open'], ['x', 'Select'], ['e', 'Archive'], ['#', 'Move to trash'], ['s', 'Star'], ['u', 'Read or unread'], ['!', 'Report spam'], ['r', 'Reply'], ['a', 'Reply all'], ['f', 'Forward'], ['c', 'Compose'], ['/', 'Search']] as [keys, action] (keys)}
        <div><dt><kbd>{keys}</kbd></dt><dd>{action}</dd></div>
      {/each}
    </dl>
  </Dialog>
{/if}
