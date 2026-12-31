import { describe, expect, it } from 'vitest'
import {
  MAX_RECIPIENTS,
  chunks,
  conversationRows,
  dueToWake,
  folderNameProblem,
  hasFiles,
  junkChange,
  rangeIds,
  replyAllRecipients,
  shortcutFor,
  snoozeChoices,
  wakeKeyword,
  wakeTime,
} from '../src/lib/organise'
import type { MailMessage } from '../src/lib/types'

function message(id: string, overrides: Partial<MailMessage> = {}): MailMessage {
  return {
    id,
    mailbox: 'inbox',
    mailboxIds: ['in'],
    unread: false,
    from: { name: 'Grace', email: 'grace@mail.example.test' },
    to: [{ name: 'Ada', email: 'ada@mail.example.test' }],
    receivedAt: new Date(Date.UTC(2026, 11, 1, 10, Number(id.replace(/\D/g, '') || 0))).toISOString(),
    subject: 'Plans',
    preview: '',
    textBody: '',
    security: { encrypted: false, decrypted: false, signed: false, verified: false },
    ...overrides,
  }
}

const hidden = { trash: 'tr', junk: 'ju' }

describe('mail with files', () => {
  it('counts a saved draft with a file and leaves out pictures inside the text', () => {
    const file = { name: 'notes.txt', size: 12 }
    expect(hasFiles(message('m1', { mailbox: 'drafts', attachments: [file] }))).toBe(true)
    expect(hasFiles(message('m2', { hasAttachment: true }))).toBe(true)
    expect(hasFiles(message('m3', { attachments: [{ name: 'logo.png', size: 12, contentId: 'logo' }] }))).toBe(false)
    expect(hasFiles(message('m4'))).toBe(false)
    expect(hasFiles(message('m6', { decryptedAttachments: [{ id: 'm6:0', name: 'lease.pdf', type: 'application/pdf', size: 12, contentId: 'lease' }] }))).toBe(true)
    expect(conversationRows([message('m5', { attachments: [file] })], 'in', { trash: '', junk: '' })[0].hasAttachment).toBe(true)
  })
})

describe('conversations', () => {
  it('shows one row per conversation and leaves Trash and Junk copies out unless that folder is open', () => {
    const messages = [
      message('m1', { threadId: 't1', unread: true }),
      message('m2', { threadId: 't1', mailboxIds: ['se'] }),
      message('m3', { threadId: 't1', mailboxIds: ['tr'] }),
      message('m4', { threadId: 't2', keywords: ['$flagged'] }),
      message('m5', { threadId: 't3', mailboxIds: ['ju'] }),
      message('m6'),
    ]
    const inbox = conversationRows(messages, 'in', hidden)
    expect(inbox.map((row) => row.key)).toEqual(['m:m6', 't:t2', 't:t1'])
    const thread = inbox.find((row) => row.key === 't:t1')!
    expect(thread.ids).toEqual(['m2', 'm1'])
    expect([thread.count, thread.unread, thread.latest.id]).toEqual([2, 1, 'm1'])
    expect(inbox.find((row) => row.key === 't:t2')!.flagged).toBe(true)
    const trash = conversationRows(messages, 'tr', hidden)
    expect(trash.map((row) => row.key)).toEqual(['t:t1'])
    expect(trash[0].ids).toEqual(['m3', 'm2', 'm1'])
    expect(trash[0].latest.id).toBe('m3')
    expect(conversationRows(messages, 'ju', hidden).map((row) => row.key)).toEqual(['t:t3'])
    const junkReply = message('m7', { threadId: 't1', mailboxIds: ['ju'] })
    const draft = message('m8', { threadId: 't1', mailboxIds: ['dr'], mailbox: 'drafts' })
    expect(conversationRows([...messages, junkReply, draft], 'tr', hidden)[0].ids).toEqual(['m3', 'm2', 'm1'])
    expect(conversationRows([message('m3', { mailboxIds: ['tr'], threadId: 't1' }), junkReply, draft], 'ju', hidden)[0].ids).toEqual(['m7'])
    expect(conversationRows([message('m9', { mailboxIds: ['dr', 'in'], mailbox: 'drafts' })], 'in', hidden)[0].ids).toEqual(['m9'])
    const both = message('m10', { mailboxIds: ['tr', 'ju'] })
    expect(['tr', 'ju', 'in'].map((folder) => conversationRows([both], folder, hidden).length)).toEqual([1, 1, 0])
  })
})

