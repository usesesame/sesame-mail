<script lang="ts">
  import { isLikelyAddress } from '../contacts'
  import type { MailAddress } from '../types'

  const {
    label,
    values,
    contacts,
    onChange,
    autofocus = false,
  }: {
    label: string
    values: string[]
    contacts: MailAddress[]
    onChange: (next: string[]) => void
    autofocus?: boolean
  } = $props()

  const fieldId = `recipients-${Math.random().toString(36).slice(2, 9)}`
  let text = $state('')
  let active = $state(-1)
  let inputEl = $state<HTMLInputElement | null>(null)
  let dismissed = $state(false)

  const suggestions = $derived.by(() => {
    const query = text.trim().toLowerCase()
    if (!query || dismissed) return []
    return contacts
      .filter((contact) => !values.includes(contact.email))
      .filter((contact) => contact.email.toLowerCase().includes(query) || contact.name.toLowerCase().includes(query))
      .slice(0, 5)
  })

  $effect(() => {
    if (autofocus) inputEl?.focus()
  })

  function commit(raw: string): void {
    const parts = parseRecipients(raw)
    if (parts.length === 0) return
    const next = [...values]
    for (const part of parts) if (!next.includes(part)) next.push(part)
    onChange(next)
    text = ''
    active = -1
    dismissed = false
  }

  function scanEntries(raw: string): { entries: string[]; open: boolean } {
    const entries: string[] = []
    let current = ''
    let quoted = false
    let bracketed = false
    for (const char of raw) {
      if (char === '"' && !bracketed) quoted = !quoted
      else if (char === '<' && !quoted) bracketed = true
      else if (char === '>' && !quoted) bracketed = false
      if (!quoted && !bracketed && (char === ',' || char === ';' || char === '\n')) {
        entries.push(current)
        current = ''
      } else {
        current += char
      }
    }
    entries.push(current)
    return { entries, open: quoted || bracketed }
  }

  function insideNameOrAddress(value: string): boolean {
    return scanEntries(value).open
  }

  function splitEntries(raw: string): string[] {
    return scanEntries(raw).entries
  }

  function parseRecipients(raw: string): string[] {
    return splitEntries(raw).flatMap((entry) => {
      const bracketed = [...entry.matchAll(/<([^<>]*)>/g)].map((match) => match[1].trim()).filter(Boolean)
      const words = entry
        .replace(/"[^"]*"/g, ' ')
        .replace(/<[^<>]*>/g, ' ')
        .split(/\s+/)
        .filter(Boolean)
      const addresses = words.filter((word) => word.includes('@')).map((word) => word.replace(/^<+|>+$/g, '')).filter(Boolean)
      if (bracketed.length > 0) return [...bracketed, ...addresses]
      return addresses.length > 0 ? addresses : words
    })
  }

  function choose(contact: MailAddress): void {
    commit(contact.email)
    inputEl?.focus()
  }

  function remove(value: string): void {
    onChange(values.filter((item) => item !== value))
    inputEl?.focus()
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.isComposing) return
    if (event.key === 'ArrowDown' && suggestions.length) {
      event.preventDefault()
      active = (active + 1) % suggestions.length
    } else if (event.key === 'ArrowUp' && suggestions.length) {
      event.preventDefault()
      active = (active - 1 + suggestions.length) % suggestions.length
    } else if (
      (event.key === ',' || event.key === ';' || event.key === 'Enter' || event.key === 'Tab') &&
      insideNameOrAddress(text) &&
      !(event.key === 'Enter' && active >= 0 && suggestions[active])
    ) {
      return
    } else if (event.key === 'Enter' || event.key === ',' || event.key === ';' || (event.key === 'Tab' && text.trim())) {
      if (event.key === 'Enter' && active >= 0 && suggestions[active]) {
        event.preventDefault()
        choose(suggestions[active])
        return
      }
      if (text.trim()) {
        event.preventDefault()
        commit(text)
      }
    } else if (event.key === 'Backspace' && !text && values.length) {
      onChange(values.slice(0, -1))
    } else if (event.key === 'Escape' && suggestions.length) {
      event.preventDefault()
      event.stopPropagation()
      dismissed = true
      active = -1
    }
  }
</script>

<div class="recipient-field">
  <label class="recipient-label" for={fieldId}>{label}</label>
  <div class="chip-input">
    {#each values as value (value)}
      <span class="chip" class:invalid={!isLikelyAddress(value)}>
        <span>{value}</span>
        <button type="button" aria-label={`Remove ${value}`} onclick={() => remove(value)}>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M17 7 7 17M7 7l10 10" /></svg>
        </button>
      </span>
    {/each}
    <input
      bind:this={inputEl}
      id={fieldId}
      type="text"
      inputmode="email"
      autocomplete="off"
      autocapitalize="none"
      spellcheck="false"
      role="combobox"
      aria-autocomplete="list"
      aria-expanded={suggestions.length > 0}
      aria-controls={`${fieldId}-list`}
      aria-activedescendant={active >= 0 ? `${fieldId}-opt-${active}` : undefined}
      bind:value={text}
      oninput={() => (dismissed = false)}
      onkeydown={onKeydown}
      onblur={() => {
        if (text.trim()) commit(text)
      }}
    />
  </div>
  {#if suggestions.length > 0}
    <ul class="suggestions" id={`${fieldId}-list`} role="listbox" aria-label={`${label} suggestions`}>
      {#each suggestions as contact, index (contact.email)}
        <li
          id={`${fieldId}-opt-${index}`}
          role="option"
          aria-selected={index === active}
          class:active={index === active}
          onmousedown={(event) => {
            event.preventDefault()
            choose(contact)
          }}
        >
          <strong>{contact.name}</strong>
          <span>{contact.email}</span>
        </li>
      {/each}
    </ul>
  {/if}
</div>
