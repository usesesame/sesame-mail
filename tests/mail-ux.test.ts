import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import Composer from '../src/lib/components/Composer.svelte'
import RecipientField from '../src/lib/components/RecipientField.svelte'
import RichEditor from '../src/lib/components/RichEditor.svelte'
import StorageView from '../src/lib/components/StorageView.svelte'
import Toast from '../src/lib/components/Toast.svelte'
import { serializeComposerHtml } from '../src/lib/composeHtml'
import { DraftManager, type DraftDeps } from '../src/lib/drafts.svelte'
import {
  JmapClient,
  SendFailedError,
  MAX_RECIPIENTS,
  MAX_ATTACHMENT_TOTAL_BYTES,
  cleanAttachmentName,
  cleanMimeType,
  validateOutgoing,
  type OutgoingMessage,
} from '../src/lib/jmap'
import { NoticeCenter } from '../src/lib/notices.svelte'
import { clampListWidth } from '../src/lib/preferences'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { MailMessage } from '../src/lib/types'
import { openSettings } from './support/ui'

const BASE = 'https://mail.example.test'

function outgoing(patch: Partial<OutgoingMessage> = {}): OutgoingMessage {
  return {
    from: { name: 'Mira', email: 'mira@mail.example.test' },
    to: ['lena@example.test'],
    cc: [],
    bcc: [],
    subject: 'Hello',
    html: '<p>Hi</p>',
    text: 'Hi',
    attachments: [],
    ...patch,
  }
}

type MethodCall = [string, Record<string, unknown>, string]

function fakeEngine(options: {
  session?: Record<string, unknown>
  api?: (calls: MethodCall[]) => unknown[]
  upload?: () => Response
}) {
  const calls: MethodCall[][] = []
  const urls: string[] = []
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    urls.push(url)
    if (url.endsWith('/jmap/session')) {
      return new Response(
        JSON.stringify({
          apiUrl: `${BASE}/jmap/api`,
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' },
          accounts: {
            acct1: {
              accountCapabilities: {
                'urn:ietf:params:jmap:submission': { maxDelayedSend: 2592000, submissionExtensions: { FUTURERELEASE: [] } },
              },
            },
          },
          ...options.session,
        }),
        { status: 200 },
      )
    }
    if (url.includes('/upload/')) return options.upload?.() ?? new Response('{}', { status: 500 })
    const body = JSON.parse(String(init.body)) as { methodCalls: MethodCall[] }
    calls.push(body.methodCalls)
    if (body.methodCalls[0][0] === 'Identity/get') {
      return new Response(
        JSON.stringify({ methodResponses: [['Identity/get', { list: [{ id: 'id-1', email: 'mira@mail.example.test' }] }, 'i0']] }),
        { status: 200 },
      )
    }
    return new Response(JSON.stringify({ methodResponses: options.api?.(body.methodCalls) ?? [] }), { status: 200 })
  }) as typeof fetch
  return { client: new JmapClient(BASE, 'tok', fetchImpl), calls, urls }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function managerWith(client: Partial<JmapClient> | null, patch: Partial<DraftDeps> = {}) {
  const notices = new NoticeCenter()
  const guard = new SessionGuard()
  const local = { upsertDraft: vi.fn(), remove: vi.fn(), addSent: vi.fn() }
  const afterSend = vi.fn(async () => undefined)
  const deps: DraftDeps = {
    client: () => client as JmapClient | null,
    mailboxIds: () => ({ inbox: 'mb-in', sent: 'mb-sent', drafts: 'mb-drafts', archive: 'mb-arch', trash: 'mb-trash' }),
    displayName: () => 'Mira',
    signature: () => '',
    defaultFrom: () => 'mira@mail.example.test',
    undoSeconds: () => 10,
    canHold: () => true,
    composeExpanded: () => false,
    notices,
    guard,
    local,
    afterSend,
    ...patch,
  }
  return { manager: new DraftManager(deps), notices, guard, local, afterSend }
}

async function flushAsync(): Promise<void> {
  for (let i = 0; i < 6; i++) await Promise.resolve()
}

describe('message body from the editor', () => {
  it('keeps only sanitiser output and drops scripts, handlers and unsafe links', () => {
    const { html, text } = serializeComposerHtml(
      '<p onclick="steal()">Hi <script>alert(1)</script><a href="javascript:alert(1)">bad</a> <a href="https://example.test/a">ok</a></p><style>p{}</style><iframe src="https://evil.test"></iframe>',
    )
    expect(html).not.toMatch(/script|onclick|javascript:|iframe|style/i)
    expect(html).toContain('<a href="https://example.test/a"')
    expect(text).toContain('Hi')
  })

  it('escapes text that looks like markup', () => {
    const { html } = serializeComposerHtml('<p>&lt;img src=x onerror=alert(1)&gt; &amp; "quotes"</p>')
    expect(html).toBe('<p>&lt;img src=x onerror=alert(1)&gt; &amp; &quot;quotes&quot;</p>')
  })

  it('sends no images, remote or inline', () => {
    const { html } = serializeComposerHtml('<p>x<img src="https://track.test/p.gif"><img src="data:image/png;base64,AAAA"></p>')
    expect(html).not.toContain('<img')
    expect(html).not.toContain('track.test')
  })

  it('cleans draft HTML before the editor shows it', () => {
    const marker = window as unknown as { pwned?: number }
    delete marker.pwned
    render(RichEditor, {
      props: {
        html: '<img src=x onerror="window.pwned=1"><img src="https://track.test/p.gif"><script>window.pwned=2</script><b>ok</b>',
        plain: false,
        plainText: '',
        label: 'Message',
        showToolbar: false,
        onChange: () => {},
        onFiles: () => {},
        onSubmitShortcut: () => {},
      },
    })
    const body = screen.getByRole('textbox', { name: 'Message' })
    expect(body.innerHTML).not.toMatch(/img|script|onerror/)
    expect(body.textContent).toContain('ok')
    expect(marker.pwned).toBeUndefined()
    cleanup()
  })

  it('cleans a saved draft before it is reopened', () => {
    const { manager } = managerWith(null)
    const draft = manager.openExisting({
      id: 'em-7',
      mailbox: 'drafts',
      unread: false,
      from: { name: 'Mira', email: 'mira@mail.example.test' },
      to: [],
      receivedAt: '2026-12-01T10:00:00Z',
      subject: 'Draft',
      preview: '',
      textBody: '',
      htmlBody: '<p>Keep</p><img src=x onerror="alert(1)">',
      security: { encrypted: false, decrypted: true, signed: false, verified: false },
    } as MailMessage)
    expect(draft.html).toBe('<p>Keep</p>')
  })
})

describe('outgoing message checks', () => {
  it('refuses header injection, direction controls, too many and no recipients', () => {
    expect(() => validateOutgoing(outgoing({ to: ['a@example.test\r\nBcc: x@example.test'] }), { requireRecipient: true })).toThrow()
    expect(() => validateOutgoing(outgoing({ subject: 'Invoice\u202efdp.exe' }), { requireRecipient: true })).toThrow('cannot be sent')
    expect(() => validateOutgoing(outgoing({ subject: 'Hi\nBcc: x@example.test' }), { requireRecipient: true })).toThrow('cannot be sent')
    const many = Array.from({ length: MAX_RECIPIENTS + 1 }, (_, i) => `p${i}@example.test`)
    expect(() => validateOutgoing(outgoing({ to: many }), { requireRecipient: true })).toThrow(`Send to ${MAX_RECIPIENTS}`)
    expect(() => validateOutgoing(outgoing({ to: [] }), { requireRecipient: true })).toThrow('Add at least one recipient.')
    expect(validateOutgoing(outgoing({ to: [] }), { requireRecipient: false }).to).toEqual([])
  })

  it('cleans attachment names and types and refuses more than 25 MB', () => {
    expect(cleanAttachmentName('../../etc/passwd')).toBe('passwd')
    expect(cleanAttachmentName('C:\\Users\\mira\\report.pdf')).toBe('report.pdf')
    expect(cleanAttachmentName('in\u202egnp.exe')).toBe('ingnp.exe')
    expect(cleanAttachmentName('"quoted".txt')).toBe('quoted.txt')
    expect(cleanAttachmentName('...hidden')).toBe('hidden')
    expect(cleanAttachmentName('a'.repeat(300))).toHaveLength(200)
    expect(cleanAttachmentName('')).toBe('attachment')
    expect(cleanMimeType('image/PNG')).toBe('image/png')
    expect(cleanMimeType('text/html; charset=utf-8')).toBe('application/octet-stream')
    expect(cleanMimeType('text/plain\r\nX-Evil: 1')).toBe('application/octet-stream')
    const big = { blobId: 'Gblob1', name: 'a.bin', type: 'application/octet-stream', size: 26 * 1024 * 1024 }
    expect(() => validateOutgoing(outgoing({ attachments: [big] }), { requireRecipient: true })).toThrow('25 MB')
    expect(() => validateOutgoing(outgoing({ attachments: [{ ...big, size: 10, blobId: '../x' }] }), { requireRecipient: true })).toThrow(
      'could not be read',
    )
  })

  it('refuses a file that would take a draft past 25 MB', async () => {
    const { manager } = managerWith(null)
    const draft = manager.openNew()
    await manager.attach(draft.key, [{ name: 'huge.bin', size: 26 * 1024 * 1024, type: 'application/octet-stream' } as File])
    expect(manager.outgoing(draft).attachments).toHaveLength(0)
    expect(draft.attachments[0]).toMatchObject({ name: 'huge.bin', status: 'failed' })
    expect(draft.error).toBe('Attachments can add up to 25 MB.')
    await manager.discard(draft.key)
  })
})

