import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import * as openpgp from 'openpgp'
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { READABLE_COPY_WARNING } from '../src/lib/drafts.svelte'
import { decryptBytes } from '../src/lib/pgp'
import { COPY_PENDING_KEYWORD, COPY_WAITING_KEYWORD, SENT_COPY_KEYWORD, keyKeyword } from '../src/lib/sentCopies'
import { wkdHash } from '../src/lib/wkd'
import { ACCOUNT_API, ADDRESS, FakeServer, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'
import { openSettings } from './support/ui'

vi.hoisted(() => {
  globalThis.Uint8Array = Object.getPrototypeOf(Buffer.prototype).constructor
})

type Call = [string, Record<string, unknown>, string]

const RAW = `From: <${ADDRESS}>\r\nTo: <ana@elsewhere.example.test>\r\nSubject: Harbour\r\nMessage-ID: <left@mail.example.test>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nMeet at the harbour 5531`

let key: { privateKey: openpgp.PrivateKey; publicKey: openpgp.PublicKey }
let server: FakeServer
let uploads: string[]
let jmapCalls: Call[]
let keyPublished: boolean

beforeAll(async () => {
  key = await openpgp.generateKey({ type: 'ecc', curve: 'curve25519Legacy', userIDs: [{ name: 'Test', email: ADDRESS }], format: 'object' })
})

beforeEach(async () => {
  window.localStorage.clear()
  uploads = []
  jmapCalls = []
  keyPublished = true
  server = new FakeServer()
  server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () =>
    json({ primaryAddress: ADDRESS, aliases: [], customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 1e9, pgpFingerprint: key.publicKey.getFingerprint().toUpperCase() }),
  )
  server.route(`GET ${ACCOUNT_API}/v1/mail/key-pins`, () => json({ version: 0, sealed: null }))
  const [local, domain] = ADDRESS.split('@')
  server.route(`GET ${ACCOUNT_API}/.well-known/openpgpkey/${domain}/hu/${await wkdHash(local)}`, () => (keyPublished ? new Response(key.publicKey.write() as BodyInit) : json({}, 500)))
  server.route(`GET ${JMAP}/jmap/session`, () =>
    json({
      apiUrl: `${JMAP}/jmap/api`,
      uploadUrl: `${JMAP}/jmap/upload/{accountId}/`,
      downloadUrl: `${JMAP}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
      username: ADDRESS,
      primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' },
      accounts: { acct1: { accountCapabilities: { 'urn:ietf:params:jmap:submission': { maxDelayedSend: 2_592_000, submissionExtensions: { FUTURERELEASE: [] } } } } },
    }),
  )
  server.route(`POST ${JMAP}/jmap/upload/acct1/`, async (_url, init) => {
    uploads.push(await (init.body as Blob).text())
    return json({ blobId: `up${uploads.length}`, size: uploads.at(-1)?.length })
  })
  server.route(`GET ${JMAP}/jmap/download/acct1/bl-left/message.eml`, () => new Response(RAW))
  startLiveSession(server)
})

afterEach(() => {
  cleanup()
  endLiveSession()
})

function jmap(answer: (call: Call) => Record<string, unknown> | null): void {
  server.route(`POST ${JMAP}/jmap/api`, (_url, _init, body) => {
    const { methodCalls } = body as { methodCalls: Call[] }
    jmapCalls.push(...methodCalls)
    const answers = methodCalls.map((call) => answer(call))
    if (answers.some((item) => item === null)) return server.handleJmap(body)
    return json({ methodResponses: methodCalls.map(([name, , tag], index) => [name, answers[index], tag]) })
  })
}

async function signIn(): Promise<void> {
  render(App)
  await waitFor(() => expect(screen.getAllByRole('button', { name: /Account menu/ }).length).toBeGreaterThan(0))
}

describe('Encrypted copies in the app', () => {
  it('finishes a copy that was left readable when mail opens, even while locked', async () => {
    const left = {
      id: 'left', threadId: 't1', blobId: 'bl-left', mailboxIds: { 'mb-sent': true }, keywords: { $seen: true, [COPY_PENDING_KEYWORD]: true },
      from: [{ email: ADDRESS }], to: [{ email: 'ana@elsewhere.example.test' }], messageId: ['left@mail.example.test'], subject: 'Harbour',
      sentAt: '2026-12-20T10:00:00Z', receivedAt: '2026-12-20T10:00:01Z',
    }
    let saved = false
    jmap(([name, args, tag]) => {
      if (name === 'Email/query' && JSON.stringify(args.filter).includes(COPY_PENDING_KEYWORD)) return { ids: ['left'] }
      if (name === 'Email/query' && JSON.stringify(args.filter).includes(COPY_WAITING_KEYWORD)) return { ids: [] }
      if (tag === 'g1') return { list: [] }
      if (name === 'EmailSubmission/query' && tag === 'q3') return { ids: ['sub'] }
      if (name === 'EmailSubmission/get' && tag === 'g3') return { list: [{ id: 'sub', emailId: 'left', undoStatus: 'final' }] }
      if (name === 'Email/get' && (args['#ids'] as { resultOf?: string } | undefined)?.resultOf === 'q0' && Array.isArray(args.properties) && args.properties.includes('sentAt')) return { list: [left] }
      if (name === 'Email/get' && tag === 'e0' && Array.isArray(args.ids) && args.ids[0] === 'left') return { list: [left] }
      if (name === 'Thread/get' && args['#ids']) return { list: [{ id: 't1', emailIds: ['left', 'copy'] }] }
      if (name === 'Email/get' && tag === 'e1') {
        const copy = { id: 'copy', messageId: left.messageId, mailboxIds: left.mailboxIds, keywords: { $seen: true, [SENT_COPY_KEYWORD]: true, [keyKeyword(key.publicKey.getFingerprint())]: true } }
        return { state: `s${Number(saved)}`, list: saved ? [left, copy] : [left] }
      }
      if (name === 'Email/import') {
        saved = true
        return { created: { s0: { id: 'copy' } } }
      }
      if (name === 'Email/set' && Array.isArray(args.destroy)) return { destroyed: args.destroy }
      return null
    })
    await signIn()
    await waitFor(() => expect(jmapCalls.some(([name, args]) => name === 'Email/set' && (args.destroy as string[] | undefined)?.includes('left'))).toBe(true))
    expect(uploads).toHaveLength(1)
    expect(uploads[0]).not.toContain('harbour 5531')
    const armored = uploads[0].slice(uploads[0].indexOf('-----BEGIN'), uploads[0].indexOf('-----END PGP MESSAGE-----') + 25)
    expect(new TextDecoder().decode((await decryptBytes(armored, key.privateKey)).data)).toContain('Meet at the harbour 5531')
  })

  it.each([
    ['sends with an encrypted copy while locked', true],
    ['asks first when the key cannot be fetched', false],
  ])('%s', async (_label, published) => {
    keyPublished = published
    jmap(([name]) => (name === 'Email/import' ? { created: { s0: { id: 'copy' } } } : null))
    await signIn()
    await fireEvent.click(screen.getAllByRole('button', { name: 'Compose' })[0])
    const to = document.querySelector('.composer input') as HTMLInputElement
    await fireEvent.input(to, { target: { value: 'ana@elsewhere.example.test' } })
    await fireEvent.keyDown(to, { key: 'Enter' })
    await fireEvent.input(screen.getByRole('textbox', { name: 'Subject' }), { target: { value: 'Harbour' } })
    const why = await screen.findByRole('button', { name: 'Not end-to-end encrypted' })
    await fireEvent.click(why)
    expect(screen.getByText("Sesame can read this message while it's being sent. Your copy in Sent is stored encrypted.")).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Send' }))
    if (published) {
      await waitFor(() => expect(jmapCalls.some(([name]) => name === 'Email/import')).toBe(true))
      expect(server.submissions).toHaveLength(1)
      expect(uploads[0]).toContain('multipart/encrypted')
      return
    }
    expect(await screen.findByText(READABLE_COPY_WARNING)).toBeTruthy()
    expect(document.querySelector('.composer')?.textContent).not.toContain('Your copy in Sent is stored encrypted.')
    expect(server.submissions).toHaveLength(0)
  })

  it('says in Settings what is stored encrypted and what is not', async () => {
    await signIn()
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: /Encryption/ }))
    expect(await screen.findByText(/The text of mail you receive and send here is stored encrypted\. Subjects, addresses and older sent mail aren't\./)).toBeTruthy()
    expect(await screen.findByText(/Drafts you write while it's locked aren't encrypted\./)).toBeTruthy()
  })

  it('does not say sent mail is stored encrypted to a person without a key', async () => {
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () => json({ primaryAddress: ADDRESS, aliases: [], customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 1e9 }))
    await signIn()
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: /Encryption/ }))
    expect(await screen.findByText('Create your key')).toBeTruthy()
    expect(screen.getByText("Mail you send isn't stored encrypted until you create a key.")).toBeTruthy()
    expect(document.body.textContent).not.toMatch(/stored encrypted\. Subjects/)
  })
})
