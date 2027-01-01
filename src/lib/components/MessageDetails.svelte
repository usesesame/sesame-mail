<script lang="ts">
  import { unsubscribeOptions, type UnsubscribeOptions } from '../mailHeaders'
  import type { MailAlias, MailMessage } from '../types'

  interface Props {
    message: MailMessage
    sentAt: string
    alias: MailAlias | null
    securityShown: boolean
    ontogglesecurity: () => void
    onunsubscribe: (options: UnsubscribeOptions) => void
    onturnoffalias: (id: string) => void
  }

  const { message, sentAt, alias, securityShown, ontogglesecurity, onunsubscribe, onturnoffalias }: Props = $props()

  const unsubscribe = $derived(
    message.mailbox !== 'sent' && message.mailbox !== 'drafts' && message.mailbox !== 'junk' ? unsubscribeOptions(message.headers) : null,
  )
</script>

<div class="reading-meta">
  <div class="meta-lines">
    <div class="meta-row">
      <div class="meta-from">
        <strong>{message.from.name || message.from.email}</strong>
        {#if message.from.name && message.from.name !== message.from.email}
          <span>{message.from.email}</span>
        {/if}
      </div>
      <div class="meta-right">
        {#if message.security.encrypted && message.security.decrypted}
          <button
            type="button"
            class="lock-button"
            class:open={securityShown}
            aria-label="Encryption details"
            onclick={ontogglesecurity}
          >
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect width="18" height="11" x="3" y="11" rx="2" />
              <path d="M7 11V7a5 5 0 0 1 10 0v4" />
            </svg>
          </button>
        {/if}
        <time datetime={message.receivedAt}>{sentAt}</time>
      </div>
    </div>

    <div class="meta-row">
      <div class="meta-to">
        <span>To</span>
        <code>{message.to.map((r) => r.email).join(', ')}</code>
      </div>
      {#if unsubscribe}
        <button type="button" class="inline-action" onclick={() => onunsubscribe(unsubscribe)}>Unsubscribe</button>
      {/if}
      {#if alias?.active}
        <button
          type="button"
          class="inline-action"
          onclick={() => onturnoffalias(alias.id)}
        >
          Turn off alias
        </button>
      {:else if alias}
        <span class="row-note">This alias is turned off.</span>
      {/if}
    </div>
  </div>
</div>

{#if securityShown && message.security.encrypted && message.security.decrypted}
  <div class="inset-panel security-detail" data-verified={message.security.verified && !message.security.sentCopy}>
    <span class="security-line">
      {#if message.security.sentCopy}
        Your copy is stored encrypted with your key. The message wasn't sent end-to-end encrypted.
      {:else if message.security.verified}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 12 5 5 9-10" /></svg>
        Body encrypted and signed by {message.from.email}
      {:else if message.security.keyChanged}
        The message text is stored encrypted with your key. The sender's key changed, so their signature isn't checked.
      {:else if message.security.signed}
        The message text is stored encrypted with your key. The sender's signature couldn't be checked.
      {:else}
        The message text is stored encrypted with your key.
      {/if}
    </span>
    {#if message.security.verified && message.security.keyFingerprint && !message.security.sentCopy}
      <code>{message.security.keyFingerprint}</code>
    {/if}
  </div>
{/if}