describe('attachment recovery', () => {
  const file = () => new File(['notes'], 'notes.txt', { type: 'text/plain' })
  const blob = { blobId: 'Gnotes', type: 'text/plain', size: 5 }

  it('opens Send later from the keyboard and closes it on a press elsewhere', async () => {
    const { manager } = managerWith(null)
    const draft = manager.openNew({ subject: 'Friday' })
    const view = render(Composer, {
      props: { draft, manager, fromOptions: [], contacts: [], sendLater: true, sendLaterLimitSeconds: 86400 * 10 },
    })
    try {
      const later = view.getByRole('button', { name: 'Send later' })
      await fireEvent.keyDown(later, { key: 'ArrowDown' })
      await waitFor(() => expect(document.activeElement?.textContent).toContain('Tomorrow morning'))
      await fireEvent.keyDown(document.activeElement!, { key: 'End' })
      expect(document.activeElement?.textContent).toContain('Pick a time')
      await fireEvent.pointerDown(document.activeElement!)
      expect(view.queryByRole('menu')).toBeTruthy()
      await fireEvent.pointerDown(document.body)
      expect(view.queryByRole('menu')).toBeNull()
      expect(draft.state).toBe('open')
      await fireEvent.click(later)
      await fireEvent.keyDown(document.body, { key: 'Escape' })
      expect(view.queryByRole('menu')).toBeNull()
      expect(document.activeElement).toBe(later)
    } finally {
      view.unmount()
      await manager.discard(draft.key)
    }
  })

  it('blocks an open schedule form during upload and restores keyboard focus after removal', async () => {
    const upload = deferred<typeof blob>()
    const { manager } = managerWith({ uploadBlob: () => upload.promise })
    const draft = manager.openNew({ subject: 'Friday' })
    const view = render(Composer, {
      props: { draft, manager, fromOptions: [], contacts: [], sendLater: true, sendLaterLimitSeconds: 86400 },
    })
    try {
      const button = (name: string) => view.getByRole('button', { name }) as HTMLButtonElement
      await fireEvent.click(button('Send later'))
      await fireEvent.click(view.getByRole('menuitem', { name: 'Pick a time' }))
      const adding = manager.attach(draft.key, [file()])
      await waitFor(() => expect(button('Send').disabled).toBe(true))
      expect(button('Send later').disabled).toBe(true)
      expect(button('Schedule').disabled).toBe(true)
      upload.reject(new Error('offline'))
      await adding
      expect(button('Schedule').disabled).toBe(true)
      await fireEvent.click(button('Remove notes.txt'))
      expect(document.activeElement === button('Attach files')).toBe(true)
      expect(button('Schedule').disabled).toBe(false)
      await fireEvent.keyDown(button('Schedule'), { key: 'Escape' })
      expect(document.activeElement === button('Send later')).toBe(true)
      expect(draft.state).toBe('open')
    } finally {
      view.unmount()
      await manager.discard(draft.key)
    }
  })

  it('keeps over-limit files visible until removed, without reading or uploading them', async () => {
    const uploadBlob = vi.fn(async () => blob)
    const sendDraft = vi.fn(async () => ({ emailId: 'em-1', submissionId: 'sub-1', refused: [] }))
    const { manager } = managerWith({ uploadBlob, sendDraft })
    const large = new File([], 'photos.zip')
    Object.defineProperty(large, 'size', { value: MAX_ATTACHMENT_TOTAL_BYTES + 1 })
    const draft = manager.openNew({ to: ['lena@example.test'], subject: 'Notes' })
    await manager.attach(draft.key, [large, file()])
    expect(uploadBlob).toHaveBeenCalledTimes(1)
    expect(draft.attachments.map(item => item.status)).toEqual(['failed', 'ready'])
    manager.update(draft.key, { subject: 'Friday' })
    expect(draft.error).toContain('25 MB')
    expect(draft.saveState).toBe('error')
    await manager.close(draft.key)
    await manager.send(draft.key, new Date(Date.now() + 3600000))
    expect(sendDraft).not.toHaveBeenCalled()
    manager.removeAttachment(draft.key, draft.attachments[0].key)
    expect(draft.error).toBe('')
    await manager.send(draft.key)
    expect(sendDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.objectContaining({ subject: 'Friday', attachments: [{ ...blob, name: 'notes.txt' }] }),
    }))
  })

  it.each(['upload', 'save'])('keeps both drafts reachable after a failed %s in a minimised draft', async failure => {
    const offline = async () => { throw new Error('offline') }
    const { manager } = managerWith({ uploadBlob: offline, saveDraft: offline })
    const first = manager.openNew({ subject: 'First' })
    if (failure === 'upload') await manager.attach(first.key, [file()])
    const second = manager.openNew({ subject: 'Second' })
    await manager.close(first.key)
    expect(manager.visible.map(item => item.state)).toEqual(['open', 'minimised'])
    manager.setLayout(second.key, { state: 'open' })
    expect(manager.visible.map(item => item.subject)).toEqual(['First', 'Second'])
    expect(first.state).toBe('minimised')
    await manager.discard(first.key)
    await manager.discard(second.key)
  })

  it.each(['now', 'scheduled', 'confirmed'])('keeps a failed upload out of a %s send until the file is replaced', async mode => {
    const uploadBlob = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(blob)
    const sendDraft = vi.fn(async () => ({ emailId: 'em-1', submissionId: 'sub-1', refused: [] }))
    const saveDraft = vi.fn(async () => 'draft-1')
    const { manager } = managerWith({ uploadBlob, sendDraft, saveDraft })
    const draft = manager.openNew({ to: ['lena@example.test'], subject: 'Notes' })
    await manager.attach(draft.key, [file()])
    await manager.send(draft.key, mode === 'scheduled' ? new Date(Date.now() + 3600000) : undefined, { confirmPlain: mode === 'confirmed' })
    expect(sendDraft).not.toHaveBeenCalled()
    await manager.close(draft.key)
    expect(manager.visible).toHaveLength(1)
    expect(draft.error).toContain('attach')
    await manager.flush(draft.key)
    expect(draft.saveState).not.toBe('saved')
    manager.removeAttachment(draft.key, draft.attachments[0].key)
    await manager.attach(draft.key, [file()])
    await manager.flush(draft.key)
    expect(draft.saveState).toBe('saved')
    await manager.send(draft.key)
    expect(sendDraft).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      message: expect.objectContaining({ attachments: [{ ...blob, name: 'notes.txt' }] }),
    }))
  })

  it('keeps the editor open while a file uploads, then closes with the complete draft', async () => {
    const upload = deferred<typeof blob>()
    const saveDraft = vi.fn(async () => 'draft-1')
    const { manager } = managerWith({ uploadBlob: () => upload.promise, saveDraft })
    const draft = manager.openNew({ subject: 'Notes' })
    const adding = manager.attach(draft.key, [file()])
    await manager.close(draft.key)
    expect(manager.visible).toHaveLength(1)
    upload.resolve(blob)
    await adding
    await manager.close(draft.key)
    expect(manager.visible).toHaveLength(0)
    expect(saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({ attachments: [{ ...blob, name: 'notes.txt' }] }), 'mb-drafts', undefined)
  })

  it('keeps the rest of a batch pending after the first file is removed', async () => {
    const upload = deferred<typeof blob>()
    const sendDraft = vi.fn()
    const { manager } = managerWith({ uploadBlob: () => upload.promise, sendDraft })
    const draft = manager.openNew({ to: ['lena@example.test'], subject: 'Notes' })
    const adding = manager.attach(draft.key, [file(), file()])
    manager.removeAttachment(draft.key, draft.attachments[0].key)
    await manager.send(draft.key)
    expect(sendDraft).not.toHaveBeenCalled()
    upload.resolve(blob)
    await adding
    expect(draft.attachments.map(item => item.blobId)).toEqual(['Gnotes'])
    await manager.discard(draft.key)
  })

  it('checks files added while Send is waiting on the recipient check', async () => {
    const upload = deferred<typeof blob>()
    const sendDraft = vi.fn()
    const { manager } = managerWith({ uploadBlob: () => upload.promise, sendDraft })
    const draft = manager.openNew({ to: ['lena@example.test'], subject: 'Notes' })
    const sending = manager.send(draft.key)
    const adding = manager.attach(draft.key, [file()])
    await sending
    expect(sendDraft).not.toHaveBeenCalled()
    expect(draft.sending).toBe(false)
    expect(draft.error).toContain('uploading')
    upload.resolve(blob)
    await adding
    await manager.discard(draft.key)
  })

  it('saves attachments added since the last save when the send response is lost', async () => {
    const saveDraft = vi.fn(async () => 'draft-1')
    const sendDraft = vi.fn().mockRejectedValue(new SendFailedError('Check Sent', 'draft-1'))
    const { manager } = managerWith({ uploadBlob: async () => blob, saveDraft, sendDraft })
    const draft = manager.openNew({ to: ['lena@example.test'], subject: 'Notes' })
    await manager.flush(draft.key)
    const saved = draft.savedVersion
    await manager.attach(draft.key, [file()])
    await manager.send(draft.key)
    const reopened = manager.visible[0]
    expect(reopened).toMatchObject({ error: 'Check Sent', serverId: 'draft-1', saveState: 'idle', savedVersion: saved })
    expect(manager.hasUnsavedAttachments).toBe(true)
    saveDraft.mockRejectedValueOnce(new Error('offline'))
    await manager.close(reopened.key)
    expect(manager.visible[0]).toMatchObject({ key: reopened.key, state: 'open', saveState: 'error' })
    expect(manager.hasUnsavedAttachments).toBe(true)
    await manager.close(reopened.key)
    expect(manager.visible).toHaveLength(0)
    expect(saveDraft).toHaveBeenCalledTimes(3)
    expect(saveDraft).toHaveBeenLastCalledWith(expect.objectContaining({
      attachments: [expect.objectContaining({ blobId: blob.blobId })],
    }), 'mb-drafts', 'draft-1')
    expect(manager.hasUnsavedAttachments).toBe(false)
    expect(sendDraft).toHaveBeenCalledTimes(1)
  })

  it.each(['reply', 'saved draft'])('reopening a %s in the dock leaves the other editor reachable', (kind) => {
    for (const first of [true, false]) {
      const { manager } = managerWith(null)
      const message = fixtureMessage()
      const open = () => kind === 'reply' ? manager.openReply(message, 'mira@mail.example.test') : manager.openExisting(message)
      const initial = first ? open() : manager.openNew()
      const target = first ? initial : open()
      const other = first ? manager.openNew() : initial
      manager.setLayout(target.key, { host: 'dock', state: 'open' })
      manager.setLayout(other.key, { state: 'open' })
      expect(open().key).toBe(target.key)
      expect(target.state).toBe('open')
      expect(other.state).toBe('minimised')
      expect(manager.visible).toHaveLength(2)
    }
  })

  it('warns on leaving until the file is saved or removed', async () => {
    const upload = deferred<typeof blob>()
    const uploadBlob = vi.fn().mockReturnValueOnce(upload.promise).mockRejectedValueOnce(new Error('offline'))
    const { manager } = managerWith({ uploadBlob, saveDraft: vi.fn(async () => 'draft-1') })
    const draft = manager.openNew({ subject: 'Notes' })
    const adding = manager.attach(draft.key, [file()])
    expect(manager.hasUnsavedAttachments).toBe(true)
    upload.resolve(blob)
    await adding
    expect(manager.hasUnsavedAttachments).toBe(true)
    await manager.flush(draft.key)
    expect(manager.hasUnsavedAttachments).toBe(false)
    await manager.attach(draft.key, [file()])
    await manager.flush(draft.key)
    expect(manager.hasUnsavedAttachments).toBe(true)
    manager.removeAttachment(draft.key, draft.attachments[1].key)
    await manager.close(draft.key)
    expect(manager.hasUnsavedAttachments).toBe(false)
  })

  it('keeps edits made after Close starts saving', async () => {
    const save = deferred<string>()
    const saveDraft = vi.fn(() => save.promise)
    const { manager } = managerWith({ saveDraft })
    const draft = manager.openNew({ subject: 'First' })
    const closing = manager.close(draft.key)
    await flushAsync()
    expect(saveDraft).toHaveBeenCalledTimes(1)
    manager.update(draft.key, { subject: 'Second' })
    save.resolve('draft-1')
    await closing
    expect(manager.find(draft.key)?.subject).toBe('Second')
    await manager.close(draft.key)
    expect(saveDraft).toHaveBeenCalledTimes(2)
    expect(manager.visible).toHaveLength(0)
  })
})

