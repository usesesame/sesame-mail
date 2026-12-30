<script lang="ts">
  import { MAX_DISPLAY_NAME_LENGTH, MAX_SIGNATURE_LENGTH } from '../jmap'
  import type { MailAliases } from '../mailAliases.svelte'
  import type { SenderDetails } from '../senderDetails.svelte'
  import type { MailCustomDomain } from '../types'
  import Select from './Select.svelte'

  interface Props {
    address: string
    sender: SenderDetails
    aliases: MailAliases
    domains: readonly MailCustomDomain[]
  }

  const { address, sender, aliases, domains }: Props = $props()

  function submit(event: SubmitEvent, run: () => Promise<void>): void {
    event.preventDefault()
    void run()
  }
</script>

<h2 class="settings-title">Addresses</h2>
<div class="surface-list">
  <div class="list-row">
    <div>
      <div class="row-title">Your address</div>
      <p class="row-code">{address}</p>
    </div>
  </div>
  <form class="stacked-form" onsubmit={(event) => submit(event, () => sender.save())}>
    {#if sender.identities.length > 1}
      <div class="field">
        <span aria-hidden="true">Address</span>
        <Select label="Address" options={sender.identities.map(({ id, email }) => ({ value: id, label: email }))} value={sender.selectedId} onpick={(id) => sender.choose(id)} />
      </div>
    {/if}
    <label class="field">
      <span>Name shown to people you write to</span>
      <input type="text" bind:value={sender.nameDraft} maxlength={MAX_DISPLAY_NAME_LENGTH} autocomplete="name" />
    </label>
    <label class="field">
      <span>Signature</span>
      <textarea rows={3} bind:value={sender.signatureDraft} maxlength={MAX_SIGNATURE_LENGTH}></textarea>
    </label>
    {#if sender.error}
      <p class="form-error" role="alert">{sender.error}</p>
    {/if}
    <div class="form-actions">
      <button type="submit" class="primary-button" disabled={sender.busy}>
        {sender.busy ? 'Saving...' : 'Save'}
      </button>
    </div>
  </form>
</div>

<h3 class="section-label">Aliases</h3>
<div class="surface-list">
  {#each aliases.list as alias (alias.id)}
    <div class="list-row" data-alias-row={alias.id} tabindex="-1">
      <div>
        <div class="row-code">{alias.address}</div>
        {#if alias.note}<p class="row-note">{alias.note}</p>{/if}
      </div>
      {#if !alias.active}
        <span class="row-value">Off</span>
      {:else if aliases.pendingOff !== alias.id}
        <button
          type="button"
          class="secondary-button"
          aria-label={`Turn off ${alias.address}`}
          data-alias-turn-off={alias.id}
          onclick={() => aliases.startTurnOff(alias.id)}
        >
          Turn off
        </button>
      {/if}
    </div>
    {#if alias.active && aliases.pendingOff === alias.id}
      <div
        class="list-row"
        role="group"
        aria-label={`Turn off ${alias.address}`}
        aria-describedby={`alias-warning-${alias.id}`}
        data-alias-confirm={alias.id}
      >
        <p class="row-note" id={`alias-warning-${alias.id}`}>Mail sent to this alias will stop arriving. You cannot turn it back on.</p>
        <div class="row-actions">
          <button type="button" class="secondary-button" onclick={() => aliases.cancelTurnOff(alias.id)}>Cancel</button>
          <button type="button" class="danger-button" onclick={() => void aliases.turnOff(alias.id)}>
            Turn off
          </button>
        </div>
      </div>
    {/if}
  {:else}
    <p class="list-empty">No aliases yet.</p>
  {/each}
  <form class="inline-form" onsubmit={(event) => submit(event, () => aliases.create())}>
    <input type="text" bind:value={aliases.newPrefix} placeholder="Alias prefix" aria-label="Alias prefix" required />
    <input type="text" bind:value={aliases.newNote} placeholder="Site or note" aria-label="Site or note" />
    <button type="submit" class="secondary-button">New alias</button>
  </form>
</div>

{#if domains.length > 0}
  <h3 class="section-label">Custom domains</h3>
  <div class="surface-list">
    {#each domains as domain (domain.id)}
      <div class="list-row">
        <div>
          <div class="row-code row-wrap">{domain.domain}</div>
          <p class="row-note">
            {domain.status === 'verified' ? 'Ownership verified' : domain.status === 'suspended' ? 'Suspended' : 'Ownership unverified'}
          </p>
        </div>
      </div>
    {/each}
  </div>
{/if}
