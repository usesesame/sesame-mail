<script lang="ts">
  import type { AppPasswords } from '../appPasswords.svelte'

  const { passwords }: { passwords: AppPasswords } = $props()

  function create(event: SubmitEvent): void {
    event.preventDefault()
    void passwords.create()
  }
</script>

<h2 class="settings-title">Mail apps</h2>
<p class="settings-intro">Use an app password to read and send mail from another app over IMAP and SMTP.</p>
<div class="surface-list">
  {#if passwords.secret}
    <div class="list-row new-secret">
      <div>
        <div class="row-title">Password for {passwords.secretLabel}</div>
        <p class="row-code row-wrap">{passwords.secret}</p>
        <p class="row-note">Copy it now. It is not shown again.</p>
      </div>
      <div class="row-actions">
        <button type="button" class="secondary-button" onclick={() => void passwords.copySecret()}>Copy</button>
        <button type="button" class="secondary-button" onclick={() => passwords.hideSecret()}>Done</button>
      </div>
    </div>
  {/if}
  {#each passwords.list as pw (pw.id)}
    <div class="list-row">
      <div>
        <div class="row-title">{pw.label}</div>
        <p class="row-note">Created {pw.createdAt.slice(0, 10)}</p>
      </div>
      <button type="button" class="secondary-button" onclick={() => void passwords.revoke(pw.id)}>
        Revoke
      </button>
    </div>
  {:else}
    <p class="list-empty">No app passwords.</p>
  {/each}
  <form class="inline-form" onsubmit={create}>
    <input type="text" bind:value={passwords.newLabel} placeholder="App or device name" aria-label="App password label" required />
    <button type="submit" class="primary-button">Create password</button>
  </form>
</div>
