<script lang="ts">
  import type { MailKey } from '../mailKey.svelte'
  import type { OlderMailRunner } from '../olderMailRun.svelte'
  import KeyUnlock from './KeyUnlock.svelte'
  import NewKeyForm from './NewKeyForm.svelte'
  import SwitchRow from './SwitchRow.svelte'

  interface Props {
    mailKey: MailKey
    olderMail: OlderMailRunner
    lockOnClose: boolean
    preview: boolean
    onlock: () => void
    onsource: (file: boolean) => void
    onconfirm: () => void
    ontogglelock: () => void
  }

  const { mailKey, olderMail, lockOnClose, preview, onlock, onsource, onconfirm, ontogglelock }: Props = $props()

  let unlockForm = $state<{ focus: () => void } | null>(null)

  const pinNote = $derived(
    mailKey.pinState === 'rollback'
      ? mailKey.confirmPinReset
        ? 'Keys saved after the server copy will be lost, and the next key for those people will be trusted without asking.'
        : 'The saved keys on the server are older than the last copy this browser saw, so end-to-end encryption is off.'
      : mailKey.pinState === 'unreadable' && mailKey.pinCarry
        ? "Saved keys from your previous key haven't moved to this key yet, so end-to-end encryption is off."
        : mailKey.pinState === 'unreadable'
          ? mailKey.confirmPinReset
            ? 'Your saved keys will be lost, and the next key for each person will be trusted without asking.'
            : "Saved keys can't be read with this key, so end-to-end encryption is off."
          : 'Saved keys could not be loaded, so end-to-end encryption is off.',
  )

  export function focus(): void {
    unlockForm?.focus()
  }
</script>

