import { describe, expect, it, vi } from 'vitest'
import { plainTextToHtml, serializeComposerHtml } from '../src/lib/composeHtml'
import { DraftManager, type DraftDeps } from '../src/lib/drafts.svelte'
import { JmapClient } from '../src/lib/jmap'
import { NoticeCenter } from '../src/lib/notices.svelte'
import { MailNotifier, MAX_NOTICES_PER_BATCH, type NotifyDeps, type NotifyPermission } from '../src/lib/notify'
import {
  BLOCK_ENTRY_ERROR,
  DATE_FORMAT_ERROR,
  blockedLabel,
  blockedNotice,
  cleanBlockEntry,
  cleanVacation,
  foreignActiveScript,
  ruleFromServer,
  ruleToServer,
  vacationInput,
} from '../src/lib/serverSettings'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { SealedDraft } from '../src/lib/mime'
import type { MailMessage } from '../src/lib/types'
import { FakeServer, JMAP } from './support/liveServer'

const base = { enabled: true, subject: 'Away', text: 'Back on Monday.', from: '', to: '' }

describe('auto reply input', () => {
  it('refuses a last day before the first day, an empty reply, bad dates and control characters', () => {
    expect(() => cleanVacation({ ...base, from: '2026-12-20', to: '2026-12-19' })).toThrow('The last day is before the first day.')
    expect(() => cleanVacation({ ...base, text: '   ' })).toThrow('Write the reply people get.')
    expect(() => cleanVacation({ ...base, from: '2026-02-30' })).toThrow(DATE_FORMAT_ERROR)
    expect(() => cleanVacation({ ...base, to: 'next week' })).toThrow(DATE_FORMAT_ERROR)
    expect(() => cleanVacation({ ...base, subject: 'Away\r\nBcc: someone@example.test' })).toThrow('The subject contains characters that cannot be sent.')
    expect(() => cleanVacation({ ...base, text: 'Back \u0007 soon' })).toThrow('The reply contains characters that cannot be sent.')
    expect(() => cleanVacation({ ...base, text: 'Back \u202e soon' })).toThrow('The reply contains characters that cannot be sent.')
    expect(() => cleanVacation({ ...base, enabled: false, text: '' })).not.toThrow()
  })

  it('keeps line breaks and turns days into the whole local days', () => {
    const patch = cleanVacation({ ...base, text: 'Back on Monday.\r\nThanks', from: '2026-12-20', to: '2026-12-22' })
    expect(patch.textBody).toBe('Back on Monday.\nThanks')
    expect(patch.fromDate).toBe(new Date(2026, 11, 20).toISOString().replace('.000Z', 'Z'))
    expect(patch.toDate).toBe(new Date(2026, 11, 23).toISOString().replace('.000Z', 'Z'))
    expect(vacationInput({ ...patch })).toEqual({ enabled: true, subject: 'Away', text: 'Back on Monday.\nThanks', from: '2026-12-20', to: '2026-12-22' })
  })
})