describe('selection and batches', () => {
  it('selects a range by id, including rows the list has not drawn', () => {
    const order = Array.from({ length: 5000 }, (_, i) => `e${i}`)
    expect(rangeIds(order, 'e10', 'e4000')).toHaveLength(3991)
    expect(rangeIds(order, 'e40', 'e38')).toEqual(['e38', 'e39', 'e40'])
    expect(rangeIds(order, 'gone', 'e3')).toEqual(['e3'])
    expect(rangeIds(order, 'e3', 'gone')).toEqual([])
  })

  it('splits work into batches the server takes', () => {
    expect(chunks(Array.from({ length: 1201 }, (_, i) => i), 500).map((part) => part.length)).toEqual([500, 500, 201])
    expect(chunks([1, 2], 0)).toEqual([[1], [2]])
  })
})

describe('folder names', () => {
  it('refuses empty, long, control-character, system and duplicate names', () => {
    expect(folderNameProblem('  ', [])).toBe('Enter a folder name.')
    expect(folderNameProblem('x'.repeat(101), [])).toMatch(/100 characters/)
    expect(folderNameProblem('Bad‮name', [])).toMatch(/letters/)
    expect(folderNameProblem('a/b', [])).toMatch(/letters/)
    expect(folderNameProblem('Inbox', [])).toMatch(/system folder/)
    expect(folderNameProblem('Archive', [])).toMatch(/system folder/)
    expect(folderNameProblem('projects', ['Projects'])).toMatch(/already exists/)
    expect(folderNameProblem('Projects', ['Projects'], 'Projects')).toBeNull()
    expect(folderNameProblem(' Receipts 2026 ', ['Projects'])).toBeNull()
  })
})

describe('junk', () => {
  it('moves to Junk with $junk or back to Inbox with $notjunk', () => {
    expect(junkChange(message('m1'), true, { inbox: 'in', junk: 'ju' })).toEqual({ mailboxIds: ['ju'], add: '$junk', remove: '$notjunk' })
    expect(junkChange(message('m1', { mailboxIds: ['ju'] }), false, { inbox: 'in', junk: 'ju' })).toEqual({ mailboxIds: ['in'], add: '$notjunk', remove: '$junk' })
    expect(junkChange(message('m1'), true, { inbox: 'in', junk: '' })).toBeNull()
  })
})

describe('reply all', () => {
  const own = ['ada@mail.example.test', 'Ada.Alias@mail.example.test']

  it('drops own addresses and aliases, merges duplicates and keeps Cc', () => {
    const result = replyAllRecipients(
      message('m1', {
        from: { name: 'Grace', email: 'grace@mail.example.test' },
        to: [
          { name: 'Ada', email: 'ADA@mail.example.test' },
          { name: 'Kai', email: 'kai@example.test' },
          { name: 'Grace again', email: 'Grace@mail.example.test' },
        ],
        cc: [
          { name: 'Alias', email: 'ada.alias@mail.example.test' },
          { name: 'Lena', email: 'lena@example.test' },
          { name: 'Kai', email: 'kai@example.test' },
        ],
      }),
      own,
    )
    expect(result).toEqual({ to: ['grace@mail.example.test', 'kai@example.test'], cc: ['lena@example.test'], dropped: 0 })
  })

  it('replies to the original recipients when the message came from me', () => {
    const result = replyAllRecipients(message('m1', { from: { name: 'Ada', email: 'ada@mail.example.test' }, to: [{ name: 'Kai', email: 'kai@example.test' }] }), own)
    expect(result.to).toEqual(['kai@example.test'])
  })

  it('keeps the recipient limit', () => {
    const to = Array.from({ length: 40 }, (_, i) => ({ name: '', email: `to${i}@example.test` }))
    const cc = Array.from({ length: 30 }, (_, i) => ({ name: '', email: `cc${i}@example.test` }))
    const result = replyAllRecipients(message('m1', { to, cc }), own)
    expect(result.to.length + result.cc.length).toBe(MAX_RECIPIENTS)
    expect(result.dropped).toBe(21)
  })
})

