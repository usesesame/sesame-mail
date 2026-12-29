import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { JmapClient } from '../src/lib/jmap'
import { ACCOUNT_API, ADDRESS, FakeServer, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'
import { messageRoot, openSettings, readingText } from './support/ui'

vi.mock('../src/lib/navigate', () => ({ navigateTo: () => undefined }))

const HOST = 'mx.kestrel.example.test'
const ONE_CLICK = 'List-Unsubscribe=One-Click'

let server: FakeServer
let opened: Array<[string, string, string]>
let copied: string[]

function mail(id: string, minutes: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    threadId: `t-${id}`,
    blobId: `blob-${id}`,
    mailboxIds: { 'mb-in': true },
    subject: `Subject ${id}`,
    from: [{ name: `Sender ${id}`, email: 'lena@example.test' }],
    to: [{ name: 'Mira', email: ADDRESS }],
    receivedAt: new Date(Date.UTC(2026, 11, 7, 10, minutes)).toISOString(),
    preview: `Preview ${id}`,
    keywords: { $seen: true },
    textBody: [{ partId: '1' }],
    bodyValues: { '1': { value: `Body ${id}` } },
    ...extra,
  }
}

function html(id: string, minutes: number, body: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return mail(id, minutes, { htmlBody: [{ partId: 'h', type: 'text/html' }], bodyValues: { '1': { value: `Body ${id}` }, h: { value: body } }, ...extra })
}

