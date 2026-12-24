<script lang="ts">
  import { appear, vanish } from '../motion'
  import type { NoticeCenter } from '../notices.svelte'

  const { center }: { center: NoticeCenter } = $props()

  let hovered = false
  let focused = false

  $effect.pre(() => {
    void center.notice?.id
    hovered = false
    focused = false
  })

  function setPresence(nextHovered: boolean, nextFocused: boolean): void {
    const wasHeld = hovered || focused
    const isHeld = nextHovered || nextFocused
    hovered = nextHovered
    focused = nextFocused
    if (isHeld && !wasHeld) center.hold()
    else if (!isHeld && wasHeld) center.resume()
  }

  function dismiss(): void {
    hovered = false
    focused = false
    center.dismiss()
  }
</script>

<div class="toast-region" role="region" aria-label="Notifications">
  <div class="sr-only" role="status" aria-live="polite" aria-atomic="true">
    {#if center.notice}{center.notice.title}{center.notice.message ? ` ${center.notice.message}` : ''}{center.notice.action ? '. Actions available.' : ''}{/if}
  </div>
  {#if center.notice}
    {#key center.notice.id}
      <div
        class="toast"
        class:has-action={Boolean(center.notice.action)}
        class:fixed-time={center.notice.expiresAt !== undefined}
        data-toast
        in:appear={{ y: 12, duration: 220 }}
        out:vanish={{ y: 8, duration: center.notice ? 0 : 140 }}
        style={`--toast-ms: ${center.notice.durationMs}ms`}
        role="group"
        aria-label={center.notice.title}
        onmouseenter={() => setPresence(true, focused)}
        onmouseleave={() => setPresence(false, focused)}
        onfocusin={() => setPresence(hovered, true)}
        onfocusout={(event) => {
          const next = event.relatedTarget
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) setPresence(hovered, false)
        }}
      >
        <span class="toast-icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 6 9 17l-5-5" /></svg>
        </span>
        <div class="toast-text">
          <strong>{center.notice.title}</strong>
          {#if center.notice.message}<p>{center.notice.message}</p>{/if}
        </div>
        {#if center.notice.action}
          <button type="button" class="toast-action" onclick={() => center.runAction()}>{center.notice.action.label}</button>
        {/if}
        <button type="button" class="toast-close" aria-label="Dismiss notification" onclick={dismiss}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
        </button>
        <span class="toast-timer" aria-hidden="true"></span>
      </div>
    {/key}
  {/if}
  {#if center.error}
    <div class="toast toast-error" role="alert" in:appear={{ y: 12, duration: 220 }} out:vanish={{ y: 8, duration: 140 }}>
      <span class="toast-icon" aria-hidden="true">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9" /><path d="M12 8v5M12 16.5v.01" /></svg>
      </span>
      <div class="toast-text"><p>{center.error}</p></div>
      <button type="button" class="toast-close" aria-label="Dismiss error" onclick={() => center.clearError()}>
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12" /></svg>
      </button>
    </div>
  {/if}
</div>
