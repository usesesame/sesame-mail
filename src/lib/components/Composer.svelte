<script lang="ts">
  import { tick } from 'svelte'
  import { mentionsAttachment, serializeComposerHtml } from '../composeHtml'
  import { formatFingerprint } from '../pgp'
  import { attachmentState, draftBody, formatSendTime, type ComposeDraft, type DraftManager } from '../drafts.svelte'
  import { handleMenuItemKeydown, menuItemsIn } from '../menuKeys'
  import { appear, vanish } from '../motion'
  import type { MailAddress } from '../types'
  import RecipientField from './RecipientField.svelte'
  import RichEditor from './RichEditor.svelte'

  const {
    draft,
    manager,
    fromOptions,
    contacts,
    sendLater,
    sendLaterLimitSeconds,
  }: {
    draft: ComposeDraft
    manager: DraftManager
    fromOptions: string[]
    contacts: MailAddress[]
    sendLater: boolean
    sendLaterLimitSeconds: number
  } = $props()

  let confirm = $state<'subject' | 'attachment' | null>(null)
  let pendingWhen = $state<Date | undefined>(undefined)
  let laterOpen = $state(false)
  let laterMenu = $state<HTMLDivElement>()
  let customOpen = $state(false)
  let customValue = $state('')
  let customError = $state('')
  let dragging = $state(false)
  let showToolbar = $state(true)
  let showQuote = $state(false)
  let fileInput = $state<HTMLInputElement | null>(null)
  let attachButton = $state<HTMLButtonElement>()
  let laterButton = $state<HTMLButtonElement>()
  let showWhy = $state(false)

  const filesState = $derived(attachmentState(draft))
  const sendBlocked = $derived(draft.sending || filesState !== 'ready')
  const inline = $derived(draft.host === 'inline')
  const securityView = $derived(draft.security.view)
  const securityText = $derived(
    securityView.state === 'e2ee'
      ? 'End-to-end encrypted'
      : securityView.state === 'checking'
        ? 'Checking keys'
        : securityView.state === 'changed'
          ? 'A key changed'
          : securityView.state === 'plain'
            ? 'Not end-to-end encrypted'
            : '',
  )
  const securityReasons = $derived(
    securityView.state === 'plain'
      ? [...securityView.reasons, ...(manager.storesEncryptedCopy && draft.prompt !== 'plain-confirm' ? ["Sesame can read this message while it's being sent. Your copy in Sent is stored encrypted."] : [])]
      : securityView.state === 'changed'
        ? securityView.reasons
        : securityView.state === 'e2ee'
          ? ["The subject and recipients aren't encrypted."]
          : [],
  )
  const titleText = $derived(draft.subject.trim() || (draft.replyToId ? 'Reply' : 'New message'))
  const saveText = $derived.by(() => {
    if (filesState === 'failed' || draft.saveState === 'error') return 'Not saved'
    if (draft.saveState === 'saving') return 'Saving'
    return draft.saveState === 'saved' ? 'Saved' : ''
  })

  function update(patch: Partial<ComposeDraft>): void {
    confirm = null
    manager.update(draft.key, patch)
  }

  function at(daysAhead: number, hour: number, minute = 0): Date {
    const now = new Date()
    return new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysAhead, hour, minute, 0, 0)
  }

  const laterChoices = $derived.by(() => {
    const now = new Date()
    const daysToMonday = ((8 - now.getDay()) % 7) || 7
    const list = [
      { label: 'Tomorrow morning', when: at(1, 8) },
      { label: 'Tomorrow afternoon', when: at(1, 13) },
    ]
    if (daysToMonday > 1) list.push({ label: 'Monday morning', when: at(daysToMonday, 8) })
    return list.filter((choice) => choice.when.getTime() - now.getTime() <= sendLaterLimitSeconds * 1000)
  })

  function trySend(when?: Date, skipChecks = false): void {
    laterOpen = false
    if (sendBlocked) return
    if (!skipChecks) {
      const body = draftBody({ ...draft, includeQuote: false }).text
      if (!draft.subject.trim()) {
        confirm = 'subject'
        pendingWhen = when
        return
      }
      if (mentionsAttachment(body) && !draft.attachments.length) {
        confirm = 'attachment'
        pendingWhen = when
        return
      }
    }
    confirm = null
    pendingWhen = when
    void manager.send(draft.key, when)
  }

  function sendAnyway(): void {
    const kind = confirm
    confirm = null
    if (kind === 'subject') {
      const body = draftBody({ ...draft, includeQuote: false }).text
      if (mentionsAttachment(body) && !draft.attachments.length) {
        confirm = 'attachment'
        return
      }
    }
    void manager.send(draft.key, pendingWhen)
  }

  function sendPlainAnyway(): void {
    void manager.send(draft.key, pendingWhen, { confirmPlain: true })
  }

  function scheduleCustom(event: SubmitEvent): void {
    event.preventDefault()
    if (sendBlocked) return
    const when = new Date(customValue)
    const now = Date.now()
    if (!customValue || Number.isNaN(when.getTime()) || when.getTime() < now + 60_000 || when.getTime() > now + sendLaterLimitSeconds * 1000) {
      customError = 'Pick a time between one minute and 7 days from now.'
      return
    }
    customError = ''
    customOpen = false
    trySend(when)
  }

  function togglePlain(): void {
    if (draft.plain) {
      const html = draft.plainText
        .split(/\n{2,}/)
        .map((para) => `<p>${para.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('\n', '<br>')}</p>`)
        .join('')
      update({ plain: false, html, editorKey: draft.editorKey + 1 })
    } else {
      update({ plain: true, plainText: serializeComposerHtml(draft.html).text })
    }
  }

  function onDrop(event: DragEvent): void {
    dragging = false
    const files = Array.from(event.dataTransfer?.files ?? [])
    if (!files.length) return
    event.preventDefault()
    void manager.attach(draft.key, files)
  }

  function closeLater(returnFocus: boolean): void {
    if (returnFocus) laterButton?.focus()
    laterOpen = false
  }

  function laterKeydown(event: KeyboardEvent): void {
    handleMenuItemKeydown(event, laterMenu, closeLater)
  }

  async function laterTriggerKeydown(event: KeyboardEvent): Promise<void> {
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
    event.preventDefault()
    laterOpen = true
    customOpen = false
    await tick()
    menuItemsIn(laterMenu).at(event.key === 'ArrowDown' ? 0 : -1)?.focus()
  }

  function handleOutside(event: PointerEvent): void {
    const target = event.target as Node
    if (laterOpen && !laterMenu?.contains(target) && !laterButton?.contains(target)) closeLater(false)
  }

  function handleEscape(event: KeyboardEvent): void {
    if (!laterOpen || event.key !== 'Escape' || event.defaultPrevented) return
    event.preventDefault()
    closeLater(true)
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Escape' || event.defaultPrevented) return
    if (laterOpen || customOpen) {
      event.preventDefault()
      laterOpen = false
      customOpen = false
      laterButton?.focus()
    } else if (!inline) {
      event.preventDefault()
      manager.setLayout(draft.key, { state: 'minimised' })
    }
  }

  function formatSize(bytes: number): string {
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
    return `${Math.max(1, Math.round(bytes / 1024))} KB`
  }