describe('uploads', () => {
  it('refuses an upload address on another origin', async () => {
    const { client, urls } = fakeEngine({ session: { uploadUrl: 'https://evil.test/upload/{accountId}/' } })
    expect((await client.capabilities()).uploads).toBe(false)
    await expect(client.uploadBlob(new Blob(['x']), 'text/plain')).rejects.toThrow('not available')
    expect(urls.some((url) => url.includes('evil.test'))).toBe(false)
  })

  it('refuses an upload reply without a safe blob id', async () => {
    let reply: unknown = { blobId: '../../x', size: 1 }
    const { client } = fakeEngine({
      session: { uploadUrl: `${BASE}/jmap/upload/{accountId}/` },
      upload: () => new Response(JSON.stringify(reply), { status: 201 }),
    })
    await expect(client.uploadBlob(new Blob(['x']), 'text/plain')).rejects.toThrow('unreadable upload')
    reply = { blobId: 'Gabc123', size: 1 }
    expect((await client.uploadBlob(new Blob(['x']), 'text/plain')).blobId).toBe('Gabc123')
  })
})

describe('sending', () => {
  it('announces acceptance only when the server responds and keeps scheduled sends distinct', async () => {
    const held = deferred<{ emailId: string; submissionId: string; refused: never[] }>()
    const { manager, notices } = managerWith({ sendDraft: () => held.promise }, { undoSeconds: () => 0 })
    const compose = () => manager.openNew({ to: ['lena@example.test'], subject: 'Notes' })
    const sending = manager.send(compose().key)
    await flushAsync()
    expect(notices.notice).toBeNull()
    held.resolve({ emailId: 'em-1', submissionId: 'sub-1', refused: [] })
    await sending
    expect(notices.notice?.title).toBe('Accepted for sending.')
    await manager.send(compose().key, new Date(Date.now() + 3600000))
    expect(notices.notice?.title).toBe('Scheduled')
  })

  it('makes one submission when Send is pressed twice', async () => {
    const held = deferred<{ emailId: string; submissionId: string; refused: never[] }>()
    const sendDraft = vi.fn(() => held.promise)
    const { manager } = managerWith({ sendDraft } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    const first = manager.send(draft.key)
    const second = manager.send(draft.key)
    await flushAsync()
    held.resolve({ emailId: 'em-1', submissionId: 'sub-1', refused: [] })
    await Promise.all([first, second])
    expect(sendDraft).toHaveBeenCalledTimes(1)
  })

  it('ignores a send that finishes after sign out', async () => {
    const held = deferred<{ emailId: string; submissionId: string; refused: never[] }>()
    const { manager, notices, guard, afterSend } = managerWith({ sendDraft: vi.fn(() => held.promise) } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    const sending = manager.send(draft.key)
    await flushAsync()
    guard.invalidate()
    held.resolve({ emailId: 'em-1', submissionId: 'sub-1', refused: [] })
    await sending
    expect(notices.notice).toBeNull()
    expect(afterSend).not.toHaveBeenCalled()
  })

  it('does not cancel anything when Undo runs after sign out', async () => {
    const cancelSubmission = vi.fn(async () => ({ status: 'canceled' as const, emailId: 'em-1', copyLeft: false }))
    const { manager, notices, guard } = managerWith({
      sendDraft: vi.fn(async () => ({ emailId: 'em-1', submissionId: 'sub-1', refused: [] })),
      cancelSubmission,
    } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    await manager.send(draft.key)
    const action = notices.notice?.action
    expect(action?.label).toBe('Undo')
    guard.invalidate()
    action?.run()
    await flushAsync()
    expect(cancelSubmission).not.toHaveBeenCalled()
  })

  it('keeps a held send between one minute and the server limit', async () => {
    const accept = () => [
      ['Email/set', { created: { d0: { id: 'em-1' } } }, 's0'],
      ['EmailSubmission/set', { created: { sub0: { id: 'sub-1' } } }, 'u0'],
    ]
    const now = new Date('2026-12-06T10:00:00.250Z')
    const target = { message: outgoing(), draftsMailboxId: 'mb-drafts', sentMailboxId: 'mb-sent', now }
    const { client, calls } = fakeEngine({ api: accept })
    await expect(client.sendDraft({ ...target, holdUntil: new Date(now.getTime() + 30_000) })).rejects.toThrow('one minute and 7 days')
    await expect(client.sendDraft({ ...target, holdUntil: new Date(now.getTime() + 8 * 86400_000) })).rejects.toThrow('one minute and 7 days')
    await expect(client.sendDraft({ ...target, holdForSeconds: 61 })).rejects.toThrow('undo delay')
    await expect(client.sendDraft({ ...target, holdForSeconds: 0.5 })).rejects.toThrow('undo delay')
    expect(calls.filter((batch) => batch[0][0] === 'Email/set')).toHaveLength(0)
    const result = await client.sendDraft({ ...target, holdUntil: new Date(now.getTime() + 3600_000 + 500) })
    expect(result.sendAt).toBe('2026-12-06T11:00:00Z')
    const submission = calls.flat().find((call) => call[0] === 'EmailSubmission/set')?.[1] as {
      create: { sub0: { envelope: { mailFrom: { parameters: Record<string, string> } } } }
    }
    expect(submission.create.sub0.envelope.mailFrom.parameters).toEqual({ HOLDUNTIL: '2026-12-06T11:00:00Z' })

    const short = fakeEngine({
      api: accept,
      session: {
        accounts: {
          acct1: { accountCapabilities: { 'urn:ietf:params:jmap:submission': { maxDelayedSend: 1800, submissionExtensions: { FUTURERELEASE: [] } } } },
        },
      },
    })
    await expect(short.client.sendDraft({ ...target, holdUntil: new Date(now.getTime() + 3600_000) })).rejects.toThrow('one minute')
    const none = fakeEngine({ api: accept, session: { accounts: {} } })
    await expect(none.client.sendDraft({ ...target, holdForSeconds: 10 })).rejects.toThrow('cannot hold')
  })
})

describe('drafts', () => {
  it('deletes a draft whose save finishes after it was discarded', async () => {
    const save = deferred<string>()
    const destroyEmails = vi.fn(async () => undefined)
    const { manager, local } = managerWith({ saveDraft: vi.fn(() => save.promise), destroyEmails } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    const saving = manager.flush(draft.key)
    await flushAsync()
    const discarding = manager.discard(draft.key)
    save.resolve('em-9')
    await Promise.all([saving, discarding])
    expect(destroyEmails).toHaveBeenCalledWith(['em-9'])
    expect(manager.drafts).toHaveLength(0)
    expect(local.upsertDraft).not.toHaveBeenCalled()
  })

  it('discards only its own draft', async () => {
    const destroyEmails = vi.fn(async () => undefined)
    const { manager } = managerWith({ destroyEmails } as Partial<JmapClient>)
    const message = (id: string) =>
      ({
        id,
        mailbox: 'drafts',
        unread: false,
        from: { name: 'Mira', email: 'mira@mail.example.test' },
        to: [{ name: 'lena@example.test', email: 'lena@example.test' }],
        receivedAt: '2026-12-01T10:00:00Z',
        subject: id,
        preview: '',
        textBody: 'x',
        security: { encrypted: false, decrypted: true, signed: false, verified: false },
      }) as MailMessage
    const first = manager.openExisting(message('em-1'))
    manager.openExisting(message('em-2'))
    await manager.discard(first.key)
    expect(destroyEmails).toHaveBeenCalledTimes(1)
    expect(destroyEmails).toHaveBeenCalledWith(['em-1'])
    expect(manager.visible.map((draft) => draft.serverId)).toEqual(['em-2'])
  })
})

describe('storage', () => {
  it('empties only messages that are in Trash alone', async () => {
    const boxes: Record<string, Record<string, boolean>> = {
      a: { 'mb-trash': true },
      b: { 'mb-trash': true, 'mb-in': true },
      c: { 'mb-trash': true },
      '../d': { 'mb-trash': true },
    }
    const { client, calls } = fakeEngine({
      api: (batch) => {
        const [name, args] = batch[0]
        if (name === 'Email/set') return [[name, { destroyed: args.destroy }, 'd0']]
        if (name === 'Email/query') return [[name, { ids: args.position ? [] : Object.keys(boxes) }, 'q0']]
        return [[name, { state: 's1', list: (args.ids as string[]).map((id) => ({ id, mailboxIds: boxes[id] })), notFound: [] }, 'g0']]
      },
    })
    expect(await client.emptyMailbox('mb-trash', () => true)).toEqual({ deleted: 2, kept: 2 })
    const destroys = calls.filter((batch) => batch[0][0] === 'Email/set').map((batch) => [batch[0][1].destroy, batch[0][1].ifInState])
    expect(destroys).toEqual([[['a', 'c'], 's1']])
    await expect(client.emptyMailbox(' ', () => true)).rejects.toThrow('Trash folder is unavailable.')
  })

  it('ignores malformed message sizes', async () => {
    const { client } = fakeEngine({
      api: (batch) => {
        if (batch[0][0] === 'Mailbox/get') return [['Mailbox/get', { list: [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }] }, 'm0']]
        const list = [
          { id: 'ok', size: 100, mailboxIds: { 'mb-in': true } },
          { id: 'neg', size: -5, mailboxIds: { 'mb-in': true } },
          { id: 'str', size: 'big', mailboxIds: { 'mb-in': true } },
          { id: 'huge', size: 1e20, mailboxIds: { 'mb-in': true } },
          { id: 'frac', size: 2.5, mailboxIds: { 'mb-in': true } },
        ]
        return [
          ['Email/query', { ids: list.map((item) => item.id) }, 'q0'],
          ['Email/get', { list }, 'g0'],
        ]
      },
    })
    expect((await client.largestMessages()).map((item) => item.id)).toEqual(['ok'])
    expect((await client.mailboxSizes()).sizes.inbox).toBe(100)
  })

  it('asks where large messages are and when snoozed ones come back', async () => {
    const stored: Record<string, unknown> = { id: 'big', size: 100, mailboxIds: { 'mb-in': true, 'mb-work': true }, keywords: { wake_1800000000: true } }
    const { client } = fakeEngine({
      api: (batch) => {
        if (batch[0][0] === 'Mailbox/get') return [['Mailbox/get', { list: [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }] }, 'm0']]
        const asked = batch[1][1].properties as string[]
        return [
          ['Email/query', { ids: ['big'] }, 'q0'],
          ['Email/get', { list: [Object.fromEntries(asked.map((name) => [name, stored[name]]))] }, 'g0'],
        ]
      },
    })
    expect(await client.largestMessages()).toMatchObject([{ id: 'big', mailbox: 'inbox', mailboxIds: ['mb-in', 'mb-work'], keywords: ['wake_1800000000'] }])
  })
})

describe('layout values', () => {
  it('keeps the message list width inside its limits', () => {
    expect(clampListWidth(10)).toBe(280)
    expect(clampListWidth(10_000)).toBe(560)
    expect(clampListWidth(Number.NaN)).toBe(360)
    expect(clampListWidth(400.6)).toBe(401)
  })
})

describe('mail screens', () => {
  beforeEach(() => window.localStorage.clear())
  afterEach(() => cleanup())

  it('replies from the alias a message was sent to only while that alias is on', async () => {
    render(App)
    await fireEvent.click(screen.getByText('North Atelier', { selector: '.message-sender' }))
    await fireEvent.click(screen.getAllByRole('button', { name: 'Reply' })[0])
    const reply = document.querySelector('.inline-reply') as HTMLElement
    const alias = (within(reply).getByRole('button', { name: 'From' }) as HTMLButtonElement).value
    expect(alias).toMatch(/^shop-.+@mail\.example\.test$/)
    await fireEvent.click(within(reply).getByRole('button', { name: 'Discard draft' }))
    await waitFor(() => expect(document.querySelector('.inline-reply')).toBeNull())

    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: 'Addresses' }))
    await fireEvent.click(screen.getByRole('button', { name: `Turn off ${alias}` }))
    const group = screen.getByRole('group', { name: `Turn off ${alias}` })
    await fireEvent.click(within(group).getByRole('button', { name: 'Turn off' }))
    await fireEvent.click(screen.getByRole('button', { name: /^Inbox/ }))
    await fireEvent.click(screen.getByText('North Atelier', { selector: '.message-sender' }))
    await fireEvent.click(screen.getAllByRole('button', { name: 'Reply' })[0])
    const second = document.querySelector('.inline-reply') as HTMLElement
    expect((within(second).getByRole('button', { name: 'From' }) as HTMLButtonElement).value).toBe('mira@mail.example.test')
  })

  it('moves back only the message whose move was undone', async () => {
    render(App)
    const inboxSubjects = () => [...document.querySelectorAll('.message-subject')].map((item) => item.textContent)
    const before = inboxSubjects()
    await fireEvent.click(screen.getByText('Birch Books', { selector: '.message-sender' }))
    await fireEvent.click(within(document.querySelector('.reading-head') as HTMLElement).getByRole('button', { name: 'Archive' }))
    await waitFor(() => expect(inboxSubjects()).toEqual(before.filter((subject) => subject !== 'Receipt for your December order')))
    await fireEvent.click(await screen.findByRole('button', { name: 'Undo' }))
    await waitFor(() => expect(inboxSubjects()).toEqual(before))
    await fireEvent.click(within(document.getElementById('mail-sidebar') as HTMLElement).getByRole('button', { name: /^Archive/ }))
    expect(inboxSubjects()).not.toContain('Receipt for your December order')
  })
})