describe('filter rules', () => {
  it('sends the matched text as one value and nothing else', () => {
    const hostile = 'x" { discard; } if true { redirect "evil@example.test'
    const json = ruleToServer({ field: 'subject', match: 'contains', value: ` ${hostile} `, action: { kind: 'move', folderId: 'mb-pr' } }, 2, ['mb-pr'])
    expect(json.conditions).toEqual({ matchAll: { '0': { '@type': 'Subject', operator: 'contains', values: { [hostile]: true } } } })
    expect(json.actions).toEqual({ moveTo: { 'mb-pr': true } })
    expect(json.position).toBe(2)
    expect(Object.keys(json).sort()).toEqual(['actions', 'conditions', 'isEnabled', 'name', 'position'])
    expect(ruleToServer({ field: 'from', match: 'is', value: 'a\\b@example.test', action: { kind: 'star' } }, 0, []).actions).toEqual({ addKeywords: { $flagged: true } })
  })

  it('refuses line breaks, empty text, long text and unknown folders', () => {
    const input = { field: 'subject' as const, match: 'contains' as const, action: { kind: 'read' as const } }
    expect(() => ruleToServer({ ...input, value: 'a\nrequire "x";' }, 0, [])).toThrow('The text to match contains characters that cannot be used.')
    expect(() => ruleToServer({ ...input, value: '  ' }, 0, [])).toThrow('Enter what to match.')
    expect(() => ruleToServer({ ...input, value: 'a'.repeat(201) }, 0, [])).toThrow('Use up to 200 characters.')
    expect(() => ruleToServer({ ...input, value: 'ok', action: { kind: 'move', folderId: 'gone' } }, 0, ['mb-pr'])).toThrow('Choose a folder.')
  })

  it('reads its own rules back and shows other rules by name only', () => {
    const mine = { ...ruleToServer({ field: 'to', match: 'contains', value: 'team', action: { kind: 'read' } }, 0, []), id: 'r1', isEnabled: false }
    expect(ruleFromServer(mine)).toEqual({ simple: { id: 'r1', enabled: false, field: 'to', match: 'contains', value: 'team', action: { kind: 'read' } } })
    const forwarding = { ...mine, actions: { redirect: { addresses: { 'x@example.test': true } } } }
    expect(ruleFromServer(forwarding)).toEqual({ other: { id: 'r1', enabled: false, name: 'To contains team' } })
    expect(ruleFromServer({ ...mine, name: 'Bad\u202ename' })).toEqual({ simple: expect.objectContaining({ id: 'r1' }) })
    expect(ruleFromServer({ ...forwarding, name: 'Bad\u202ename' })).toEqual({ other: { id: 'r1', enabled: false, name: 'Rule' } })
    expect(ruleFromServer({ name: 'no id' })).toBeNull()
  })
})

describe('blocked senders', () => {
  it('keeps addresses and turns domains into the @domain form', () => {
    expect(cleanBlockEntry(' Kai@Example.Test ')).toBe('kai@example.test')
    expect(cleanBlockEntry('<kai@example.test>')).toBe('kai@example.test')
    expect(cleanBlockEntry('Example.Test')).toBe('@example.test')
    expect(cleanBlockEntry('@sub.example.test')).toBe('@sub.example.test')
    expect(blockedLabel('@example.test')).toBe('Everyone at example.test')
    expect(blockedNotice('@example.test')).toBe('Mail from example.test now goes to Junk.')
    expect(blockedNotice('kai@example.test')).toBe('Mail from kai@example.test now goes to Junk.')
    for (const bad of ['', 'not a domain', 'kai@', '@', 'kai@example', 'a"b@example.test', 'kai@example.test\r\nx', '-bad.example.test']) {
      expect(() => cleanBlockEntry(bad)).toThrow(BLOCK_ENTRY_ERROR)
    }
  })
})

describe('scripts from other apps', () => {
  it('names an active script that is not the managed one', () => {
    expect(foreignActiveScript([{ name: 'managed', isActive: true }, { name: 'old', isActive: false }])).toBeNull()
    expect(foreignActiveScript([])).toBeNull()
    expect(foreignActiveScript([{ name: 'managed', isActive: false }, { name: 'Thunderbird filters', isActive: true }])).toBe('Thunderbird filters')
    expect(foreignActiveScript([{ name: 'x\u202eevil', isActive: true }])).toBe('another app')
  })
})

describe('settings requests', () => {
  it('asks for the Sieve, vacation and engine capabilities and checks entries before any request', async () => {
    const server = new FakeServer()
    server.rules = [{ ...ruleToServer({ field: 'from', match: 'contains', value: 'news', action: { kind: 'read' } }, 0, []), id: 'r9' }]
    server.scripts = [{ id: 'sc-1', name: 'Thunderbird filters', isActive: true }]
    const client = new JmapClient(JMAP, 'fictional-token', server.fetch)
    const snapshot = await client.getServerSettings()
    expect(snapshot.foreignScript).toBe('Thunderbird filters')
    expect(snapshot.rules).toHaveLength(1)
    expect(server.settingsUsing[0]).toEqual(expect.arrayContaining(['urn:ietf:params:jmap:sieve', 'urn:ietf:params:jmap:vacationresponse', 'urn:stalwart:jmap']))
    const before = server.calls.length
    await expect(client.blockSender('not a domain')).rejects.toThrow(BLOCK_ENTRY_ERROR)
    expect(server.calls.length).toBe(before)
    await client.blockSender('Spam.Example.Test')
    expect(server.blocked).toEqual([{ id: expect.any(String), address: '@spam.example.test' }])
  })
})

