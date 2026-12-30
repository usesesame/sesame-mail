<script lang="ts">
  import { onMount } from 'svelte'
  import Dialog from './Dialog.svelte'
  import Select from './Select.svelte'
  import type { JmapClient } from '../jmap'
  import type { NoticeCenter } from '../notices.svelte'
  import type { SessionGuard } from '../sessionGuard'
  import {
    MAX_BLOCKED_SENDERS,
    MAX_RULE_VALUE,
    MAX_RULES,
    MAX_VACATION_SUBJECT,
    MAX_VACATION_TEXT,
    blockedLabel,
    blockedNotice,
    cleanBlockEntry,
    cleanVacation,
    describeRule,
    ruleToServer,
    vacationInput,
    type RuleAction,
    type RuleField,
    type RuleMatch,
    type ServerRule,
    type VacationInput,
  } from '../serverSettings'

  const {
    client,
    folders,
    notices,
    guard,
  }: {
    client: JmapClient | null
    folders: ReadonlyArray<{ id: string; name: string }>
    notices: NoticeCenter
    guard: SessionGuard
  } = $props()

  let loading = $state(true)
  let loadError = $state('')
  let vacation = $state<VacationInput>(vacationInput(null))
  let rules = $state<ServerRule[]>([])
  let blocked = $state<Array<{ id: string; address: string }>>([])
  let foreignScript = $state<string | null>(null)
  let pending = $state<{ run: () => Promise<void> } | null>(null)
  let busy = $state(false)
  let vacationError = $state('')
  let ruleError = $state('')
  let blockError = $state('')
  let ruleField = $state<RuleField>('from')
  let ruleMatch = $state<RuleMatch>('contains')
  let ruleValue = $state('')
  let ruleAction = $state<RuleAction['kind']>('move')
  let ruleFolder = $state('')
  let blockEntry = $state('')

  const FIELD_OPTIONS: Array<{ value: RuleField; label: string }> = [
    { value: 'from', label: 'From' },
    { value: 'to', label: 'To' },
    { value: 'subject', label: 'Subject' },
  ]
  const MATCH_OPTIONS: Array<{ value: RuleMatch; label: string }> = [
    { value: 'contains', label: 'contains' },
    { value: 'is', label: 'is' },
  ]
  const ACTION_OPTIONS: Array<{ value: RuleAction['kind']; label: string }> = [
    { value: 'move', label: 'Move to' },
    { value: 'read', label: 'Mark as read' },
    { value: 'star', label: 'Star' },
  ]

  const folderName = (id: string): string => folders.find((folder) => folder.id === id)?.name ?? 'a deleted folder'

  onMount(() => {
    void load()
  })

  async function load(): Promise<void> {
    if (!client) {
      loading = false
      return
    }
    const gen = guard.snapshot()
    loading = true
    try {
      const snapshot = await client.getServerSettings()
      if (!guard.isCurrent(gen)) return
      vacation = vacationInput(snapshot.vacation)
      rules = snapshot.rules
      blocked = snapshot.blocked
      foreignScript = snapshot.foreignScript
      loadError = ''
    } catch {
      if (guard.isCurrent(gen)) loadError = 'Rules could not be loaded from the server.'
    } finally {
      if (guard.isCurrent(gen)) loading = false
    }
  }

  function guarded(run: () => Promise<void>): void {
    if (foreignScript) {
      pending = { run }
      return
    }
    void run()
  }

  async function confirmReplace(): Promise<void> {
    const job = pending
    pending = null
    if (!job) return
    await job.run()
  }

  async function step(run: () => Promise<void>, fail: (message: string) => void): Promise<boolean> {
    const gen = guard.snapshot()
    busy = true
    try {
      await run()
      return guard.isCurrent(gen)
    } catch (err) {
      if (guard.isCurrent(gen)) fail(err instanceof Error ? err.message : 'Could not save.')
      return false
    } finally {
      busy = false
    }
  }

  function saveVacation(event: SubmitEvent): void {
    event.preventDefault()
    vacationError = ''
    let patch: ReturnType<typeof cleanVacation>
    try {
      patch = cleanVacation(vacation)
    } catch (err) {
      vacationError = err instanceof Error ? err.message : 'Could not save.'
      return
    }
    if (!client) return
    guarded(async () => {
      if (await step(() => client.setVacation(patch), (message) => (vacationError = message))) {
        notices.show(patch.isEnabled ? 'Auto reply is on.' : 'Auto reply is off.')
        void load()
      }
    })
  }

  function addRule(event: SubmitEvent): void {
    event.preventDefault()
    ruleError = ''
    if (rules.length >= MAX_RULES) {
      ruleError = `You can have up to ${MAX_RULES} filters.`
      return
    }
    const action: RuleAction = ruleAction === 'move' ? { kind: 'move', folderId: ruleFolder } : { kind: ruleAction }
    let json: ReturnType<typeof ruleToServer>
    try {
      json = ruleToServer({ field: ruleField, match: ruleMatch, value: ruleValue, action }, rules.length, folders.map((folder) => folder.id))
    } catch (err) {
      ruleError = err instanceof Error ? err.message : 'Could not save.'
      return
    }
    if (!client) return
    guarded(async () => {
      if (await step(() => client.createRule(json).then(() => undefined), (message) => (ruleError = message))) {
        ruleValue = ''
        notices.show('Filter added.')
        void load()
      }
    })
  }

  function ruleId(rule: ServerRule): string {
    return 'simple' in rule ? rule.simple.id : rule.other.id
  }

  function ruleEnabled(rule: ServerRule): boolean {
    return 'simple' in rule ? rule.simple.enabled : rule.other.enabled
  }

  function toggleRule(rule: ServerRule): void {
    if (!client) return
    const next = !ruleEnabled(rule)
    guarded(async () => {
      if (await step(() => client.setRuleEnabled(ruleId(rule), next), (message) => (ruleError = message))) void load()
    })
  }

  function deleteRule(rule: ServerRule): void {
    if (!client) return
    guarded(async () => {
      if (await step(() => client.destroyRule(ruleId(rule)), (message) => (ruleError = message))) {
        notices.show('Filter deleted.')
        void load()
      }
    })
  }

  function addBlock(event: SubmitEvent): void {
    event.preventDefault()
    blockError = ''
    if (blocked.length >= MAX_BLOCKED_SENDERS) {
      blockError = `You can block up to ${MAX_BLOCKED_SENDERS} senders.`
      return
    }
    let entry: string
    try {
      entry = cleanBlockEntry(blockEntry)
    } catch (err) {
      blockError = err instanceof Error ? err.message : 'Could not block.'
      return
    }
    if (blocked.some((item) => item.address.toLowerCase() === entry)) {
      blockError = 'That sender is already blocked.'
      return
    }
    if (!client) return
    guarded(async () => {
      if (await step(() => client.blockSender(entry).then(() => undefined), (message) => (blockError = message))) {
        blockEntry = ''
        notices.show(blockedNotice(entry))
        void load()
      }
    })
  }

  function unblock(id: string): void {
    if (!client) return
    guarded(async () => {
      if (await step(() => client.unblockSender(id), (message) => (blockError = message))) {
        notices.show('Sender unblocked.')
        void load()
      }
    })
  }