function fixtureMessage(patch: Partial<MailMessage> = {}): MailMessage {
  return {
    id: 'em-7',
    mailbox: 'inbox',
    unread: false,
    from: { name: 'Lena', email: 'lena@example.test' },
    to: [{ name: 'Mira', email: 'mira@mail.example.test' }],
    receivedAt: '2026-12-01T10:00:00Z',
    subject: 'Plans',
    preview: 'See you at noon',
    textBody: 'See you at noon',
    security: { encrypted: false, decrypted: true, signed: false, verified: false },
    ...patch,
  } as MailMessage
}

describe('reply all and forward', () => {
  it('fills Reply all recipients and keeps Cc open', () => {
    const { manager } = managerWith(null)
    const draft = manager.openReply(fixtureMessage(), 'mira@mail.example.test', { to: ['lena@example.test', 'kai@example.test'], cc: ['ona@example.test'] })
    expect([draft.to, draft.cc, draft.showCc]).toEqual([['lena@example.test', 'kai@example.test'], ['ona@example.test'], true])
    expect(manager.openReply(fixtureMessage({ id: 'em-2' }), 'mira@mail.example.test').to).toEqual(['lena@example.test'])
  })

  it('forwards the attachments of a plain message by blob id and downloads nothing', async () => {
    const sendDraft = vi.fn(async () => ({ emailId: 'em-9', submissionId: 'sub-9', refused: [] }))
    const downloadBlob = vi.fn(async () => null)
    const uploadBlob = vi.fn()
    const { manager } = managerWith({ sendDraft, downloadBlob, uploadBlob } as Partial<JmapClient>)
    const source = fixtureMessage({
      messageId: ['plans@example.test'],
      attachments: [
        { name: 'plan.pdf', size: 1200, blobId: 'Gplan', type: 'application/pdf' },
        { name: 'inline.png', size: 300, type: 'image/png' },
      ],
    })
    const draft = manager.openForward(source, 'mira@mail.example.test')
    expect(draft.subject).toBe('Fwd: Plans')
    expect(draft.to).toEqual([])
    expect(draft.quote?.text).toContain('From: Lena <lena@example.test>')
    expect(draft.quote?.text).toContain('See you at noon')
    expect(draft.attachments.map((att) => [att.name, att.blobId])).toEqual([['plan.pdf', 'Gplan']])
    expect(draft.references).toEqual(['plans@example.test'])
    expect(manager.openForward(fixtureMessage({ subject: 'Fwd: Plans' }), 'mira@mail.example.test').subject).toBe('Fwd: Plans')
    manager.update(draft.key, { to: ['kai@example.test'] })
    await manager.send(draft.key)
    const sent = (sendDraft.mock.calls[0] as unknown as [{ message: OutgoingMessage }])[0].message
    expect(sent.attachments).toEqual([{ blobId: 'Gplan', name: 'plan.pdf', type: 'application/pdf', size: 1200 }])
    expect(downloadBlob).not.toHaveBeenCalled()
    expect(uploadBlob).not.toHaveBeenCalled()
  })

  it('forwards nothing of encrypted mail that is still locked and keeps attachments under the limits', () => {
    const { manager, notices } = managerWith(null)
    const locked = manager.openForward(
      fixtureMessage({ pgpBlobId: 'Gpgp', attachments: [{ name: 'encrypted.asc', size: 900, blobId: 'Gpgp' }], security: { encrypted: true, decrypted: false, signed: false, verified: false } }),
      'mira@mail.example.test',
      [{ name: 'secret.txt', type: 'text/plain', bytes: new Uint8Array([1]) }],
    )
    expect([locked.quote, locked.attachments]).toEqual([null, []])
    const many = Array.from({ length: 52 }, (_, index) => ({ name: `f${index}.txt`, size: 10, blobId: `Gf${index}`, type: 'text/plain' }))
    const big = [{ name: 'huge.bin', size: 26 * 1024 * 1024, blobId: 'Ghuge', type: 'application/octet-stream' }]
    expect(manager.openForward(fixtureMessage({ attachments: [...big, ...many] }), 'mira@mail.example.test').attachments).toHaveLength(50)
    expect(notices.error).toBe('Attachments can add up to 25 MB.')
  })
})