describe('snooze', () => {
  it('reads the earliest well-formed wake time and ignores malformed keywords', () => {
    const at = new Date(Date.UTC(2026, 11, 13, 8))
    expect(wakeKeyword(at)).toBe(`wake_${at.getTime() / 1000}`)
    expect(wakeTime([wakeKeyword(at), 'wake_1999999999', 'wake_abc', 'wake_', 'wake_1e10', 'wake_12345678901234', 'wake-1700000000'])).toBe(at.getTime())
    expect(wakeTime(['wake_abc'])).toBeNull()
    expect(wakeTime(undefined)).toBeNull()
  })

  it('wakes only snoozed mail whose time has passed', () => {
    const now = Date.UTC(2026, 11, 13, 9)
    const due = message('m1', { mailboxIds: ['sn'], keywords: [wakeKeyword(new Date(now - 1000))] })
    const later = message('m2', { mailboxIds: ['sn'], keywords: [wakeKeyword(new Date(now + 60_000))] })
    const malformed = message('m3', { mailboxIds: ['sn'], keywords: ['wake_soon'] })
    const elsewhere = message('m4', { mailboxIds: ['in'], keywords: [wakeKeyword(new Date(now - 1000))] })
    expect(dueToWake([due, later, malformed, elsewhere], 'sn', now).map((item) => item.id)).toEqual(['m1'])
    expect(dueToWake([due], '', now)).toEqual([])
  })

  it('offers Later today only while three hours from now is still today', () => {
    const shown = (now: Date) => snoozeChoices(now).map((choice) => [choice.label, choice.at.toString()])
    expect(shown(new Date(2026, 11, 12, 10, 20))).toEqual([
      ['Later today', new Date(2026, 11, 12, 13).toString()],
      ['Tomorrow', new Date(2026, 11, 13, 8).toString()],
      ['Next week', new Date(2026, 11, 14, 8).toString()],
    ])
    expect(shown(new Date(2026, 11, 12, 21, 9)).map(([label]) => label)).toEqual(['Tomorrow', 'Next week'])
    expect(shown(new Date(2026, 11, 31, 22)).map(([label]) => label)).toEqual(['Tomorrow', 'Next week'])
    expect(shown(new Date(2026, 11, 14, 9))[2]).toEqual(['Next week', new Date(2026, 11, 21, 8).toString()])
  })
})

describe('shortcuts', () => {
  const key = (value: string, target: EventTarget | null = document.body, extra: Partial<KeyboardEvent> = {}) =>
    ({ key: value, ctrlKey: false, metaKey: false, altKey: false, target, isComposing: false, defaultPrevented: false, ...extra }) as KeyboardEvent

  it('leaves Enter to the focused control even when another message is selected', () => {
    const row = document.createElement('button')
    const subject = document.createElement('span')
    row.append(subject)
    const link = document.createElement('a')
    link.href = 'https://mail.example.test/'
    const checkbox = document.createElement('input')
    checkbox.className = 'row-check'
    checkbox.type = 'checkbox'
    for (const target of [row, subject, link, checkbox]) expect(shortcutFor(key('Enter', target), false)).toBeNull()
    expect(shortcutFor(key('Enter'), false)).toBe('open')
    expect(shortcutFor(key('j', row), false)).toBe('next')
  })

  it('maps plain keys and ignores them while typing, in a dialog or with a modifier', () => {
    expect(shortcutFor(key('j'), false)).toBe('next')
    expect(shortcutFor(key('#'), false)).toBe('delete')
    const input = document.createElement('input')
    const area = document.createElement('textarea')
    const editor = document.createElement('div')
    editor.setAttribute('contenteditable', 'true')
    const inner = document.createElement('span')
    editor.append(inner)
    const dialog = document.createElement('dialog')
    const button = document.createElement('button')
    dialog.append(button)
    document.body.append(input, area, editor, dialog)
    const prompt = document.createElement('div')
    prompt.setAttribute('role', 'alertdialog')
    const sendAnyway = document.createElement('button')
    prompt.append(sendAnyway)
    const composer = document.createElement('section')
    composer.setAttribute('data-composer', 'draft-1')
    const composerButton = document.createElement('button')
    composer.append(composerButton)
    const rowCheck = document.createElement('input')
    rowCheck.type = 'checkbox'
    rowCheck.className = 'row-check'
    document.body.append(prompt, composer, rowCheck)
    for (const target of [input, area, inner, button, sendAnyway, composerButton]) expect(shortcutFor(key('e', target), false)).toBeNull()
    expect(shortcutFor(key('e', rowCheck), false)).toBe('archive')
    expect(shortcutFor(key('e'), true)).toBeNull()
    expect(shortcutFor(key('e', document.body, { ctrlKey: true }), false)).toBeNull()
    expect(shortcutFor(key('e', document.body, { isComposing: true }), false)).toBeNull()
    expect(shortcutFor(key('q'), false)).toBeNull()
  })
})