</script>

{#if !client}
  <p class="row-note">Sign in to set rules.</p>
{:else if loading}
  <p class="row-note" role="status">Loading...</p>
{:else if loadError}
  <p class="form-error" role="alert">{loadError}</p>
{:else}
  {#if foreignScript}
    <p class="row-note rules-note" role="status">Filters from {foreignScript} are on. Saving here replaces them.</p>
  {/if}

  <h3 class="section-label">Auto reply</h3>
  <div class="surface-list">
    <form class="stacked-form" aria-label="Auto reply" onsubmit={saveVacation}>
      <div class="rules-switch-row">
        <div class="row-title" id="vacation-on">Answer people who write to you</div>
        <button
          type="button"
          class="switch"
          class:on={vacation.enabled}
          role="switch"
          aria-checked={vacation.enabled}
          aria-labelledby="vacation-on"
          onclick={() => (vacation.enabled = !vacation.enabled)}
        ></button>
      </div>
      <label class="field">
        <span>Subject</span>
        <input type="text" bind:value={vacation.subject} maxlength={MAX_VACATION_SUBJECT} />
      </label>
      <label class="field">
        <span>Reply</span>
        <textarea rows={4} bind:value={vacation.text} maxlength={MAX_VACATION_TEXT}></textarea>
      </label>
      <div class="rules-dates">
        <label class="field">
          <span>First day</span>
          <input type="date" bind:value={vacation.from} />
        </label>
        <label class="field">
          <span>Last day</span>
          <input type="date" bind:value={vacation.to} />
        </label>
      </div>
      {#if vacationError}
        <p class="form-error" role="alert">{vacationError}</p>
      {/if}
      <div class="form-actions">
        <button type="submit" class="primary-button" disabled={busy}>Save</button>
      </div>
    </form>
  </div>

  <h3 class="section-label">Filters</h3>
  <div class="surface-list">
    {#each rules as rule (ruleId(rule))}
      {@const text = 'simple' in rule ? describeRule(rule.simple, folderName) : { when: rule.other.name, then: 'Made in another app' }}
      <div class="list-row" data-rule={ruleId(rule)}>
        <div>
          <div class="row-title">{text.when}</div>
          <p class="row-note">{text.then}</p>
        </div>
        <div class="rules-row-actions">
          <button
            type="button"
            class="switch"
            class:on={ruleEnabled(rule)}
            role="switch"
            aria-checked={ruleEnabled(rule)}
            aria-label={`${text.when} on`}
            disabled={busy}
            onclick={() => toggleRule(rule)}
          ></button>
          <button type="button" class="secondary-button" aria-label={`Delete filter ${text.when}`} disabled={busy} onclick={() => deleteRule(rule)}>Delete</button>
        </div>
      </div>
    {:else}
      <div class="list-row"><p class="row-note">No filters yet.</p></div>
    {/each}
    <form class="inline-form rules-form" aria-label="New filter" onsubmit={addRule}>
      <Select label="Match on" options={FIELD_OPTIONS} value={ruleField} onpick={(field) => (ruleField = field)} />
      <Select label="How to match" options={MATCH_OPTIONS} value={ruleMatch} onpick={(match) => (ruleMatch = match)} />
      <input type="text" aria-label="Text to match" bind:value={ruleValue} maxlength={MAX_RULE_VALUE} />
      <Select label="Then" options={ACTION_OPTIONS} value={ruleAction} onpick={(action) => (ruleAction = action)} />
      {#if ruleAction === 'move'}
        <Select label="Folder" options={[{ value: '', label: 'Choose folder' }, ...folders.map(({ id, name }) => ({ value: id, label: name }))]} value={ruleFolder} onpick={(folder) => (ruleFolder = folder)} />
      {/if}
      <button type="submit" class="secondary-button" disabled={busy}>Add filter</button>
      {#if ruleError}
        <p class="form-error" role="alert">{ruleError}</p>
      {/if}
    </form>
  </div>

  <h3 class="section-label">Blocked senders</h3>
  <div class="surface-list">
    {#each blocked as item (item.id)}
      <div class="list-row" data-blocked={item.id}>
        <div class="row-code">{blockedLabel(item.address)}</div>
        <button type="button" class="secondary-button" aria-label={`Unblock ${item.address}`} disabled={busy} onclick={() => unblock(item.id)}>Unblock</button>
      </div>
    {:else}
      <div class="list-row"><p class="row-note">Mail from blocked senders goes to Junk.</p></div>
    {/each}
    <form class="inline-form" aria-label="Block a sender" onsubmit={addBlock}>
      <input type="text" aria-label="Address or domain" placeholder="name@example.org or example.org" bind:value={blockEntry} maxlength={254} />
      <button type="submit" class="secondary-button" disabled={busy}>Block</button>
      {#if blockError}
        <p class="form-error" role="alert">{blockError}</p>
      {/if}
    </form>
  </div>

  {#if pending}
    <Dialog title="Replace filters" onclose={() => (pending = null)}>
      <p class="dialog-text">Filters from {foreignScript} are on. Saving here turns them off and uses the filters and auto reply from Sesame Mail.</p>
      <div class="modal-actions">
        <button type="button" class="secondary-button" onclick={() => (pending = null)}>Cancel</button>
        <button type="button" class="primary-button" onclick={() => void confirmReplace()}>Replace</button>
      </div>
    </Dialog>
  {/if}
{/if}
