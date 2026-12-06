<script lang="ts">
  import { untrack } from 'svelte'

  interface Props {
    fromOptions: string[]
    initialTo?: string
    initialSubject?: string
    signature?: string
    sending?: boolean
    onClose: () => void
    onSend: (draft: { from: string; to: string; subject: string; body: string }) => void
  }

  const {
    fromOptions,
    initialTo = '',
    initialSubject = '',
    signature = '',
    sending = false,
    onClose,
    onSend,
  }: Props = $props()

  let from = $state(untrack(() => fromOptions[0] ?? ''))
  let to = $state(untrack(() => initialTo))
  let subject = $state(untrack(() => initialSubject))
  let body = $state(untrack(() => (signature.trim() ? `\n\n-- \n${signature}` : '')))
  let error = $state('')

  function handleSubmit(event: SubmitEvent): void {
    event.preventDefault()
    const cleanTo = to.trim()
    if (!cleanTo || !cleanTo.includes('@')) {
      error = 'Enter a valid recipient address.'
      return
    }
    error = ''
    onSend({
      from: from || fromOptions[0] || '',
      to: cleanTo,
      subject: subject.trim() || '(No subject)',
      body,
    })
  }
</script>

<div class="modal-backdrop" role="presentation">
  <div class="modal" role="dialog" aria-modal="true" aria-labelledby="compose-title">
    <div class="modal-head">
      <h2 id="compose-title">New message</h2>
      <button type="button" class="icon-button" aria-label="Close" onclick={onClose}>×</button>
    </div>

    <form class="compose-form" onsubmit={handleSubmit}>
      <label class="field">
        <span>From</span>
        <select bind:value={from}>
          {#each fromOptions as option (option)}
            <option value={option}>{option}</option>
          {/each}
        </select>
      </label>

      <label class="field">
        <span>To</span>
        <input type="email" bind:value={to} placeholder="name@example.test" required />
      </label>

      <label class="field">
        <span>Subject</span>
        <input type="text" bind:value={subject} placeholder="Subject" />
      </label>

      <label class="field">
        <span>Message</span>
        <textarea rows={7} bind:value={body} placeholder="Write your message"></textarea>
      </label>

      {#if error}
        <p class="form-error" role="alert">{error}</p>
      {/if}

      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={onClose}>Cancel</button>
        <button type="submit" class="primary-button" disabled={sending}>{sending ? 'Sending...' : 'Send'}</button>
      </div>
    </form>
  </div>
</div>