function row(id: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-message-id="${id}"]`)
}

async function open(id: string): Promise<void> {
  await waitFor(() => expect(row(id)).toBeTruthy())
  await fireEvent.click(row(id) as HTMLElement)
  await waitFor(() => expect(readingText()).not.toBe(''))
}

function unsubscribeCalls(): Array<{ method: string; body: unknown }> {
  return server.calls.filter((call) => call.url === `${ACCOUNT_API}/v1/mail/unsubscribe`)
}

beforeEach(() => {
  window.localStorage.clear()
  opened = []
  copied = []
  server = new FakeServer()
  server.route(`GET ${ACCOUNT_API}/v1/mail/key-pins`, () => json({ version: 0, sealed: null }))
  server.mailboxes = [
    { id: 'mb-in', name: 'Inbox', role: 'inbox' },
    { id: 'mb-sent', name: 'Sent Items', role: 'sent' },
    { id: 'mb-drafts', name: 'Drafts', role: 'drafts' },
    { id: 'mb-junk', name: 'Junk Mail', role: 'junk' },
    { id: 'mb-trash', name: 'Deleted Items', role: 'trash' },
  ]
  startLiveSession(server)
  vi.stubEnv('VITE_SESAME_MAIL_HOSTNAME', HOST)
  vi.stubGlobal('open', (url: string, target: string, features: string) => {
    opened.push([url, target, features])
    return null
  })
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      writeText: async (text: string) => {
        copied.push(text)
      },
    },
  })
})

afterEach(() => {
  cleanup()
  endLiveSession()
  Reflect.deleteProperty(navigator, 'clipboard')
})

describe('code chip', () => {
  const code = (id: string, results: string[]) =>
    mail(id, 1, {
      subject: 'Your sign-in code',
      from: [{ name: 'Harbor Bank', email: 'alerts@harbor-bank.example.test' }],
      bodyValues: { '1': { value: 'Use 482913 to sign in.' } },
      preview: 'Use 482913 to sign in.',
      'header:Authentication-Results:asRaw:all': results,
    })

  it('names the sender only when this server checked it, and copies the code', async () => {
    server.messages = [code('m-code', [`${HOST}; dkim=pass header.d=harbor-bank.example.test; dmarc=pass header.from=harbor-bank.example.test`])]
    render(App)
    await open('m-code')
    const chip = document.querySelector('.code-chip') as HTMLElement
    expect(chip.textContent).toContain('482913')
    expect(chip.textContent).toContain('From harbor-bank.example.test')
    await fireEvent.click(within(chip).getByRole('button', { name: 'Copy' }))
    await waitFor(() => expect(copied).toEqual(['482913']))
    expect((await screen.findAllByText('Code copied.')).length).toBeGreaterThan(0)
  })

  it('says the sender is not verified when the passing result came from another server', async () => {
    server.messages = [code('m-forged', [`mx.\u212aestrel.example.test; dmarc=pass header.from=harbor-bank.example.test`, `${HOST}; dmarc=fail header.from=harbor-bank.example.test`])]
    render(App)
    await open('m-forged')
    const chip = document.querySelector('.code-chip') as HTMLElement
    expect(chip.textContent).toContain('Sender not verified')
    expect(chip.textContent).not.toContain('From harbor-bank')
  })

  it('lists code messages in the Codes view and newsletters apart from people', async () => {
    server.messages = [
      code('m-code', []),
      mail('m-news', 2, { subject: 'Weekly digest', 'header:List-Id:asRaw': '<weekly.news.example.test>' }),
      mail('m-person', 3, { subject: 'Lunch?' }),
      mail('m-robot', 4, { subject: 'Receipt', from: [{ name: 'Shop', email: 'no-reply@shop.example.test' }] }),
    ]
    render(App)
    await waitFor(() => expect(row('m-person')).toBeTruthy())
    const subjects = async (name: RegExp) => {
      await fireEvent.click(screen.getByRole('button', { name }))
      return [...document.querySelectorAll('.message-subject')].map((item) => item.textContent?.trim())
    }
    expect(await subjects(/^Codes/)).toEqual(['Your sign-in code'])
    expect(await subjects(/^Newsletters/)).toEqual(['Weekly digest'])
    expect(await subjects(/^People/)).toEqual(['Lunch?'])
  })
})

describe('unsubscribe', () => {
  const news = (extra: Record<string, unknown>) =>
    mail('m-news', 1, { subject: 'Weekly digest', from: [{ name: 'Fjord News', email: 'news@fjord.example.test' }], 'header:List-Id:asRaw': '"Fjord Weekly" <weekly.fjord.example.test>', ...extra })

  it('asks the server to send a one-click request after you confirm', async () => {
    server.messages = [news({ 'header:List-Unsubscribe:asRaw': '<mailto:leave@fjord.example.test>, <https://fjord.example.test/u/77>', 'header:List-Unsubscribe-Post:asRaw': ONE_CLICK })]
    server.route(`POST ${ACCOUNT_API}/v1/mail/unsubscribe`, () => new Response(null, { status: 204 }))
    render(App)
    await open('m-news')
    await fireEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }))
    const dialog = screen.getByRole('dialog')
    expect(dialog.textContent).toContain('Sesame asks fjord.example.test to stop sending you Fjord Weekly.')
    expect(unsubscribeCalls()).toHaveLength(0)
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Unsubscribe' }))
    expect((await screen.findAllByText('Unsubscribe request sent.')).length).toBeGreaterThan(0)
    expect(unsubscribeCalls()).toEqual([expect.objectContaining({ method: 'POST', body: { url: 'https://fjord.example.test/u/77' } })])
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(opened).toEqual([])
  })

  it('keeps the dialog open with a short error when the request fails', async () => {
    server.messages = [news({ 'header:List-Unsubscribe:asRaw': '<https://fjord.example.test/u/77>', 'header:List-Unsubscribe-Post:asRaw': ONE_CLICK })]
    let status = 502
    server.route(`POST ${ACCOUNT_API}/v1/mail/unsubscribe`, () => json({ error: { code: status === 429 ? 'too_many_attempts' : 'unsubscribe_failed', message: 'x' } }, status))
    render(App)
    await open('m-news')
    await fireEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }))
    const dialog = screen.getByRole('dialog')
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Unsubscribe' }))
    expect(await within(dialog).findByText('The sender did not accept the request.')).toBeTruthy()
    status = 429
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Unsubscribe' }))
    expect(await within(dialog).findByText('Too many requests. Try again later.')).toBeTruthy()
    expect(screen.queryAllByText('Unsubscribe request sent.')).toEqual([])
  })

  it('opens the page in a new tab without a referrer when there is no one-click header', async () => {
    server.messages = [news({ 'header:List-Unsubscribe:asRaw': '<https://fjord.example.test/u/77>' })]
    render(App)
    await open('m-news')
    await fireEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }))
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unsubscribe' }))
    expect(opened).toEqual([['https://fjord.example.test/u/77', '_blank', 'noopener,noreferrer']])
    expect(unsubscribeCalls()).toHaveLength(0)
  })

  it('starts an email when the list offers only mailto', async () => {
    server.messages = [news({ 'header:List-Unsubscribe:asRaw': '<mailto:leave@fjord.example.test?subject=Stop>' })]
    render(App)
    await open('m-news')
    await fireEvent.click(screen.getByRole('button', { name: 'Unsubscribe' }))
    expect(screen.getByRole('dialog').textContent).toContain('This starts an email to leave@fjord.example.test')
    await fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Unsubscribe' }))
    await waitFor(() => expect(screen.getByRole('combobox', { name: 'To' })).toBeTruthy())
    expect(document.body.textContent).toContain('leave@fjord.example.test')
    expect((screen.getByPlaceholderText('Subject') as HTMLInputElement).value).toBe('Stop')
    expect(unsubscribeCalls()).toHaveLength(0)
  })

  it('offers nothing for unsafe links, mail you sent or junk', async () => {
    server.messages = [
      news({ 'header:List-Unsubscribe:asRaw': '<http://fjord.example.test/u/77>, <https://192.0.2.7/u>', 'header:List-Unsubscribe-Post:asRaw': ONE_CLICK }),
      mail('m-sent', 2, { mailboxIds: { 'mb-sent': true }, 'header:List-Unsubscribe:asRaw': '<https://fjord.example.test/u/1>' }),
      mail('m-junk', 3, { mailboxIds: { 'mb-junk': true }, 'header:List-Unsubscribe:asRaw': '<https://fjord.example.test/u/2>', 'header:List-Unsubscribe-Post:asRaw': ONE_CLICK }),
    ]
    render(App)
    await open('m-news')
    expect(screen.queryByRole('button', { name: 'Unsubscribe' })).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: /^Sent/ }))
    await open('m-sent')
    expect(screen.queryByRole('button', { name: 'Unsubscribe' })).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: /^Junk/ }))
    await open('m-junk')
    expect(screen.queryByRole('button', { name: 'Unsubscribe' })).toBeNull()
  })
})

describe('links in a message', () => {
  it('drops tracking parameters and warns when the text shows another host', async () => {
    server.messages = [
      html('m-links', 1, '<p><a href="https://evil.example.test/login?utm_source=mail&amp;id=4">https://harbor-bank.example.test/login</a> <a href="https://harbor-bank.example.test/help?fbclid=x">Help</a></p>'),
    ]
    render(App)
    await open('m-links')
    const [bad, good] = [...messageRoot()!.querySelectorAll<HTMLAnchorElement>('a')]
    expect(bad.getAttribute('href')).toBe('https://evil.example.test/login?id=4')
    expect(good.getAttribute('href')).toBe('https://harbor-bank.example.test/help')
    expect(good.getAttribute('title')).toBe('harbor-bank.example.test')
    const fine = await fireEvent.click(good, { composed: true })
    expect(fine).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    const blocked = await fireEvent.click(bad, { composed: true })
    expect(blocked).toBe(false)
    const dialog = screen.getByRole('dialog', { name: 'Check this link' })
    expect(dialog.textContent).toContain('The link says harbor-bank.example.test but opens evil.example.test.')
    await fireEvent.click(within(dialog).getByRole('button', { name: 'Open evil.example.test' }))
    expect(opened).toEqual([['https://evil.example.test/login?id=4', '_blank', 'noopener,noreferrer']])
    expect(screen.queryByRole('dialog')).toBeNull()
    const right = await fireEvent(bad, new MouseEvent('auxclick', { bubbles: true, composed: true, cancelable: true, button: 2 }))
    expect(right).toBe(true)
    expect(screen.queryByRole('dialog')).toBeNull()
    const middle = await fireEvent(bad, new MouseEvent('auxclick', { bubbles: true, composed: true, cancelable: true, button: 1 }))
    expect(middle).toBe(false)
    expect(screen.getByRole('dialog', { name: 'Check this link' })).toBeTruthy()
  })

  it('leaves Enter on a link to the link, and keeps the shortcuts of Mail elsewhere', async () => {
    server.messages = [html('m-links', 1, '<p><a href="https://harbor-bank.example.test/help">Help</a></p>')]
    render(App)
    await open('m-links')
    const press = (target: Element, key: string) => fireEvent.keyDown(target, { key, composed: true })
    expect(await press(messageRoot()!.querySelector('a')!, 'Enter')).toBe(true)
    expect(await press(messageRoot()!.querySelector('p')!, 'Enter')).toBe(false)
  })
})

describe('remote images', () => {
  const picture = (id: string, minutes: number) => html(id, minutes, `<p>Hello ${id}</p><img src="https://images.example.test/${id}.png" alt="">`)

  it('blocks images until you show them for that message, and remembers each message', async () => {
    server.messages = [picture('m-a', 2), picture('m-b', 1)]
    render(App)
    await open('m-a')
    expect(messageRoot()!.querySelector('img')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Show images' }))
    expect(messageRoot()?.querySelector('img')?.getAttribute('src')).toBe('https://images.example.test/m-a.png')
    await open('m-b')
    expect(messageRoot()!.querySelector('img')).toBeNull()
    await fireEvent.click(screen.getByRole('button', { name: 'Show images' }))
    await open('m-a')
    expect(messageRoot()?.querySelector('img')?.getAttribute('src')).toBe('https://images.example.test/m-a.png')
    expect(messageRoot()?.querySelector('img')?.getAttribute('referrerpolicy')).toBe('no-referrer')
  })
})

describe('a designed message', () => {
  const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

  it('shows a picture that is stored with the message, and asks only our own server for it', async () => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:stored', revokeObjectURL: () => undefined }))
    server.messages = [html('m-logo', 1, '<p>Hello</p><img src="cid:mark@example.test" alt="Mark"><img src="cid:gone@example.test" alt="Gone">', {
      attachments: [{ partId: '3', blobId: 'blob-mark', type: 'image/png', name: 'mark.png', size: 8, cid: 'mark@example.test' }],
    })]
    server.route(`GET ${JMAP}/jmap/session`, () => json({
      apiUrl: `${JMAP}/jmap/api`, downloadUrl: `${JMAP}/jmap/download/{accountId}/{blobId}/{name}?type={type}`, username: ADDRESS,
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' }, accounts: { acct1: { accountCapabilities: {} } },
    }))
    server.route(`GET ${JMAP}/jmap/download/acct1/blob-mark/mark.png`, () => new Response(PNG))
    render(App)
    await open('m-logo')
    await waitFor(() => expect(messageRoot()!.querySelector('img')?.getAttribute('src')).toBe('blob:stored'))
    expect(messageRoot()!.querySelectorAll('img')).toHaveLength(1)
    expect(screen.queryByRole('button', { name: 'Show images' })).toBeNull()
    expect(server.calls.filter((call) => call.url.includes('/download/'))).toHaveLength(1)
    const asked = server.calls.flatMap((call) => (call.body as { methodCalls?: [string, { bodyProperties?: string[]; fetchHTMLBodyValues?: boolean }][] } | undefined)?.methodCalls ?? []).filter(([name, args]) => name === 'Email/get' && args.bodyProperties)
    expect(asked.length).toBeGreaterThan(0)
    expect(asked.every(([, args]) => args.bodyProperties?.includes('cid'))).toBe(true)
  })

  function withPictures(...names: string[]) {
    server.route(`GET ${JMAP}/jmap/session`, () => json({
      apiUrl: `${JMAP}/jmap/api`, downloadUrl: `${JMAP}/jmap/download/{accountId}/{blobId}/{name}?type={type}`, username: ADDRESS,
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' }, accounts: { acct1: { accountCapabilities: {} } },
    }))
    for (const name of names) server.route(`GET ${JMAP}/jmap/download/acct1/blob-${name}/${name}.png`, () => new Response(PNG))
    return names.map((name) => ({ partId: name, blobId: `blob-${name}`, type: 'image/png', name: `${name}.png`, size: 8, cid: 'mark@example.test' }))
  }

  it('reads the picture of the open message, also when the one before looked the same', async () => {
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => 'blob:stored', revokeObjectURL: () => undefined }))
    const [first, second] = withPictures('first', 'second')
    const same = '<p>Hello</p><img src="cid:mark@example.test">'
    server.messages = [html('m-first', 2, same, { attachments: [first] }), html('m-second', 1, same, { attachments: [second] })]
    render(App)
    await open('m-first')
    const asked = () => server.calls.filter((call) => call.url.includes('/download/')).map((call) => new URL(call.url).pathname.split('/').at(-1))
    await waitFor(() => expect(asked()).toEqual(['first.png']))
    await open('m-second')
    await waitFor(() => expect(asked()).toEqual(['first.png', 'second.png']))
    await open('m-first')
    await waitFor(() => expect(asked()).toEqual(['first.png', 'second.png', 'first.png']))
  })

  it('lets go of its pictures when a phone goes back to the list, also one still on its way', async () => {
    const turns: ((event: MediaQueryListEvent) => void)[] = []
    vi.stubGlobal('matchMedia', (query: string) => ({ matches: false, media: query, addEventListener: (_type: string, turn: (event: MediaQueryListEvent) => void) => query.includes('width') && turns.push(turn), removeEventListener: () => undefined }))
    const dropped: string[] = []
    let made = 0
    vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL: () => `blob:stored/${++made}`, revokeObjectURL: (address: string) => dropped.push(address) }))
    const stored = (name: string) => ({ partId: name, blobId: `blob-${name}`, type: 'image/png', name: `${name}.png`, size: 8, cid: `${name}@example.test` })
    server.messages = [html('m-phone', 1, '<p>Hello</p><img src="cid:quick@example.test"><img src="cid:slow@example.test">', { attachments: [stored('quick'), stored('slow')] })]
    server.route(`GET ${JMAP}/jmap/session`, () => json({
      apiUrl: `${JMAP}/jmap/api`, downloadUrl: `${JMAP}/jmap/download/{accountId}/{blobId}/{name}?type={type}`, username: ADDRESS,
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' }, accounts: { acct1: { accountCapabilities: {} } },
    }))
    const downloads = vi.spyOn(JmapClient.prototype, 'downloadBlob')
    let answer!: (response: Response) => void
    server.route(`GET ${JMAP}/jmap/download/acct1/blob-quick/quick.png`, () => new Response(PNG))
    server.route(`GET ${JMAP}/jmap/download/acct1/blob-slow/slow.png`, () => new Promise<Response>((resolve) => { answer = resolve }))
    render(App)
    await open('m-phone')
    await waitFor(() => expect(messageRoot()!.querySelectorAll('img')).toHaveLength(1))
    await waitFor(() => expect(answer).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: /^Back/ }))
    expect(messageRoot()).toBeNull()
    expect(dropped).toEqual(['blob:stored/1'])
    answer(new Response(PNG))
    expect(await Promise.all(downloads.mock.results.map((download) => download.value))).toEqual([PNG, PNG])
    await new Promise((resolve) => setTimeout(resolve))
    expect(made).toBe(1)
    downloads.mockRestore()
    expect(document.querySelector('.reading-body')?.textContent?.trim()).toBe('')
    for (const turn of turns) turn({ matches: true } as MediaQueryListEvent)
    await waitFor(() => expect(messageRoot()?.textContent).toContain('Hello'))
  })

  it('says when a message is too long to show in full', async () => {
    server.messages = [html('m-long', 2, '<i>a</i>'.repeat(13_000)), html('m-short', 1, '<i>a</i>')]
    render(App)
    await open('m-short')
    expect(screen.queryByText('This message is too long to show in full.')).toBeNull()
    await open('m-long')
    expect(await screen.findByText('This message is too long to show in full.')).toBeTruthy()
  })

  it('is drawn again with dark colours when the theme changes', async () => {
    server.messages = [html('m-paper', 1, '<p style="color:#000">Hello</p>')]
    render(App)
    await open('m-paper')
    const paper = () => document.querySelector('.message-body')?.classList.contains('paper')
    expect(paper()).toBe(false)
    await openSettings()
    await fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    await fireEvent.click(screen.getByRole('button', { name: /^Inbox/ }))
    await open('m-paper')
    expect(paper()).toBe(true)
  })
})