<h2 class="settings-title">Encryption</h2>
<p class="settings-intro">
  {#if mailKey.unlocked || mailKey.finding || mailKey.fingerprint}
    The text of mail you receive and send here is stored encrypted. Addresses, dates and some subjects aren't. Your passphrase opens it, and Sesame can't reset it.
  {:else}
    Mail you send isn't stored encrypted until you create a key.
  {/if}
</p>
<div class="surface-list">
  {#if mailKey.unlocked}
    <div class="list-row">
      <div>
        <div class="row-title">Unlocked</div>
        <p class="row-note">{lockOnClose ? 'Your mail stays open until you close Mail.' : 'Your mail stays open in this browser until you sign out.'}</p>
      </div>
      <div class="row-actions">
        <button type="button" class="secondary-button" onclick={onlock}>Lock mail</button>
      </div>
    </div>
    {#if mailKey.pinState === 'error' || mailKey.pinState === 'rollback' || mailKey.pinState === 'unreadable'}
      <div class="list-row">
        <div>
          <div class="row-title">Saved keys</div>
          <p class="row-note">{pinNote}</p>
        </div>
        <div class="row-actions">
          {#if mailKey.pinState === 'error' || mailKey.pinCarry}
            <button type="button" class="secondary-button" onclick={() => void mailKey.retryPins()}>Try again</button>
          {:else if !mailKey.confirmPinReset}
            <button type="button" class="secondary-button" onclick={() => (mailKey.confirmPinReset = true)}>
              {mailKey.pinState === 'rollback' ? 'Use the server copy' : 'Start a new list'}
            </button>
          {:else}
            <button type="button" class="secondary-button" onclick={() => (mailKey.confirmPinReset = false)}>Cancel</button>
            <button
              type="button"
              class="primary-button"
              onclick={() => {
                if (mailKey.pinState === 'rollback') void mailKey.useServerPins()
                else void mailKey.startPinsOver()
              }}>{mailKey.pinState === 'rollback' ? 'Use it' : 'Start over'}</button
            >
          {/if}
        </div>
      </div>
    {/if}
  {:else if mailKey.finding}
    <div class="list-row"><p class="row-note" role="status">Unlocking your mail...</p></div>
  {:else if mailKey.fingerprint}
    <div class="list-row">
      <div>
        <div class="row-title">Locked</div>
        <p class="row-note">Unlock your mail to read what's in it and send encrypted mail. Drafts you write while it's locked aren't encrypted.</p>
      </div>
    </div>
    <KeyUnlock bind:this={unlockForm} stored={mailKey.passphraseIsEnough} hasLockedCopy={mailKey.hasLockedCopy} onunlock={(armored, passphrase) => mailKey.unlock(armored, passphrase)} {onsource} onconfirm={mailKey.backupHeldBack ? onconfirm : undefined} confirmFirst={mailKey.confirmFirst} />
  {:else}
    <div class="list-row">
      <div>
        <div class="row-title">Create your key</div>
        <p class="row-note">You need a key to receive mail. Choose a passphrase and save it somewhere safe.</p>
      </div>
    </div>
    <NewKeyForm label="Create key" busyLabel="Creating key..." account={mailKey.account} oncreate={(passphrase) => mailKey.create(passphrase)} />
  {/if}
  {#if mailKey.fingerprint && mailKey.backup !== 'none'}
    <div class="list-row">
      <div>
        <div class="row-title">Open on other devices</div>
        <p class="row-note">
          {#if mailKey.backup === 'loading'}
            Checking...
          {:else if mailKey.backup === 'failed'}
            Couldn't check this right now.
          {:else if mailKey.backup === 'saved'}
            {mailKey.confirmBackupOff ? "You'll need your key file on a new device and after you sign out." : 'On. Your passphrase opens your mail on a new device.'}
          {:else if mailKey.unlocked}
            Saves a locked copy of your key in your account that Sesame can't open. Without it, you need your key file after you sign out.
          {:else}
            Off. Unlock your mail to turn this on.
          {/if}
        </p>
      </div>
      <div class="row-actions">
        {#if mailKey.backup === 'failed'}
          <button type="button" class="secondary-button" onclick={() => void mailKey.loadBackup()}>Try again</button>
        {:else if mailKey.backup === 'saved' && mailKey.confirmBackupOff}
          <button type="button" class="secondary-button" onclick={() => (mailKey.confirmBackupOff = false)}>Cancel</button>
          <button type="button" class="primary-button" disabled={mailKey.changingBackup} onclick={() => void mailKey.turnBackupOff()}>Turn off</button>
        {:else if mailKey.backup === 'saved'}
          <button type="button" class="secondary-button" onclick={() => (mailKey.confirmBackupOff = true)}>Turn off</button>
        {:else if mailKey.backup === 'missing' && mailKey.unlocked}
          <button type="button" class="secondary-button" aria-expanded={mailKey.addingBackup} onclick={() => (mailKey.addingBackup = !mailKey.addingBackup)}>{mailKey.addingBackup ? 'Cancel' : 'Turn on'}</button>
        {/if}
      </div>
    </div>
    {#if mailKey.addingBackup && mailKey.backup === 'missing' && mailKey.unlocked}
      <NewKeyForm label="Save" busyLabel="Saving..." account={mailKey.account} oncreate={(passphrase) => mailKey.turnBackupOn(passphrase)} />
    {/if}
  {/if}
  {#if mailKey.unlocked}
    <div class="list-row">
      <div>
        <div class="row-title">Older mail</div>
        <p class="row-note" role="status">
          {#if olderMail.running}
            {olderMail.progress ? `Encrypting ${(olderMail.progress.done + 1).toLocaleString('en')} of ${olderMail.progress.total.toLocaleString('en')}. Keep Mail open.` : 'Looking for older mail...'}
          {:else if olderMail.confirming}
            Only your key will open this mail from then on, also in other mail apps. This can't be undone.
          {:else}
            {olderMail.outcome || 'Our server can still read mail from before you had a key.'}
          {/if}
        </p>
      </div>
      <div class="row-actions">
        {#if olderMail.running}
          <button type="button" class="secondary-button" onclick={() => olderMail.stop()}>Stop</button>
        {:else if olderMail.confirming}
          <button type="button" class="secondary-button" onclick={() => (olderMail.confirming = false)}>Cancel</button>
          <button type="button" class="primary-button" onclick={() => void olderMail.start()}>Encrypt</button>
        {:else}
          <button type="button" class="secondary-button" onclick={() => (olderMail.confirming = true)}>Encrypt</button>
        {/if}
      </div>
    </div>
  {/if}
  <SwitchRow
    id="pref-lock"
    title="Lock when I close Mail"
    note="Mail locks within 2 minutes of closing. Good for a shared computer."
    on={lockOnClose}
    ontoggle={ontogglelock}
  />
</div>

{#if mailKey.fingerprint}
  <h3 class="section-label">Key details</h3>
  <div class="surface-list">
    <div class="list-row">
      <div>
        <div class="row-title">Fingerprint</div>
        <p class="row-code row-wrap">{mailKey.fingerprint}</p>
        {#if preview}<p class="row-note">Preview mode does not publish keys.</p>{/if}
      </div>
    </div>
    <div class="list-row">
      <div>
        <div class="row-title">Replace your key</div>
        <p class="row-note">
          {mailKey.unlocked || mailKey.pinCopyHeld
            ? "Only do this if someone else may have your key. Mail you already have won't open with a new one."
            : "Unlock your current key first so your saved keys move to a new key. Mail you already have won't open with it."}
        </p>
      </div>
      <button type="button" class="secondary-button" aria-expanded={mailKey.replacing} onclick={() => (mailKey.replacing = !mailKey.replacing)}>{mailKey.replacing ? 'Cancel' : 'Replace key'}</button>
    </div>
    {#if mailKey.replacing}
      <NewKeyForm label="Create new key" busyLabel="Creating key..." account={mailKey.account} oncreate={(passphrase) => mailKey.create(passphrase)} />
    {/if}
  </div>
{/if}