function newMail(id: string, patch: Partial<MailMessage> = {}): MailMessage {
  return {
    id,
    mailbox: 'inbox',
    mailboxIds: ['mb-in'],
    unread: true,
    from: { name: 'Lena Fictional', email: 'lena@example.test' },
    to: [{ name: 'Mira', email: 'mira@mail.example.test' }],
    receivedAt: new Date(2026, 11, 12, 12, 5).toISOString(),
    subject: 'Trip plans',
    preview: 'secret preview words',
    textBody: 'secret body words',
    security: { encrypted: false, decrypted: true, signed: false, verified: false },
    ...patch,
  }
}

function notifyDeps(state: { permission: NotifyPermission; lockHeld?: { value: boolean }; attention?: boolean; now?: number }) {
  const shown: Array<{ title: string; body: string; tag: string }> = []
  const locks: string[] = []
  const request = vi.fn(async () => state.permission)
  const deps: NotifyDeps = {
    permission: () => state.permission,
    request,
    show: (title, options) => shown.push({ title, ...options }),
    lead: (name, onLead) => {
      locks.push(name)
      if (!state.lockHeld) {
        onLead()
        return () => undefined
      }
      if (state.lockHeld.value) return () => undefined
      state.lockHeld.value = true
      onLead()
      return () => {
        if (state.lockHeld) state.lockHeld.value = false
      }
    },
    attention: () => state.attention ?? false,
    now: () => state.now ?? new Date(2026, 11, 12, 12, 0).getTime(),
  }
  return { deps, shown, request, locks }
}

