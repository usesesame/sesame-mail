<script lang="ts">
  import { formatBytes } from '../accountLinks'
  import { MAX_CALENDAR_BYTES, calendarCard } from '../calendarCard'
  import { findCode } from '../codes'
  import { linkMismatch } from '../linkClean'
  import { trustedSenderDomain } from '../mailHeaders'
  import { buildMessage } from '../messageDocument'
  import type { NoticeCenter } from '../notices.svelte'
  import type { MessageOpener } from '../openMessage.svelte'
  import { parseMessageLocally } from '../parser'
  import type { MailPreferences } from '../preferences'
  import { structuredCard } from '../structuredData'
  import type { MailMessage } from '../types'
  import MessageBody from './MessageBody.svelte'

  interface Props {
    message: MailMessage
    opener: MessageOpener
    locked: boolean
    shown: boolean
    dark: boolean
    preferences: MailPreferences
    imagesShown: boolean
    returnsAt: string
    mailHostname: string
    notices: NoticeCenter
    onshowimages: () => void
    onlink: (link: { href: string; shown: string; real: string }) => void
  }

  const { message, opener, locked, shown, dark, preferences, imagesShown, returnsAt, mailHostname, notices, onshowimages, onlink }: Props = $props()

  const shownHtml = $derived(message.security.decrypted ? message.htmlBody : undefined)
  const messageId = $derived(message.id)
  const messagePage = $derived.by(() => {
    void messageId
    return shownHtml ? buildMessage(shownHtml) : null
  })
  const attachedFiles = $derived.by(() => {
    const files = message.decryptedAttachments ?? []
    const inside = new Set(messagePage?.images.map(({ source }) => source.kind === 'attached' ? source.id : ''))
    const placed = files.filter((file) => file.type.startsWith('image/') && !!file.contentId && inside.delete(file.contentId))
    return { listed: files.filter((file) => !placed.includes(file)), placed }
  })

  const localParsed = $derived.by(() => {
    if (!message.security.decrypted) return null
    const structured = structuredCard(message.htmlBody)
    if (structured) return structured
    const invite = message.decryptedAttachments?.find((file) => (file.type === 'text/calendar' || /\.ics$/i.test(file.name)) && file.size <= MAX_CALENDAR_BYTES)
    const inviteBytes = invite ? opener.files.get(invite.id) : undefined
    const calendar = inviteBytes ? calendarCard(new TextDecoder().decode(inviteBytes)) : null
    if (calendar) return calendar
    return parseMessageLocally(
      message.from.name,
      message.subject,
      message.textBody,
    )
  })

  const messageCode = $derived.by(() => {
    if (message.mailbox === 'drafts' || message.mailbox === 'sent') return null
    return findCode(message.subject, message.security.decrypted ? message.textBody : '')
  })

  const codeSender = $derived(trustedSenderDomain(message.headers, mailHostname, message.from))

  async function copyCode(): Promise<void> {
    const code = messageCode
    if (!code) return
    try {
      await navigator.clipboard.writeText(code.copy)
      notices.show('Code copied.')
    } catch {
      notices.showError('Could not copy the code.')
    }
  }

  function checkLink(event: MouseEvent): void {
    const target = event.composedPath()[0]
    const anchor = target instanceof Element ? target.closest('a[href]') : null
    if (!(anchor instanceof HTMLAnchorElement)) return
    const mismatch = linkMismatch(anchor.textContent ?? '', anchor.href)
    if (!mismatch) return
    event.preventDefault()
    onlink({ href: anchor.href, shown: mismatch.shown, real: mismatch.real })
  }

  function checkMiddleClick(event: MouseEvent): void {
    if (event.button === 1) checkLink(event)
  }
</script>

{#if messageCode}
  <div class="inset-panel code-chip">
    <span class="code-chip-value">Code <code>{messageCode.code}</code></span>
    <span class="row-note">{codeSender ? `From ${codeSender}` : 'Sender not verified'}</span>
    <button type="button" class="inline-action" onclick={() => void copyCode()}>Copy</button>
  </div>
{/if}

{#if localParsed && preferences.smartCards}
  <div class="inset-panel">
    <div class="parser-head">
      <strong>{localParsed.title}</strong>
    </div>
    <div class="parser-grid">
      {#each localParsed.fields as field (field.label)}
        <div class="parser-field">
          <span>{field.label}</span>
          {#if field.mono}
            <code>{field.value}</code>
          {:else}
            <strong>{field.value}</strong>
          {/if}
        </div>
      {/each}
    </div>
  </div>
{/if}

{#if preferences.remoteImages === 'ask' && messagePage && messagePage.remoteImages > 0 && !imagesShown}
  <div class="inset-panel image-notice">
    <span>Remote images are blocked so the sender cannot see your IP address.</span>
    <button
      type="button"
      class="inline-action"
      onclick={onshowimages}
    >
      Show images
    </button>
  </div>
{/if}

{#if returnsAt}<p class="snooze-note">Returns to Inbox {returnsAt}.</p>{/if}

<!-- svelte-ignore a11y_click_events_have_key_events, a11y_no_static_element_interactions -->
<div class="reading-body" onclick={checkLink} onauxclick={checkMiddleClick}>
  {#if messagePage && !locked && shown}
    <MessageBody
      message={messagePage}
      {dark}
      showImages={preferences.remoteImages === 'ask' && imagesShown}
      attached={(contentId) => opener.picture(message, contentId)}
    />
    {#if messagePage.shortened}<p class="row-note">This message is too long to show in full.</p>{/if}
  {:else if !messagePage && !locked}
    {#each message.textBody.split('\n\n') as para, idx (idx)}
      <p>{para}</p>
    {/each}
  {/if}
</div>

{#snippet fileList(files: typeof attachedFiles.listed, label: string)}
  <ul class="decrypted-files" aria-label={label}>
    {#each files as file (file.id)}
      <li>
        <span class="decrypted-file-name">{file.name}</span>
        <span class="decrypted-file-size">{formatBytes(file.size)}</span>
        <button type="button" class="inline-action" onclick={() => opener.save(file.id, file.name, file.type)}>Save</button>
      </li>
    {/each}
  </ul>
{/snippet}
{#if attachedFiles.listed.length}{@render fileList(attachedFiles.listed, 'Attachments')}{/if}
{#if attachedFiles.placed.length}
  {#key messageId}
    <details class="placed-files">
      <summary>Pictures in this message</summary>
      {@render fileList(attachedFiles.placed, 'Pictures in this message')}
    </details>
  {/key}
{/if}