describe('notices', () => {
  beforeEach(() => vi.useFakeTimers())
  afterEach(() => vi.useRealTimers())

  const undo = (run: () => void = () => undefined) => ({ label: 'Undo', run })

  it('keeps an Undo notice up when a plain notice arrives and shows the plain one after it', () => {
    const center = new NoticeCenter()
    center.show('Sending', { action: undo(), durationMs: 10_000, expiresAt: Date.now() + 10_000 })
    center.show('Draft saved.')
    expect(center.notice?.title).toBe('Sending')
    vi.advanceTimersByTime(10_000)
    expect(center.notice?.title).toBe('Draft saved.')
  })

  it('takes an Undo notice down at its deadline even while hovered', () => {
    const center = new NoticeCenter()
    center.show('Sending', { action: undo(), durationMs: 10_000, expiresAt: Date.now() + 10_000 })
    center.hold()
    vi.advanceTimersByTime(10_000)
    expect(center.notice).toBeNull()
    center.show('Moved to Archive.', { action: undo() })
    center.hold()
    vi.advanceTimersByTime(60_000)
    expect(center.notice?.title).toBe('Moved to Archive.')
  })

  it('shows what an action did before older notices', () => {
    const center = new NoticeCenter()
    center.show('Sending', { action: undo(() => center.show('Sending undone.')), durationMs: 10_000, expiresAt: Date.now() + 10_000 })
    center.show('Draft saved.')
    center.runAction()
    expect(center.notice?.title).toBe('Sending undone.')
    vi.advanceTimersByTime(4_800)
    expect(center.notice?.title).toBe('Draft saved.')
  })

  it('pauses the next notice on hover after an Undo notice ran out under the pointer', async () => {
    const center = new NoticeCenter()
    render(Toast, { props: { center } })
    center.show('Sending', { action: undo(), durationMs: 10_000, expiresAt: Date.now() + 10_000 })
    await flushAsync()
    await fireEvent.mouseEnter(document.querySelector('[data-toast]') as HTMLElement)
    vi.advanceTimersByTime(10_000)
    await flushAsync()
    center.show('Moved to Archive.', { action: undo() })
    await flushAsync()
    await fireEvent.mouseEnter(document.querySelector('[data-toast]') as HTMLElement)
    vi.advanceTimersByTime(60_000)
    expect(center.notice?.title).toBe('Moved to Archive.')
    cleanup()
  })

  it('drops plain notices before Undo notices when the queue is full', () => {
    const center = new NoticeCenter()
    center.show('Moved to Archive.', { action: undo() })
    center.show('Moved to Trash.', { action: undo() })
    for (const title of ['one', 'two', 'three']) center.show(title)
    center.dismiss()
    expect(center.notice?.title).toBe('Moved to Archive.')
  })

  it('brings back an earlier Undo notice only for the time it has left', () => {
    const center = new NoticeCenter()
    center.show('Sending', { message: 'first', action: undo(), durationMs: 10_000, expiresAt: Date.now() + 10_000 })
    vi.advanceTimersByTime(2_000)
    center.show('Sending', { message: 'second', action: undo(), durationMs: 10_000, expiresAt: Date.now() + 10_000 })
    center.dismiss()
    expect(center.notice?.message).toBe('first')
    expect(center.notice?.durationMs).toBe(8_000)
    vi.advanceTimersByTime(8_000)
    expect(center.notice).toBeNull()
  })
})

