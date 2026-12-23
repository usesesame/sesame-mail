<script lang="ts">
  import { passphraseProblem } from '../keyBackup'

  interface Props {
    label: string
    busyLabel: string
    busy?: boolean
    account?: string
    oncreate: (passphrase: string) => Promise<boolean>
  }

  const { label, busyLabel, busy = false, account = '', oncreate }: Props = $props()

  const id = $props.id()
  let passphrase = $state('')
  let repeated = $state('')
  let error = $state('')
  let working = $state(false)
  const waiting = $derived(busy || working)

  async function submit(event: SubmitEvent): Promise<void> {
    event.preventDefault()
    if (waiting) return
    error = passphraseProblem(passphrase, account)
    if (error) return
    if (passphrase !== repeated) {
      error = "The two passphrases don't match."
      return
    }
    error = ''
    working = true
    try {
      if (await oncreate(passphrase)) {
        passphrase = ''
        repeated = ''
      }
    } finally {
      working = false
    }
  }
</script>

<form class="new-key" onsubmit={(event) => void submit(event)}>
  <label class="field">
    <span>New mail passphrase</span>
    <input type="password" bind:value={passphrase} aria-label="New key passphrase" autocomplete="new-password" disabled={waiting} aria-describedby={`${id}-hint`} required />
    <span class="row-note" id={`${id}-hint`}>At least 16 characters. Four unrelated words work well.</span>
  </label>
  <label class="field">
    <span>Type it again</span>
    <input type="password" bind:value={repeated} aria-label="Repeat passphrase" autocomplete="new-password" disabled={waiting} required />
  </label>
  {#if error}<p class="form-error" role="alert">{error}</p>{/if}
  <button type="submit" class="primary-button" disabled={waiting}>{waiting ? busyLabel : label}</button>
</form>