</script>

<svelte:window onpointerdown={handleOutside} />
<svelte:document onkeydown={handleEscape} />

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<section
  class="composer"
  class:inline
  class:expanded={draft.expanded && !inline}
  class:dragging
  aria-label={titleText}
  data-composer={draft.key}
  onkeydown={onKeydown}
  ondragover={(event) => {
    if (event.dataTransfer?.types?.includes('Files')) {
      event.preventDefault()
      dragging = true
    }
  }}
  ondragleave={(event) => {
    if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) dragging = false
  }}
  ondrop={onDrop}
>
  <header class="composer-head">
    <h2>{titleText}</h2>
    <span class="save-state" aria-live="polite">{saveText}</span>
    <div class="composer-head-actions">
      {#if inline}
        <button type="button" class="icon-button" aria-label="Open in a window" title="Open in a window" onclick={() => manager.setLayout(draft.key, { host: 'dock', state: 'open' })}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" /></svg>
        </button>
      {:else}
        <button type="button" class="icon-button" aria-label="Minimise" title="Minimise" onclick={() => manager.setLayout(draft.key, { state: 'minimised' })}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M5 18h14" /></svg>
        </button>
        <button
          type="button"
          class="icon-button"
          aria-label={draft.expanded ? 'Shrink' : 'Expand'}
          title={draft.expanded ? 'Shrink' : 'Expand'}
          onclick={() => manager.setLayout(draft.key, { expanded: !draft.expanded })}
        >
          {#if draft.expanded}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" /></svg>
          {:else}
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" /></svg>
          {/if}
        </button>
        <button type="button" class="icon-button" aria-label="Close and keep draft" title="Close and keep draft" onclick={() => void manager.close(draft.key)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
      {/if}
    </div>
  </header>

  <div class="composer-fields">
    {#if fromOptions.length > 1}
      <label class="from-field">
        <span class="recipient-label">From</span>
        <select value={draft.from} onchange={(event) => update({ from: event.currentTarget.value })}>
          {#each fromOptions as option (option)}
            <option value={option}>{option}</option>
          {/each}
        </select>
      </label>
    {/if}
    <div class="to-row">
      <RecipientField label="To" values={draft.to} {contacts} autofocus={!inline && draft.to.length === 0} onChange={(to) => update({ to })} />
      {#if !draft.showCc}
        <button type="button" class="text-button cc-toggle" onclick={() => update({ showCc: true })}>Cc Bcc</button>
      {/if}
    </div>
    {#if draft.showCc}
      <RecipientField label="Cc" values={draft.cc} {contacts} onChange={(cc) => update({ cc })} />
      <RecipientField label="Bcc" values={draft.bcc} {contacts} onChange={(bcc) => update({ bcc })} />
    {/if}
    {#if !inline || !draft.replyToId}
      <label class="subject-field">
        <span class="sr-only">Subject</span>
        <input type="text" placeholder="Subject" value={draft.subject} maxlength={300} oninput={(event) => update({ subject: event.currentTarget.value })} />
      </label>
    {/if}
  </div>

  <div class="composer-body">
    {#key draft.editorKey}
      <RichEditor
        html={draft.html}
        plain={draft.plain}
        plainText={draft.plainText}
        label="Message"
        showToolbar={showToolbar && !draft.plain}
        onChange={(next) => update(next)}
        onFiles={(files) => void manager.attach(draft.key, files)}
        onSubmitShortcut={() => trySend()}
      />
    {/key}
    {#if draft.quote}
      <div class="quote-row">
        <button type="button" class="text-button" aria-expanded={showQuote} onclick={() => (showQuote = !showQuote)}>
          {showQuote ? 'Hide quoted text' : 'Show quoted text'}
        </button>
        <label class="quote-toggle">
          <input type="checkbox" checked={draft.includeQuote} onchange={(event) => update({ includeQuote: event.currentTarget.checked })} />
          <span>Include it</span>
        </label>
      </div>
      {#if showQuote}
        <pre class="quote-preview">{draft.quote.text}</pre>
      {/if}
    {/if}
    {#if draft.attachments.length}
      <ul class="attachment-list" aria-label="Attachments">
        {#each draft.attachments as att (att.key)}
          <li class:failed={att.status === 'failed'}>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z" /><path d="M14 3v5h5" /></svg>
            <span class="attachment-name" title={att.name}>{att.name}</span>
            <span class="attachment-size">
              {att.status === 'uploading' ? 'Uploading' : att.status === 'failed' ? att.error ?? 'Failed' : formatSize(att.size)}
            </span>
            {#if att.status === 'uploading'}
              <progress aria-label={`Uploading ${att.name}`}></progress>
            {/if}
            <button type="button" class="icon-button" aria-label={`Remove ${att.name}`} onclick={() => {
              manager.removeAttachment(draft.key, att.key)
              attachButton?.focus()
            }}>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if dragging}
      <div class="drop-overlay" aria-hidden="true">Drop files to attach</div>
    {/if}
  </div>

  {#if confirm}
    <div class="composer-confirm" role="alert">
      <p>{confirm === 'subject' ? 'This message has no subject.' : 'You mention an attachment, but nothing is attached.'}</p>
      <div class="row-actions">
        <button type="button" class="secondary-button" onclick={() => (confirm = null)}>Go back</button>
        <button type="button" class="primary-button" disabled={sendBlocked} onclick={sendAnyway}>Send anyway</button>
      </div>
    </div>
  {/if}
  {#if draft.prompt === 'key-change' && securityView.state === 'changed'}
    <div class="composer-confirm key-change" role="alertdialog" aria-label="A recipient key changed">
      <div class="key-change-text">
        {#each securityView.changes as change (change.address)}
          <p>The key for <strong>{change.address}</strong> changed. Check the new fingerprint with them before you use it.</p>
          <dl class="fingerprints">
            <dt>Saved</dt>
            <dd><code>{formatFingerprint(change.pinned)}</code></dd>
            <dt>New</dt>
            <dd><code>{formatFingerprint(change.fingerprint)}</code></dd>
          </dl>
        {/each}
      </div>
      <div class="row-actions">
        <button type="button" class="secondary-button" onclick={() => manager.dismissPrompt(draft.key)}>Cancel</button>
        <button type="button" class="primary-button" onclick={() => void manager.confirmKeyChange(draft.key)}>Use the new key</button>
      </div>
    </div>
  {/if}
  {#if draft.prompt === 'plain-confirm'}
    <div class="composer-confirm" role="alertdialog" aria-label="Not end-to-end encrypted">
      <div class="confirm-text">
        {#each draft.plainWarnings as warning (warning)}
          <p>{warning}</p>
        {/each}
        <p>This message won't be end-to-end encrypted.</p>
      </div>
      <div class="row-actions">
        <button type="button" class="secondary-button" onclick={() => manager.dismissPrompt(draft.key)}>Go back</button>
        <button type="button" class="primary-button" disabled={sendBlocked} onclick={sendPlainAnyway}>Send anyway</button>
      </div>
    </div>
  {/if}
  {#if draft.error}
    <p class="form-error composer-error" role="alert">{draft.error}</p>
  {/if}

  {#if securityText}
    <div class="composer-security" data-state={securityView.state} aria-live="polite">
      {#if securityView.state === 'e2ee'}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="16" height="10" x="4" y="11" rx="2" /><path d="M8 11V7a4 4 0 0 1 8 0v4" /></svg>
      {:else if securityView.state === 'checking'}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 0 9 9" /></svg>
      {:else if securityView.state === 'changed'}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 9v4M12 17h.01" /><path d="M10.3 3.9 2.4 18a2 2 0 0 0 1.7 3h15.8a2 2 0 0 0 1.7-3L13.7 3.9a2 2 0 0 0-3.4 0z" /></svg>
      {:else}
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect width="16" height="10" x="4" y="11" rx="2" /><path d="M8 11V7a4 4 0 0 1 7.8-1.3" /></svg>
      {/if}
      {#if securityReasons.length}
        <button type="button" class="security-toggle" aria-expanded={showWhy} title={securityReasons.join(' ')} onclick={() => (showWhy = !showWhy)}>
          {securityText}
        </button>
      {:else}
        <span>{securityText}</span>
      {/if}
      {#if securityView.state === 'changed' && draft.prompt !== 'key-change'}
        <button type="button" class="inline-action" onclick={() => manager.reviewKeyChange(draft.key)}>Review</button>
      {/if}
    </div>
    {#if showWhy && securityReasons.length}
      <ul class="security-reasons">
        {#each securityReasons as reason (reason)}
          <li>{reason}</li>
        {/each}
      </ul>
    {/if}
  {/if}

  <footer class="composer-foot">
    <div class="send-group">
      <button type="button" class="primary-button send-button" disabled={sendBlocked} onclick={() => trySend()}>
        {draft.sending ? 'Sending...' : 'Send'}
      </button>
      {#if sendLater}
        <button
          type="button"
          bind:this={laterButton}
          class="primary-button send-more"
          aria-label="Send later"
          title="Send later"
          aria-haspopup="menu"
          aria-expanded={laterOpen}
          disabled={sendBlocked}
          onkeydown={(event) => void laterTriggerKeydown(event)}
          onclick={() => {
            laterOpen = !laterOpen
            customOpen = false
          }}
        >
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6" /></svg>
        </button>
        {#if laterOpen}
          <div class="later-menu" role="menu" aria-label="Send later" bind:this={laterMenu} in:appear={{ y: 4 }} out:vanish={{ y: 4 }}>
            {#each laterChoices as choice (choice.label)}
              <button type="button" role="menuitem" disabled={sendBlocked} onclick={() => trySend(choice.when)} onkeydown={laterKeydown}>
                <span>{choice.label}</span>
                <span class="later-time">{formatSendTime(choice.when)}</span>
              </button>
            {/each}
            <button
              type="button"
              role="menuitem"
              onkeydown={laterKeydown}
              onclick={() => {
                laterOpen = false
                customOpen = true
              }}
            >
              <span>Pick a time</span>
            </button>
          </div>
        {/if}
      {/if}
    </div>
    <div class="composer-tools">
      <input bind:this={fileInput} type="file" multiple hidden onchange={(event) => {
        const files = Array.from(event.currentTarget.files ?? [])
        event.currentTarget.value = ''
        if (files.length) void manager.attach(draft.key, files)
      }} />
      <button type="button" bind:this={attachButton} class="icon-button" aria-label="Attach files" title="Attach files" onclick={() => fileInput?.click()}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m21.4 11.6-9.2 9.2a6 6 0 0 1-8.5-8.5l9.2-9.2a4 4 0 0 1 5.7 5.7l-9.2 9.2a2 2 0 0 1-2.8-2.8l8.5-8.5" /></svg>
      </button>
      {#if !draft.plain}
        <button type="button" class="icon-button" aria-label="Formatting" title="Formatting" aria-pressed={showToolbar} onclick={() => (showToolbar = !showToolbar)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M4 20h16M6 16l6-12 6 12M8.5 11h7" /></svg>
        </button>
      {/if}
      <button type="button" class="text-button" onclick={togglePlain}>{draft.plain ? 'Rich text' : 'Plain text'}</button>
      <button type="button" class="icon-button discard-button" aria-label="Discard draft" title="Discard draft" onclick={() => void manager.discard(draft.key)}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 6h18M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2" /></svg>
      </button>
    </div>
  </footer>
  {#if customOpen}
    <form class="custom-time" onsubmit={scheduleCustom}>
      <label class="field">
        <span>Send at</span>
        <input type="datetime-local" bind:value={customValue} />
      </label>
      {#if customError}<p class="form-error" role="alert">{customError}</p>{/if}
      <div class="row-actions">
        <button type="button" class="secondary-button" onclick={() => (customOpen = false)}>Cancel</button>
        <button type="submit" class="primary-button" disabled={sendBlocked}>Schedule</button>
      </div>
    </form>
  {/if}
</section>