describe('new mail alerts', () => {
  it('never asks again once alerts are denied, and asks once when the choice is open', async () => {
    const denied = notifyDeps({ permission: 'denied' })
    expect(await new MailNotifier(denied.deps).enable()).toBe('denied')
    expect(denied.request).not.toHaveBeenCalled()
    const open = { permission: 'default' as NotifyPermission }
    const asked = notifyDeps(open)
    open.permission = 'default'
    await new MailNotifier(asked.deps).enable()
    expect(asked.request).toHaveBeenCalledTimes(1)
  })

  it('shows sender and subject for new Inbox mail only', () => {
    const { deps, shown } = notifyDeps({ permission: 'granted' })
    const notifier = new MailNotifier(deps)
    notifier.start('mira@mail.example.test', [])
    const count = notifier.consider(
      [
        newMail('n1'),
        newMail('j1', { mailboxIds: ['mb-junk'], mailbox: 'junk' }),
        newMail('o1', { receivedAt: new Date(2026, 11, 12, 11, 0).toISOString() }),
        newMail('r1', { unread: false }),
        newMail('d1', { draft: true }),
      ],
      'mb-in',
      true,
    )
    expect(count).toBe(1)
    expect(shown).toEqual([{ title: 'Lena Fictional', body: 'Trip plans', tag: 'sesame-mail-n1' }])
    expect(JSON.stringify(shown)).not.toContain('secret')
    expect(notifier.consider([newMail('n1')], 'mb-in', true)).toBe(0)
  })

  it('says that a message is encrypted when its subject is hidden', () => {
    const { deps, shown } = notifyDeps({ permission: 'granted' })
    const notifier = new MailNotifier(deps)
    notifier.start('mira@mail.example.test', [])
    notifier.consider([newMail('n1', { subject: '[...]' })], 'mb-in', true)
    expect(shown).toEqual([{ title: 'Lena Fictional', body: 'Encrypted message', tag: 'sesame-mail-n1' }])
  })

  it('stays quiet when turned off, not granted, or before it starts', () => {
    const granted = notifyDeps({ permission: 'granted' })
    const off = new MailNotifier(granted.deps)
    expect(off.consider([newMail('a')], 'mb-in', true)).toBe(0)
    off.start('mira@mail.example.test', [])
    expect(off.consider([newMail('b')], 'mb-in', false)).toBe(0)
    const blocked = notifyDeps({ permission: 'denied' })
    const denied = new MailNotifier(blocked.deps)
    denied.start('mira@mail.example.test', [])
    expect(denied.consider([newMail('c')], 'mb-in', true)).toBe(0)
    expect(granted.shown).toEqual([])
    expect(blocked.shown).toEqual([])
  })

  it('lets one tab show each message and sums up large batches', () => {
    const lockHeld = { value: false }
    const first = notifyDeps({ permission: 'granted', lockHeld })
    const second = notifyDeps({ permission: 'granted', lockHeld })
    const tabA = new MailNotifier(first.deps)
    const tabB = new MailNotifier(second.deps)
    tabA.start('mira@mail.example.test', [])
    tabB.start('mira@mail.example.test', [])
    const batch = Array.from({ length: 6 }, (_, i) => newMail(`m${i}`, { subject: `Line\u2028${i}` }))
    tabA.consider(batch, 'mb-in', true)
    tabB.consider(batch, 'mb-in', true)
    expect(first.shown).toHaveLength(MAX_NOTICES_PER_BATCH + 1)
    expect(first.shown.at(-1)).toEqual({ title: 'Sesame Mail', body: '3 more new messages', tag: 'sesame-mail-more' })
    expect(first.shown[0].body).toBe('Line 0')
    expect(second.shown).toEqual([])
    tabA.stop()
    tabB.stop()
    tabB.start('mira@mail.example.test', [])
    tabB.consider([newMail('later', { receivedAt: new Date(2026, 11, 12, 12, 30).toISOString() })], 'mb-in', true)
    expect(second.shown).toHaveLength(1)
  })

  it('stays quiet while the tab has focus', () => {
    const watched = notifyDeps({ permission: 'granted', attention: true })
    const notifier = new MailNotifier(watched.deps)
    notifier.start('mira@mail.example.test', [])
    expect(notifier.consider([newMail('seen')], 'mb-in', true)).toBe(0)
    expect(watched.shown).toEqual([])
  })

  it('measures new mail against server times, not the local clock', () => {
    const fast = notifyDeps({ permission: 'granted', now: new Date(2026, 11, 12, 12, 30).getTime() })
    const notifier = new MailNotifier(fast.deps)
    notifier.start('mira@mail.example.test', [newMail('old', { receivedAt: new Date(2026, 11, 12, 12, 10).toISOString() })])
    const count = notifier.consider(
      [
        newMail('old', { receivedAt: new Date(2026, 11, 12, 12, 10).toISOString() }),
        newMail('older', { receivedAt: new Date(2026, 11, 12, 9, 0).toISOString() }),
        newMail('arrived', { receivedAt: new Date(2026, 11, 12, 12, 20).toISOString() }),
      ],
      'mb-in',
      true,
    )
    expect(count).toBe(1)
    expect(fast.shown.map((item) => item.tag)).toEqual(['sesame-mail-arrived'])
  })

  it('keeps a separate alert tab for each account', () => {
    const lockHeld = { value: false }
    const first = notifyDeps({ permission: 'granted' })
    const second = notifyDeps({ permission: 'granted', lockHeld })
    new MailNotifier(first.deps).start('Mira@mail.example.test', [])
    new MailNotifier(second.deps).start('lena@mail.example.test', [])
    expect(first.locks).toEqual(['sesame-mail-notifier:mira@mail.example.test'])
    expect(second.locks).toEqual(['sesame-mail-notifier:lena@mail.example.test'])
  })

  it('ignores a lock granted after the tab stopped', () => {
    let grant: (() => void) | null = null
    const shown: string[] = []
    const notifier = new MailNotifier({
      permission: () => 'granted',
      request: async () => 'granted',
      show: (_title, options) => shown.push(options.tag),
      lead: (_name, onLead) => {
        grant = onLead
        return () => undefined
      },
      attention: () => false,
      now: () => new Date(2026, 11, 12, 12, 0).getTime(),
    })
    notifier.start('mira@mail.example.test', [])
    const stale = grant as (() => void) | null
    notifier.stop()
    notifier.start('mira@mail.example.test', [])
    stale?.()
    expect(notifier.consider([newMail('late')], 'mb-in', true)).toBe(0)
    expect(shown).toEqual([])
  })
})

