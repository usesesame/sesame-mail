import { describe, expect, it, vi } from 'vitest'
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
      signature: (from) => signatures[from] ?? '',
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
    expect(draft.html).toContain('<p data-signature>-- <br>Mira</p>')
    drafts.update(draft.key, { html: `<p>Hello</p>${draft.html}` })
    const key = drafts.find(draft.key)!.editorKey
    drafts.update(draft.key, { from: 'work@mail.example.test' })
    const after = drafts.find(draft.key)!
    expect(after.html).toBe('<p>Hello</p><p><br></p><p data-signature>-- <br>Mira<br>Team lead</p>')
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
    expect(reply.html).toContain('<p data-signature>-- <br>Work</p>')
    expect(reply.html).not.toContain('Mira')
  })

  it('leaves a signature the user edited alone', () => {
    const drafts = manager({ 'mira@mail.example.test': 'Mira', 'work@mail.example.test': 'Work' })
    const draft = drafts.openNew()
    drafts.update(draft.key, { html: '<p>Hi</p><p data-signature>-- <br>Mira, edited</p>' })
    drafts.update(draft.key, { from: 'work@mail.example.test' })
    expect(drafts.find(draft.key)!.html).toBe('<p>Hi</p><p data-signature>-- <br>Mira, edited</p>')
  })
})