describe('review fixes', () => {
  afterEach(() => cleanup())

  it('quotes a plain message, marks a quote of decrypted mail, and never quotes mail that is still encrypted', () => {
    const { manager } = managerWith(null)
    const plain = manager.openReply(fixtureMessage(), 'mira@mail.example.test')
    expect(plain.quote).not.toBeNull()
    expect(plain.quotesEncrypted).toBe(false)
    const secret = manager.openReply(
      fixtureMessage({ id: 'em-8', pgpBlobId: 'blob-8', security: { encrypted: true, decrypted: true, signed: false, verified: false } }),
      'mira@mail.example.test',
    )
    expect(secret.quote).not.toBeNull()
    expect(secret.quotesEncrypted).toBe(true)
    expect(manager.openReply(fixtureMessage({ id: 'em-9', pgpArmor: '-----BEGIN PGP MESSAGE-----', security: { encrypted: false, decrypted: false, signed: false, verified: false } }), 'mira@mail.example.test').quote).toBeNull()
  })

  it('lets a folder with a server role win over one that only has the name', async () => {
    const { client } = fakeEngine({
      api: () => [
        [
          'Mailbox/get',
          {
            list: [
              { id: 'named-trash', name: 'Trash', role: null },
              { id: 'junk', name: 'Junk', role: 'junk' },
              { id: 'real-trash', name: 'Deleted Items', role: 'trash' },
              { id: 'real-in', name: 'Inbox', role: 'inbox' },
              { id: 'old-archive', name: 'Archives', role: null },
            ],
          },
          'm0',
        ],
        ['Email/query', { ids: [] }, 'q0'],
        ['Email/get', { list: [] }, 'e0'],
      ],
    })
    const { mailboxIds } = await client.fetchMessages()
    expect(mailboxIds.trash).toBe('real-trash')
    expect(mailboxIds.archive).toBe('old-archive')

    const withArchive = fakeEngine({
      api: () => [
        [
          'Mailbox/get',
          {
            list: [
              { id: 'junk', name: 'Junk', role: 'junk' },
              { id: 'receipts', name: 'Receipts', role: null },
              { id: 'arch', name: 'Old mail', role: 'archive' },
            ],
          },
          'm0',
        ],
        ['Email/query', { ids: [] }, 'q0'],
        ['Email/get', { list: [] }, 'e0'],
      ],
    })
    expect((await withArchive.client.fetchMessages()).mailboxIds.archive).toBe('arch')

    const noArchive = fakeEngine({
      api: () => [
        ['Mailbox/get', { list: [{ id: 'named-trash', name: 'Trash', role: null }, { id: 'real-trash', name: 'Bin', role: 'trash' }] }, 'm0'],
        ['Email/query', { ids: [] }, 'q0'],
        ['Email/get', { list: [] }, 'e0'],
      ],
    })
    expect((await noArchive.client.fetchMessages()).mailboxIds.archive).toBe('')
  })

  it('counts a waiting autosave and an Undo request as sends in progress', async () => {
    const save = deferred<string>()
    const cancel = deferred<{ status: 'canceled'; emailId: string; copyLeft: boolean }>()
    const { manager, notices } = managerWith({
      saveDraft: vi.fn(() => save.promise),
      sendDraft: vi.fn(async () => ({ emailId: 'em-1', submissionId: 'sub-1', refused: [] })),
      cancelSubmission: vi.fn(() => cancel.promise),
    } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    void manager.flush(draft.key)
    await flushAsync()
    const sending = manager.send(draft.key)
    await flushAsync()
    expect(manager.hasPendingSends).toBe(true)
    save.resolve('em-0')
    await sending
    await flushAsync()
    expect(manager.hasPendingSends).toBe(false)
    notices.runAction()
    await flushAsync()
    expect(manager.hasPendingSends).toBe(true)
    cancel.resolve({ status: 'canceled', emailId: 'em-1', copyLeft: false })
    await flushAsync()
    expect(manager.hasPendingSends).toBe(false)
  })

  it('warns before leaving while a send request is still on its way', async () => {
    const held = deferred<{ emailId: string; submissionId: string; refused: never[] }>()
    const { manager } = managerWith({ sendDraft: vi.fn(() => held.promise) } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    const sending = manager.send(draft.key)
    await flushAsync()
    expect(manager.hasPendingSends).toBe(true)
    held.resolve({ emailId: 'em-1', submissionId: 'sub-1', refused: [] })
    await sending
    await flushAsync()
    expect(manager.hasPendingSends).toBe(false)
  })

  it('reopens a message that came back from Sent as unsaved so it is saved again', async () => {
    const { manager, notices } = managerWith({
      sendDraft: vi.fn(async () => ({ emailId: 'em-1', submissionId: 'sub-1', refused: [] })),
      cancelSubmission: vi.fn(async () => ({ status: 'canceled-in-sent' as const, emailId: 'em-1', copyLeft: false })),
    } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    await manager.send(draft.key)
    notices.runAction()
    await flushAsync()
    const reopened = manager.visible[0]
    expect(reopened.serverId).toBe('em-1')
    expect(reopened.saveState).toBe('idle')
    expect(reopened.savedVersion).toBeLessThan(reopened.version)
  })

  it('keeps a draft open when closing cannot save it', async () => {
    const { manager, notices } = managerWith({ saveDraft: vi.fn(async () => Promise.reject(new Error('offline'))) } as Partial<JmapClient>)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['lena@example.test'], subject: 'Hi' })
    await manager.close(draft.key)
    expect(manager.visible).toHaveLength(1)
    expect(notices.error).toContain('stays open')
  })

  it('cleans text and links dropped into the editor and lets file drops through', async () => {
    const onChange = vi.fn()
    render(RichEditor, {
      props: { html: '', plain: false, plainText: '', label: 'Message', showToolbar: true, onChange, onFiles: vi.fn(), onSubmitShortcut: vi.fn() },
    })
    const editor = screen.getByRole('textbox', { name: 'Message' })
    const dropped = '<p onclick="steal()">Hello <img src="https://tracker.example.test/p.gif"><a href="javascript:alert(1)">there</a></p><script>bad()</script>'
    const drop = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(drop, 'dataTransfer', { value: { files: [], getData: (type: string) => (type === 'text/html' ? dropped : '') } })
    editor.dispatchEvent(drop)
    expect(drop.defaultPrevented).toBe(true)
    expect(editor.textContent).toContain('Hello')
    expect(editor.querySelector('img, script, [onclick]')).toBeNull()
    expect(editor.querySelector('a[href^="javascript"]')).toBeNull()
    expect(onChange).toHaveBeenCalled()

    const text = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(text, 'dataTransfer', { value: { files: [], getData: (type: string) => (type === 'text/plain' ? '<b>not markup</b>' : '') } })
    editor.dispatchEvent(text)
    expect(editor.textContent).toContain('<b>not markup</b>')
    expect(editor.querySelector('b')).toBeNull()

    editor.dispatchEvent(new Event('dragstart', { bubbles: true }))
    const inside = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(inside, 'dataTransfer', { value: { files: [], getData: () => 'moved text' } })
    editor.dispatchEvent(inside)
    expect(inside.defaultPrevented).toBe(false)
    const after = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(after, 'dataTransfer', { value: { files: [], getData: (type: string) => (type === 'text/html' ? '<img src="https://tracker.example.test/q.gif">later' : '') } })
    editor.dispatchEvent(after)
    expect(after.defaultPrevented).toBe(true)
    expect(editor.querySelector('img')).toBeNull()

    const file = new Event('drop', { bubbles: true, cancelable: true })
    Object.defineProperty(file, 'dataTransfer', { value: { files: [new File(['x'], 'a.txt')], getData: () => '' } })
    editor.dispatchEvent(file)
    expect(file.defaultPrevented).toBe(false)
  })

  it('closes the link form on Escape without closing the composer', async () => {
    const outer = vi.fn()
    document.addEventListener('keydown', outer)
    render(RichEditor, {
      props: { html: '', plain: false, plainText: '', label: 'Message', showToolbar: true, onChange: vi.fn(), onFiles: vi.fn(), onSubmitShortcut: vi.fn() },
    })
    await fireEvent.click(screen.getByRole('button', { name: 'Link' }))
    const field = screen.getByRole('textbox', { name: 'Link address' })
    await fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('textbox', { name: 'Link address' })).toBeNull()
    expect(outer).not.toHaveBeenCalled()
    document.removeEventListener('keydown', outer)
  })

  it('reads names with addresses and closes suggestions on Escape', async () => {
    const onChange = vi.fn()
    const outer = vi.fn()
    render(RecipientField, {
      props: { label: 'To', values: [], contacts: [{ name: 'Lena Berg', email: 'lena@example.test' }], onChange },
    })
    const field = screen.getByRole('combobox', { name: 'To' })
    await fireEvent.input(field, { target: { value: 'Lena Berg <lena@example.test>; Bo Lind <bo@example.test>\nada@example.test kim@example.test' } })
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith(['lena@example.test', 'bo@example.test', 'ada@example.test', 'kim@example.test'])
    const calls = onChange.mock.calls.length
    await fireEvent.input(field, { target: { value: '"Doe' } })
    const typedComma = new KeyboardEvent('keydown', { key: ',', bubbles: true, cancelable: true })
    field.dispatchEvent(typedComma)
    expect(typedComma.defaultPrevented).toBe(false)
    await fireEvent.input(field, { target: { value: 'Jane <jane' } })
    const typedSemicolon = new KeyboardEvent('keydown', { key: ';', bubbles: true, cancelable: true })
    field.dispatchEvent(typedSemicolon)
    expect(typedSemicolon.defaultPrevented).toBe(false)
    expect(onChange.mock.calls.length).toBe(calls)
    await fireEvent.input(field, { target: { value: '"Doe, Jane" <jane@example.test>, Jane Roe jane.roe@example.test' } })
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith(['jane@example.test', 'jane.roe@example.test'])

    await fireEvent.input(field, { target: { value: 'le' } })
    expect(screen.getByRole('listbox')).toBeTruthy()
    document.addEventListener('keydown', outer)
    await fireEvent.keyDown(field, { key: 'Escape' })
    expect(screen.queryByRole('listbox')).toBeNull()
    expect(outer).not.toHaveBeenCalled()
    await fireEvent.input(field, { target: { value: 'len' } })
    expect(screen.getByRole('listbox')).toBeTruthy()
    document.removeEventListener('keydown', outer)
  })

  it('empties Trash past messages that are also in another folder', async () => {
    let store = [
      ...Array.from({ length: 500 }, (_, index) => ({ id: `keep-${index}`, mailboxIds: { 'mb-trash': true, 'mb-in': true } })),
      { id: 'gone-1', mailboxIds: { 'mb-trash': true } },
      { id: 'gone-2', mailboxIds: { 'mb-trash': true } },
    ]
    const answers = (destroy: (ids: string[]) => string[] | null) => fakeEngine({
      api: (batch) => {
        const [name, args] = batch[0]
        if (name === 'Email/set') return [[name, { destroyed: destroy(args.destroy as string[]) }, 'd0']]
        const from = Number(args.position ?? 0)
        if (name === 'Email/query') return [[name, { ids: store.slice(from, from + Number(args.limit)).map((item) => item.id) }, 'q0']]
        return [[name, { state: 's1', list: store.filter((item) => (args.ids as string[]).includes(item.id)), notFound: [] }, 'g0']]
      },
    }).client
    expect(await answers(() => null).emptyMailbox('mb-trash', () => true)).toEqual({ deleted: 0, kept: 502 })
    const emptied = await answers((ids) => {
      store = store.filter((item) => !ids.includes(item.id))
      return ids
    }).emptyMailbox('mb-trash', () => true)
    expect(emptied).toEqual({ deleted: 2, kept: 500 })
    expect(store).toHaveLength(500)
  })

  it.each([false, true])('loads storage again after a refused move, unless the person signed out: %s', async (signedOut) => {
    const guard = new SessionGuard()
    const largestMessages = vi.fn(async () => [{ id: 'big', subject: 'Photos', from: 'Lena', receivedAt: '', size: 9000, mailbox: 'sent' }])
    const client = { mailboxSizes: vi.fn(async () => ({ sizes: { inbox: 0, sent: 9000, drafts: 0, archive: 0, trash: 0 }, partial: false })), largestMessages } as unknown as JmapClient
    const onMove = vi.fn(async () => {
      if (signedOut) guard.invalidate()
      return false
    })
    render(StorageView, { props: { client, trashMailboxId: 'mb-trash', preview: null, usedBytes: 0, quotaBytes: 0, notices: new NoticeCenter(), guard, onMove, onEmptied: vi.fn() } })
    await fireEvent.click(await screen.findByRole('button', { name: 'Move Photos to Trash' }))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(largestMessages).toHaveBeenCalledTimes(signedOut ? 1 : 2)
  })

  it('loads storage again after Trash is emptied', async () => {
    const mailboxSizes = vi
      .fn()
      .mockResolvedValueOnce({ sizes: { inbox: 4000, sent: 0, drafts: 0, archive: 0, trash: 9000 }, partial: false })
      .mockResolvedValueOnce({ sizes: { inbox: 4000, sent: 0, drafts: 0, archive: 0, trash: 1000 }, partial: false })
    const client = {
      mailboxSizes,
      largestMessages: vi.fn(async () => []),
      emptyMailbox: vi.fn(async () => ({ deleted: 3, kept: 0 })),
    } as unknown as JmapClient
    render(StorageView, {
      props: {
        client,
        trashMailboxId: 'mb-trash',
        preview: null,
        usedBytes: 0,
        quotaBytes: 0,
        notices: new NoticeCenter(),
        guard: new SessionGuard(),
        onMove: vi.fn(async () => true),
        onEmptied: vi.fn(),
      },
    })
    await waitFor(() => expect(screen.getByText(/Frees 9 KB/)).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Empty Trash' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(mailboxSizes).toHaveBeenCalledTimes(2))
    await waitFor(() => expect(screen.getByText(/Frees 1 KB/)).toBeTruthy())
  })

  it.each([
    ['worked', () => Promise.resolve({ deleted: 3, kept: 0 })],
    ['failed', () => Promise.reject(new Error('Some messages could not be deleted.'))],
  ])('says and loads nothing when Empty Trash %s after the person signed out', async (_, answer) => {
    const mailboxSizes = vi.fn(async () => ({ sizes: { inbox: 0, sent: 0, drafts: 0, archive: 0, trash: 9000 }, partial: false }))
    const guard = new SessionGuard()
    const notices = new NoticeCenter()
    const onEmptied = vi.fn()
    let finish!: () => void
    const held = new Promise<void>((resolve) => { finish = resolve })
    const emptyMailbox = vi.fn(() => held.then(answer))
    const client = { mailboxSizes, largestMessages: vi.fn(async () => []), emptyMailbox } as unknown as JmapClient
    render(StorageView, { props: { client, trashMailboxId: 'mb-trash', preview: null, usedBytes: 0, quotaBytes: 0, notices, guard, onMove: vi.fn(async () => true), onEmptied } })
    await fireEvent.click(await screen.findByRole('button', { name: 'Empty Trash' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
    guard.invalidate()
    finish()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(emptyMailbox).toHaveBeenCalledTimes(1)
    expect([notices.notice, notices.error]).toEqual([null, ''])
    expect(onEmptied).not.toHaveBeenCalled()
    expect(mailboxSizes).toHaveBeenCalledTimes(1)
  })

  it('loads storage again when emptying Trash fails part way', async () => {
    const mailboxSizes = vi.fn(async () => ({ sizes: { inbox: 0, sent: 0, drafts: 0, archive: 0, trash: 9000 }, partial: false }))
    const notices = new NoticeCenter()
    const client = {
      mailboxSizes,
      largestMessages: vi.fn(async () => []),
      emptyMailbox: vi.fn(async () => Promise.reject(new Error('Some messages could not be deleted.'))),
    } as unknown as JmapClient
    render(StorageView, {
      props: { client, trashMailboxId: 'mb-trash', preview: null, usedBytes: 0, quotaBytes: 0, notices, guard: new SessionGuard(), onMove: vi.fn(async () => true), onEmptied: vi.fn() },
    })
    await waitFor(() => expect(screen.getByText(/Frees 9 KB/)).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Empty Trash' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(mailboxSizes).toHaveBeenCalledTimes(2))
    expect(notices.error).toContain('could not be deleted')
  })

  it('tells an empty Trash apart from messages that could not be deleted', async () => {
    const notices = new NoticeCenter()
    const client = {
      mailboxSizes: vi.fn(async () => ({ sizes: { inbox: 0, sent: 0, drafts: 0, archive: 0, trash: 9000 }, partial: false })),
      largestMessages: vi.fn(async () => []),
      emptyMailbox: vi.fn().mockResolvedValueOnce({ deleted: 0, kept: 4 }).mockResolvedValueOnce({ deleted: 0, kept: 0 }),
    } as unknown as JmapClient
    render(StorageView, {
      props: { client, trashMailboxId: 'mb-trash', preview: null, usedBytes: 0, quotaBytes: 0, notices, guard: new SessionGuard(), onMove: vi.fn(async () => true), onEmptied: vi.fn() },
    })
    await waitFor(() => expect(screen.getByText(/Frees 9 KB/)).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Empty Trash' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(notices.error).toBe('No messages could be deleted from Trash.'))
    expect(notices.notice).toBeNull()
    notices.clearError()
    await fireEvent.click(screen.getByRole('button', { name: 'Empty Trash' }))
    await fireEvent.click(screen.getByRole('button', { name: 'Delete for good' }))
    await waitFor(() => expect(notices.notice?.title).toBe('Trash is empty.'))
    expect(notices.error).toBe('')
  })
})

describe('scheduled and follow-ups', () => {
  afterEach(() => cleanup())

  it('refuses to send from an address with no sending identity', async () => {
    const { client, calls } = fakeEngine({ api: () => [] })
    await expect(
      client.sendDraft({ message: outgoing({ from: { name: 'Mira', email: 'other@mail.example.test' } }), draftsMailboxId: 'mb-drafts', sentMailboxId: 'mb-sent' }),
    ).rejects.toThrow('This address cannot send mail.')
    expect(calls.filter((batch) => batch[0][0] === 'Email/set')).toHaveLength(0)
  })

  it('lists only pending sends at least a minute away with safe ids', async () => {
    const now = new Date('2026-12-06T10:00:00Z')
    const { client } = fakeEngine({
      api: () => [
        ['EmailSubmission/query', { ids: [] }, 'q0'],
        [
          'EmailSubmission/get',
          {
            list: [
              { id: 'late', emailId: 'em-2', sendAt: '2026-12-08T09:00:00Z', undoStatus: 'pending' },
              { id: 'soon', emailId: 'em-1', sendAt: '2026-12-07T09:00:00Z', undoStatus: 'pending' },
              { id: 'undo-hold', emailId: 'em-3', sendAt: '2026-12-06T10:00:20Z', undoStatus: 'pending' },
              { id: 'past', emailId: 'em-4', sendAt: '2026-12-05T10:00:00Z', undoStatus: 'pending' },
              { id: 'done', emailId: 'em-5', sendAt: '2026-12-09T10:00:00Z', undoStatus: 'final' },
              { id: '../x', emailId: 'em-6', sendAt: '2026-12-09T10:00:00Z', undoStatus: 'pending' },
              { id: 'bad-email', emailId: '../em', sendAt: '2026-12-09T10:00:00Z', undoStatus: 'pending' },
              { id: 'bad-time', emailId: 'em-7', sendAt: 'tomorrow', undoStatus: 'pending' },
            ],
          },
          's0',
        ],
        ['Email/get', { list: [{ id: 'em-1', subject: 'Soon', to: [{ email: 'lena@example.test' }] }] }, 'e0'],
      ],
    })
    const list = await client.scheduledSends(now)
    expect(list.map((item) => item.submissionId)).toEqual(['soon', 'late'])
    expect(list[0]).toEqual({
      submissionId: 'soon',
      mainSubmissionId: 'soon',
      submissionIds: ['soon'],
      submissionRecipients: [[]],
      copyEmailIds: [],
      emailId: 'em-1',
      sendAt: '2026-12-07T09:00:00.000Z',
      subject: 'Soon',
      to: ['lena@example.test'],
    })
    expect(list[1].subject).toBe('')
  })

  it('uses an archive folder named in another language', async () => {
    const { client } = fakeEngine({
      api: () => [
        ['Mailbox/get', { list: [{ id: 'notes', name: 'Notes', role: null }, { id: 'lt-archive', name: 'Archyvas', role: null }] }, 'm0'],
        ['Email/query', { ids: [] }, 'q0'],
        ['Email/get', { list: [] }, 'e0'],
      ],
    })
    expect((await client.fetchMessages()).mailboxIds.archive).toBe('lt-archive')
  })

  it('does not use a folder whose name only contains an archive word', async () => {
    const { client } = fakeEngine({
      api: () => [
        ['Mailbox/get', { list: [{ id: 'unarchived', name: 'Unarchived', role: null }, { id: 'old', name: 'Archive 2019', role: null }, { id: 'de', name: ' Archiv ', role: null }] }, 'm0'],
        ['Email/query', { ids: [] }, 'q0'],
        ['Email/get', { list: [] }, 'e0'],
      ],
    })
    expect((await client.fetchMessages()).mailboxIds.archive).toBe('de')
  })

  it('keeps typing inside an open quote or bracket and commits the address on blur', async () => {
    const onChange = vi.fn()
    render(RecipientField, { props: { label: 'To', values: [], contacts: [], onChange } })
    const field = screen.getByRole('combobox', { name: 'To' })
    await fireEvent.input(field, { target: { value: '"Doe, Jane' } })
    await fireEvent.keyDown(field, { key: 'Enter' })
    await fireEvent.keyDown(field, { key: ',' })
    await fireEvent.input(field, { target: { value: 'Jane <jane@example.test' } })
    await fireEvent.keyDown(field, { key: 'Tab' })
    await fireEvent.keyDown(field, { key: ';' })
    expect(onChange).not.toHaveBeenCalled()
    expect((field as HTMLInputElement).value).toBe('Jane <jane@example.test')
    await fireEvent.blur(field)
    expect(onChange).toHaveBeenLastCalledWith(['jane@example.test'])
  })

  it('treats a bracket inside a quoted name as part of the name', async () => {
    const onChange = vi.fn()
    render(RecipientField, { props: { label: 'To', values: [], contacts: [], onChange } })
    const field = screen.getByRole('combobox', { name: 'To' })
    await fireEvent.input(field, { target: { value: '"Team <ops" ops@example.test' } })
    await fireEvent.keyDown(field, { key: 'Enter' })
    expect(onChange).toHaveBeenLastCalledWith(['ops@example.test'])
  })

  it('keeps the toolbar position after a click when focusgroup is missing', async () => {
    render(RichEditor, {
      props: { html: '', plain: false, plainText: '', label: 'Message', showToolbar: true, onChange: vi.fn(), onFiles: vi.fn(), onSubmitShortcut: vi.fn() },
    })
    const toolbar = screen.getByRole('toolbar', { name: 'Text formatting' })
    expect(toolbar.getAttribute('focusgroup')).toBe('toolbar wrap')
    const italic = screen.getByRole('button', { name: 'Italic' })
    italic.focus()
    expect(italic.tabIndex).toBe(0)
    expect(screen.getByRole('button', { name: 'Bold' }).tabIndex).toBe(-1)
  })

  it('shows sample scheduled mail in preview and cancels it', async () => {
    window.localStorage.clear()
    render(App)
    await fireEvent.click(screen.getByRole('button', { name: /^Scheduled/ }))
    expect(screen.getByText('Thursday walkthrough notes')).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Cancel sending Thursday walkthrough notes' }))
    expect(screen.getByText('Nothing is scheduled.')).toBeTruthy()
  })
})