describe('signature per address', () => {
  function manager(signatures: Record<string, string>) {
    const deps: DraftDeps = {
      client: () => null,
      mailboxIds: () => ({ inbox: 'mb-in', sent: 'mb-sent', drafts: 'mb-drafts', archive: 'mb-arch', trash: 'mb-trash' }),
      displayName: (from) => (from.startsWith('work') ? 'Mira at Work' : 'Mira'),
      signature: (from) => signatures[from] ?? null,
      defaultFrom: () => 'mira@mail.example.test',
      undoSeconds: () => 10,
      canHold: () => true,
      composeExpanded: () => false,
      notices: new NoticeCenter(),
      guard: new SessionGuard(),
      local: { upsertDraft: vi.fn(), remove: vi.fn(), addSent: vi.fn() },
      afterSend: vi.fn(async () => undefined),
    }
    return new DraftManager(deps)
  }

  it('starts with the signature of the From address and swaps it when From changes', () => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Mira\nTeam lead' })
    const draft = drafts.openNew()
    expect(draft.html).toContain('<p>-- <br>Mira</p>')
    drafts.update(draft.key, { html: `<p>Hello</p>${draft.html}` })
    const key = drafts.find(draft.key)!.editorKey
    drafts.update(draft.key, { from: 'work@mail.example.test' })
    const after = drafts.find(draft.key)!
    expect(after.html).toBe('<p>Hello</p><p><br></p><p>-- <br>Mira<br>Team lead</p>')
    expect(after.editorKey).toBe(key + 1)
    expect(drafts.outgoing(after).from).toEqual({ name: 'Mira at Work', email: 'work@mail.example.test' })
    drafts.update(draft.key, { from: 'other@mail.example.test' })
    expect(drafts.find(draft.key)!.html).toBe('<p>Hello</p><p><br></p>')
  })

  it('uses the signature of the address a reply is sent from', () => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' })
    const reply = drafts.openReply(
      { id: 'r1', mailbox: 'inbox', unread: false, from: { name: 'Kai', email: 'kai@example.test' }, to: [], receivedAt: new Date(2026, 11, 1).toISOString(), subject: 'Plans', preview: '', textBody: 'Hi', security: { encrypted: false, decrypted: true, signed: false, verified: false } },
      'work@mail.example.test',
    )
    expect(reply.html).toContain('<p>-- <br>Work</p>')
    expect(reply.html).not.toContain('Mira')
  })

  it.each(['Hi\n\n--\nMira, edited', 'A line ending in --\nMira', 'Hi\n\n-- \nMira, edited'])('preserves written text on a sender change: %s', (plainText) => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' })
    const draft = drafts.openNew()
    drafts.update(draft.key, { plain: true, plainText })
    drafts.update(draft.key, { from: 'work@mail.example.test' })
    expect(drafts.outgoing(drafts.find(draft.key)!).text).toBe(plainText)
  })

  const signed = "Mira's <team>\nLead & friends"
  const shown = 'Mira&#39;s &lt;team&gt;'
  it.each([
    ['its own paragraph', `<p>Hello</p><p>-- <br>${shown}<br>Lead &amp; friends</p>`],
    ['the same paragraph', `<p>Hello<br>-- <br>${shown}<br>Lead &amp; friends</p>`],
    ['one block per line', `<div>Hello</div><div>--</div><div>${shown}</div><div>Lead &amp; friends</div>`],
    ['an empty bold line after it', `<p>Hello</p><p>--<br>${shown}<br>Lead &amp; friends</p><p><strong><br></strong></p>`],
    ['bold text', `<p>Hello</p><p><strong>-- <br>${shown}</strong><br>Lead\u00a0&amp; friends</p>`],
    ['a blank line inside it', `<p>Hello</p><p>-- <br>${shown}</p><p><br></p><p>Lead &amp; friends</p>`],
    ['a postscript after it', `<p>Hello</p><p>-- <br>${shown}<br>Lead &amp; friends</p><p>PS Bring a coat</p>`],
    ['a postscript in the same paragraph', `<p>Hello<br>-- <br>${shown}<br>Lead &amp; friends<br>PS Bring a coat</p>`],
    ['a quoted reply after it', `<p>Hello</p><p>-- <br>${shown}<br>Lead &amp; friends</p><blockquote><p>Quoted note</p></blockquote>`],
  ])('replaces the signature in rich text with %s', (_, html) => {
    const before = serializeComposerHtml(html).text
    for (const next of ['Work', '']) {
      const drafts = manager({ 'mira@mail.example.test': signed, 'work@mail.example.test': next })
      const { key } = drafts.openNew()
      drafts.update(key, { html })
      drafts.update(key, { from: 'work@mail.example.test' })
      const { text } = drafts.outgoing(drafts.find(key)!)
      expect(text).toMatch(/^Hello$/m)
      expect(text).not.toMatch(/Mira|friends/)
      expect(text.match(/^--$/gm) ?? []).toHaveLength(next ? 1 : 0)
      const written = (value: string) => value.split('\n').filter((line) => line && !['--', 'Work', "Mira's <team>", 'Lead & friends'].includes(line.replaceAll('\u00a0', ' ')))
      expect(written(text)).toEqual(written(before))
      if (!next) continue
      const lines = text.split('\n').filter(Boolean)
      expect(lines.slice(0, 3)).toEqual(['Hello', '--', 'Work'])
      drafts.update(key, { from: 'mira@mail.example.test' })
      expect(drafts.outgoing(drafts.find(key)!).text.split('\n').filter(Boolean).slice(0, 4)).toEqual(['Hello', '--', ...signed.split('\n')])
    }
  })

  it.each([
    ['Hello\n\n-- \nMira\n\nPS Bring a coat', 'Hello\n\n-- \nWork\n\nPS Bring a coat'],
    ['Hello\n--\nMira  \n\n', 'Hello\n-- \nWork'],
    ['Hello\n\n-- \nMira\n\n> -- \n> Mira', 'Hello\n\n-- \nWork\n\n> -- \n> Mira'],
  ])('replaces the signature in plain text: %j', (plainText, expected) => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' })
    const { key } = drafts.openNew()
    drafts.update(key, { plain: true, plainText })
    drafts.update(key, { from: 'work@mail.example.test' })
    expect(drafts.outgoing(drafts.find(key)!).text).toBe(expected)
  })

  it.each([
    '<p>Hello</p><blockquote><p>-- <br>Mira</p></blockquote>',
    '<p>Hello</p><p>A line ending in --<br>Mira</p>',
    '<p>Hello</p><p>-- <br>Mira K</p>',
    '<p>Hello</p><p>Mira</p>',
  ])('keeps rich text that is not the signature: %s', (html) => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' })
    const { key } = drafts.openNew()
    drafts.update(key, { html })
    drafts.update(key, { from: 'work@mail.example.test' })
    expect(drafts.find(key)!.html).toBe(html)
  })

  it.each(['Mira\nNew line', ''])('removes the inserted signature after Settings changes it to %j', (changed) => {
    const signatures: Record<string, string> = { 'mira@mail.example.test': 'Mira\nPersonal', 'work@mail.example.test': '' }
    const drafts = manager(signatures)
    const rich = drafts.openNew()
    drafts.update(rich.key, { html: rich.html.replace('<br>', 'Hello') })
    const plain = drafts.openNew()
    drafts.update(plain.key, { plain: true, plainText: 'Hello\n\n-- \nMira\nPersonal' })
    signatures['mira@mail.example.test'] = changed
    for (const { key } of [rich, plain]) {
      drafts.update(key, { from: 'work@mail.example.test' })
      expect(drafts.outgoing(drafts.find(key)!).text).toBe('Hello')
      drafts.update(key, { from: 'mira@mail.example.test' })
      expect(drafts.outgoing(drafts.find(key)!).text.replace(/-- $/m, '--')).toBe(changed ? `Hello\n\n--\n${changed}` : 'Hello')
    }
  })

  const forwardedText = 'Forwarded message\nFrom: mira@mail.example.test\nSubject: Lunch\n\nLunch at noon\n\n--\nMira'
  const forwardedHtml = '<p>Forwarded message<br>From: mira@mail.example.test<br>Subject: Lunch</p><blockquote><p>Lunch at noon</p><p>-- <br>Mira</p></blockquote>'
  const storedDraft = (body: { textBody: string; htmlBody?: string }): MailMessage => ({
    id: 'd1', mailbox: 'drafts', unread: false, from: { name: '', email: 'mira@mail.example.test' }, to: [], receivedAt: new Date(2026, 11, 1).toISOString(), subject: 'Fwd: Lunch', preview: '', security: { encrypted: false, decrypted: true, signed: false, verified: false }, ...body,
  })

  const openStored = {
    stored: (drafts: DraftManager, textBody: string) => drafts.openExisting(storedDraft({ textBody })),
    encrypted: (drafts: DraftManager, text: string) => drafts.openSealed(storedDraft({ textBody: '' }), {
      headers: { from: 'mira@mail.example.test', to: [], cc: [], bcc: [], subject: 'Fwd: Lunch', quotesEncrypted: false },
      body: { text, html: '', attachments: [] },
    } as unknown as SealedDraft),
  }

  for (const kind of ['stored', 'encrypted'] as const) {
    for (const plain of [false, true]) {
      const reopen = (signatures: Record<string, string>, text: string) => {
        const drafts = manager(signatures)
        const { key, html } = openStored[kind](drafts, text)
        if (plain) drafts.update(key, { plain, plainText: serializeComposerHtml(html).text })
        return { drafts, key, text: () => drafts.outgoing(drafts.find(key)!).text.replace(/-- $/gm, '--') }
      }

      it.each(['Mira New', ''])(`removes the old signature of a reopened ${kind} draft with plain ${plain} after Settings changes it to %j`, (changed) => {
        const signatures: Record<string, string> = { 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' }
        const draft = reopen(signatures, 'Hi\n\n--\nMira')
        signatures['mira@mail.example.test'] = changed
        draft.drafts.update(draft.key, { from: 'none@mail.example.test' })
        expect(draft.text()).toBe('Hi')
        draft.drafts.update(draft.key, { from: 'work@mail.example.test' })
        expect(draft.text()).toBe('Hi\n\n--\nWork')
      })

      it(`keeps an edited or removed signature of a reopened ${kind} draft with plain ${plain}`, () => {
        for (const body of ['Hi\n\n--\nMira, edited', 'Hi']) {
          for (const route of [['none', 'mira'], ['work', 'none', 'work']]) {
            const draft = reopen({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' }, body)
            for (const name of route) draft.drafts.update(draft.key, { from: `${name}@mail.example.test` })
            expect(draft.text()).toBe(body)
          }
        }
      })

      it(`leaves the forwarded mail of a reopened ${kind} draft with plain ${plain} alone`, () => {
        const draft = reopen({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' }, `FYI\n\n--\nMira\n\n${forwardedText}`)
        for (const name of ['none', 'work']) draft.drafts.update(draft.key, { from: `${name}@mail.example.test` })
        expect(draft.text()).toBe(`FYI\n\n--\nWork\n\n${forwardedText}`)
      })
    }
  }

  for (const format of ['text', 'html', 'plain mode'] as const) {
    it.each([
      ['mira', 'none', 'work', 'none'],
      ['none', 'work', 'none', 'mira', 'other'],
      ['work', 'other', 'none', 'mira', 'none'],
    ])(`keeps one matching signature above a reopened forward in ${format}: %s, %s, %s, %s`, (...route) => {
      const signatures: Record<string, string> = { mira: 'Mira', work: 'Work\nTeam', other: 'Other', none: '' }
      const drafts = manager(Object.fromEntries(Object.entries(signatures).map(([name, value]) => [`${name}@mail.example.test`, value])))
      const draft = drafts.openExisting(storedDraft({
        textBody: `FYI\n\n-- \nMira\n\n${forwardedText}`,
        ...(format === 'html' ? { htmlBody: `<p>FYI</p><p>-- <br>Mira</p>${forwardedHtml}` } : {}),
      }))
      if (format === 'plain mode') drafts.update(draft.key, { plain: true, plainText: serializeComposerHtml(draft.html).text })
      const quoted = drafts.outgoing(draft).text.split('Forwarded message')[1]
      for (const name of route) {
        drafts.update(draft.key, { from: `${name}@mail.example.test` })
        const [own, rest] = drafts.outgoing(drafts.find(draft.key)!).text.split('Forwarded message')
        expect(own.split('\n').map((line) => line.trim()).filter(Boolean)).toEqual(['FYI', ...(signatures[name] ? ['--', ...signatures[name].split('\n')] : [])])
        expect(rest).toBe(quoted)
      }
    })
  }

  it.each([false, true])('removes the signature under a pasted forward or a written heading with plain %s', (plain) => {
    for (const above of [forwardedText.replace('Mira', 'Lena'), 'Forwarded message\nSee below']) {
      const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': '' })
      const { key } = drafts.openNew()
      const body = `${above}\n\n--\nMira`
      drafts.update(key, plain ? { plain, plainText: body } : { html: plainTextToHtml(body) })
      drafts.update(key, { from: 'work@mail.example.test' })
      expect(drafts.outgoing(drafts.find(key)!).text).toBe(above)
    }
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': '' })
    const { key } = drafts.openExisting(storedDraft({ textBody: 'Forwarded message\nSee below\n\n--\nMira' }))
    drafts.update(key, { from: 'work@mail.example.test' })
    expect(drafts.outgoing(drafts.find(key)!).text).toBe('Forwarded message\nSee below')
  })

  it.each([false, true])('changes only the writer signature above a pasted forward with plain %s', (plain) => {
    for (const [name, signature] of [['work', '\n\n--\nWork'], ['none', '']]) {
      const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' })
      const { key } = drafts.openNew()
      const body = `See below\n\n--\nMira\n\n${forwardedText}`
      drafts.update(key, plain ? { plain, plainText: body } : { html: plainTextToHtml(body) })
      drafts.update(key, { from: `${name}@mail.example.test` })
      expect(drafts.outgoing(drafts.find(key)!).text.replace(/-- $/gm, '--').replace(/\n{3,}/g, '\n\n')).toBe(`See below${signature}\n\n${forwardedText}`)
    }
  })

  it.each(['stored', 'encrypted'] as const)('adds the chosen signature to a reopened %s draft that had none after Settings adds one', (kind) => {
    const signatures: Record<string, string> = { 'mira@mail.example.test': '', 'work@mail.example.test': 'Work' }
    const drafts = manager(signatures)
    const { key } = openStored[kind](drafts, 'Hello')
    signatures['mira@mail.example.test'] = 'Mira'
    drafts.update(key, { from: 'work@mail.example.test' })
    expect(drafts.outgoing(drafts.find(key)!).text).toBe('Hello\n\n--\nWork')
  })

  it.each([false, true])('adds no second signature after an edited one with plain %s', (plain) => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': '' })
    const { key } = drafts.openNew()
    const body = 'Hi\n\n--\nMira, edited'
    drafts.update(key, plain ? { plain, plainText: body } : { html: plainTextToHtml(body) })
    drafts.update(key, { from: 'work@mail.example.test' })
    drafts.update(key, { from: 'mira@mail.example.test' })
    expect(drafts.outgoing(drafts.find(key)!).text).toBe(body)
  })

  it('adds no second signature to an edited draft reopened before the addresses load', () => {
    const signatures: Record<string, string> = {}
    const drafts = manager(signatures)
    const { key } = drafts.openExisting(storedDraft({ textBody: 'Hi\n\n--\nMira, edited' }))
    signatures['mira@mail.example.test'] = 'Mira'
    for (const name of ['none', 'mira']) drafts.update(key, { from: `${name}@mail.example.test` })
    expect(drafts.outgoing(drafts.find(key)!).text).toBe('Hi\n\n--\nMira, edited')
  })

  it('removes the signature of a draft reopened before the addresses load', () => {
    const signatures: Record<string, string> = {}
    const drafts = manager(signatures)
    const { key } = drafts.openExisting(storedDraft({ textBody: 'Hi\n\n--\nMira' }))
    signatures['mira@mail.example.test'] = 'Mira'
    drafts.update(key, { from: 'work@mail.example.test' })
    expect(drafts.outgoing(drafts.find(key)!).text).toBe('Hi')
  })

  it('leaves a signature the user edited alone', () => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' })
    const draft = drafts.openNew()
    drafts.update(draft.key, { html: '<p>Hi</p><p>-- <br>Mira, edited</p>' })
    drafts.update(draft.key, { from: 'work@mail.example.test' })
    expect(drafts.find(draft.key)!.html).toBe('<p>Hi</p><p>-- <br>Mira, edited</p>')
  })
})
