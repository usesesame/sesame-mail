<script lang="ts">
  import { shownSubject } from '../mime'
  import type { ConversationRow } from '../organise'
  import { fullTime, listTime } from '../wording'
  import MailIcon from './MailIcon.svelte'

  interface Props {
    row: ConversationRow
    line: { subject: string; preview: string }
    today: Date
    current: boolean
    checked: boolean
    selecting: boolean
    oncheck: (event: MouseEvent) => void
    onopen: (event: MouseEvent) => void
  }

  const { row, line, today, current, checked, selecting, oncheck, onopen }: Props = $props()
  const message = $derived(row.latest)
</script>

<div class="message-item" class:checked>
  <label class="row-selector">
    <input
      type="checkbox"
      class="row-check"
      aria-label={`Select ${shownSubject(line.subject)}`}
      {checked}
      onclick={oncheck}
    />
  </label>
  <button
    type="button"
    class="message-row"
    data-message-id={message.id}
    class:selected={current}
    aria-current={current ? 'true' : undefined}
    aria-pressed={selecting ? checked : undefined}
    class:unread={row.unread > 0}
    onclick={onopen}
  >
    <div class="message-row-top">
      <span class="message-sender">
        {#if message.mailbox === 'drafts'}
          <span class="draft-mark">Draft</span>
          {message.to.map((recipient) => recipient.email).join(', ') || 'No recipients'}
        {:else}
          {message.from.name || message.from.email}
        {/if}
      </span>
      {#if row.count > 1}
        <span class="thread-count" aria-label={`${row.count} messages`}>{row.count}</span>
      {/if}
      {#if row.flagged}
        <span class="row-star" aria-label="Starred"><MailIcon id="starred" /></span>
      {/if}
      {#if row.unread > 0}
        <span class="unread-dot" role="img" aria-label="Unread"></span>
      {/if}
      <time class="message-time" datetime={message.receivedAt} title={fullTime(message.receivedAt)}>{listTime(message.receivedAt, today)}</time>
    </div>
    <div class="message-subject">{shownSubject(line.subject)}</div>
    <div class="message-preview">{line.preview}</div>
  </button>
</div>
