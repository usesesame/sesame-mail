<script lang="ts">
  import { KeyFileError, privateKeyFrom, readKeyFile } from '../keyFile'

  interface Props {
    stored: boolean
    note?: string
    onunlock: (armored: string | null, passphrase: string) => Promise<string>
    hasLockedCopy?: boolean
    onsource?: (file: boolean) => void
    onconfirm?: () => void
    confirmFirst?: boolean
  }

  const { stored, note = '', hasLockedCopy = false, onunlock, onsource, onconfirm, confirmFirst = false }: Props = $props()

  const id = $props.id()
  let armored = $state('')
  let fileName = $state('')
  let pasting = $state(false)
  let pasted = $state('')
  let passphrase = $state('')
  let error = $state('')
  let busy = $state(false)
  let dragging = $state(false)
  let picks = 0
  let form = $state<HTMLFormElement | null>(null)
  let chooser = $state<HTMLInputElement | null>(null)
  let passField = $state<HTMLInputElement | null>(null)
  let confirmButton = $state<HTMLButtonElement | null>(null)

  const hasKey = $derived(stored || armored !== '' || (pasting && pasted.trim() !== ''))

  export function focus(): void {
    if (confirmFirst) confirmButton?.focus()
    else if (stored) passField?.focus()
    else form?.querySelector<HTMLElement>('.key-drop button')?.focus()
  }

  async function take(file: File | undefined): Promise<void> {
    if (!file) return
    const pick = ++picks
    error = ''
    try {
      const key = await readKeyFile(file)
      if (pick !== picks) return
      armored = key
      fileName = file.name
      pasting = false
      pasted = ''
      passField?.focus()
    } catch (err) {
      if (pick !== picks) return
      armored = ''
      fileName = ''
      error = err instanceof Error ? err.message : "That file couldn't be read. Try choosing it again."
    }
  }

  function drop(event: DragEvent): void {
    dragging = false
    if (event.defaultPrevented) return
    event.preventDefault()
    if (stored) return
    void take(event.dataTransfer?.files[0])
  }

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (busy || confirmFirst) return
    error = ''
    let key: string | null = null
    if (!stored) {
      try {
        key = armored || privateKeyFrom(pasted)
      } catch (err) {
        error = pasted.trim() || !(err instanceof KeyFileError) ? (err as Error).message : 'Add your key file first.'
        return
      }
    }
    busy = true
    try {
      error = await onunlock(key, passphrase)
      if (error) passField?.select()
      else {
        armored = ''
        pasted = ''
        passphrase = ''
        fileName = ''
      }
    } finally {
      busy = false
    }
  }
</script>

<svelte:window
  ondragover={(event) => {
    if (event.defaultPrevented) {
      dragging = false
      return
    }
    event.preventDefault()
    dragging = !stored
  }}
  ondragleave={(event) => { if (!event.relatedTarget) dragging = false }}
  ondrop={drop}
/>

<form bind:this={form} class="key-unlock" class:dragging onsubmit={(event) => void submit(event)}>
  {#if confirmFirst}
    <p class="row-note">Your key is saved in your account. Confirm it's you to use it in this browser.</p>
    <div><button bind:this={confirmButton} type="button" class="primary-button" onclick={onconfirm}>Confirm it's you</button></div>
  {:else}
    {#if note}<p class="row-note">{note}</p>{/if}
    {#if !stored}
      {#if pasting}
        <label class="field">
          <span>Private key text</span>
          <textarea bind:value={pasted} rows={3} aria-label="Armored private key" autocomplete="off" spellcheck="false"></textarea>
        </label>
        <button type="button" class="text-link" onclick={() => { pasting = false; pasted = ''; error = '' }}>Choose a file instead</button>
      {:else}
        <div class="key-drop">
          <span class="key-drop-text">{fileName || 'Drop your key file here'}</span>
          <button type="button" class="secondary-button" onclick={() => chooser?.click()}>{fileName ? 'Change file' : 'Choose file'}</button>
          <input
            bind:this={chooser}
            type="file"
            accept=".asc,.txt,.key,.pgp,application/pgp-keys"
            aria-label="Key file"
            tabindex="-1"
            hidden
            onchange={(event) => { const input = event.currentTarget; void take(input.files?.[0]); input.value = '' }}
          />
        </div>
        <p class="row-note">
          It's the .asc file that downloaded when you made your key.
          <button type="button" class="text-link" onclick={() => { pasting = true; armored = ''; fileName = ''; picks += 1; error = '' }}>Paste the key instead</button>
        </p>
      {/if}
    {/if}
    <div class="key-pass">
      <label class="field">
        <span>Mail passphrase</span>
        <input
          bind:this={passField}
          type="password"
          bind:value={passphrase}
          aria-label="Unlock passphrase"
          aria-describedby={error ? `${id}-error` : undefined}
          aria-invalid={error ? 'true' : undefined}
          autocomplete="off"
          required
        />
      </label>
      <button type="submit" class="primary-button" disabled={busy || !hasKey}>{busy ? 'Unlocking...' : 'Unlock'}</button>
    </div>
    {#if error}<p class="form-error" role="alert" id={`${id}-error`}>{error}</p>{/if}
    {#if error && stored && onconfirm}
      <p class="row-note">
        Changed your key or passphrase on another device?
        <button type="button" class="text-link" onclick={onconfirm}>Confirm it's you</button>
      </p>
    {/if}
  {/if}
  {#if hasLockedCopy && onsource}
    <button type="button" class="text-link" onclick={() => onsource(stored)}>{stored ? 'Use a key file instead' : 'Use only your passphrase'}</button>
  {/if}
</form>
