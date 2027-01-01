// @vitest-environment node
import { JSDOM } from 'jsdom'
import * as openpgp from 'openpgp'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { KeyPinConflictError, type SealedKeyPins } from '../src/lib/accountApi'
import { DraftManager, KEY_CHANGED_AGAIN_MESSAGE, QUOTE_WARNING, FILES_WARNING, REATTACH_MESSAGE, SEALED_WARNING, partlyCanceledMessage, type DraftDeps } from '../src/lib/drafts.svelte'
import {
  RecipientKeyring,
  buildEncryptedSend,
  evaluateSecurity,
  isOwnAddress,
  keepDecrypted,
  lockMessages,
  sameEncryptedSource,
  openEncryptedMessage,
  openSealedDraftMessage,
  readEncryptedMessage,
  sealedDraftFrom,
  type E2eeContext,
  type SecurityPlan,
} from '../src/lib/e2ee'
import { collectEncryptedArmor, exportMessageToEml, exportMessagesToMbox, leftOutMessage } from '../src/lib/export'
import { ATTACHMENT_SIZE_MESSAGE, GROUP_MAYBE_SENT_MESSAGE, GROUP_NEEDS_HOLD_MESSAGE, JmapClient } from '../src/lib/jmap'
import { buildReplyQuote } from '../src/lib/composeHtml'
import { KEY_NOT_PUBLISHED_MESSAGE, KeyActivationError, KeySession, MAILBOX_NOT_READY_MESSAGE, PINS_UNAVAILABLE_MESSAGE, PUBLISHED_CHECK_MESSAGE, type KeySessionDrafts, type PinCarryStore } from '../src/lib/keySession'
import { KeyPinStore, MAX_SEALED_PIN_BYTES, PinChangedError, formatPinMark, openPinCarry, parsePinMark, sealPinCarry, type PinApi, type PinMark, type PinMarks } from '../src/lib/keyPins'
import { MAX_MIME_PARTS, buildEncryptedMessage, buildInnerMime, buildSealedDraftMime, encodeWords, parseMime, parseSealedDraft } from '../src/lib/mime'
import { NOTICE_WITH_ACTION_MS, NoticeCenter } from '../src/lib/notices.svelte'
import { checkRecipientKey, checkOwnKey, decryptBytes, encryptBytes } from '../src/lib/pgp'
import { SessionGuard } from '../src/lib/sessionGuard'
import type { MailMessage } from '../src/lib/types'
import { lookupWkdKey, wkdHash, wkdUrl, type WkdResult } from '../src/lib/wkd'
import { SendingModel } from './support/sendingModel'

const OWN = 'mira@mail.example.test'
const LENA = 'lena@mail.example.test'
const KAI = 'kai@mail.example.test'
const PAT = 'pat@mail.example.test'
const BASE = 'https://mail.example.test'

type Pair = { privateKey: openpgp.PrivateKey; publicKey: openpgp.PublicKey }

async function makeKey(email: string, extra: Partial<Parameters<typeof openpgp.generateKey>[0]> = {}): Promise<Pair> {
  const { privateKey, publicKey } = await openpgp.generateKey({
    type: 'ecc',
    curve: 'curve25519Legacy',
    userIDs: [{ name: 'Test', email }],
    format: 'object',
    ...extra,
  } as Parameters<typeof openpgp.generateKey>[0] & { format: 'object' })
  return { privateKey, publicKey }
}

let own: Pair
let lena: Pair
let kai: Pair
let kaiOld: Pair
let pat: Pair
let stranger: Pair

beforeAll(async () => {
  const { window } = new JSDOM('')
  Object.assign(globalThis, { DOMParser: window.DOMParser, Node: window.Node })
  ;[own, lena, kai, kaiOld, pat, stranger] = await Promise.all([
    makeKey(OWN),
    makeKey(LENA),
    makeKey(KAI),
    makeKey(KAI),
    makeKey(PAT),
    makeKey('stranger@example.test'),
  ])
})

afterEach(() => {
  vi.useRealTimers()
})

function memoryPinApi(initial: SealedKeyPins = { version: 0, sealed: null }) {
  let state = { ...initial }
  const puts: Array<{ version: number; sealed: string }> = []
  const api: PinApi & { state: () => SealedKeyPins; set: (next: SealedKeyPins) => void; puts: typeof puts; failNext?: boolean } = {
    async getKeyPins() {
      return { ...state }
    },
    async putKeyPins(version, sealed) {
      if (api.failNext) {
        api.failNext = false
        throw new Error('Network down')
      }
      if (version !== state.version) throw new KeyPinConflictError()
      puts.push({ version, sealed })
      state = { version: state.version + 1, sealed }
      return { ...state }
    },
    state: () => state,
    set: (next) => {
      state = next
    },
    puts,
  }
  return api
}

function memoryMarks(start: Record<string, number> = {}): PinMarks & { values: Record<string, PinMark> } {
  const values: Record<string, PinMark> = Object.fromEntries(Object.entries(start).map(([account, seq]) => [account, { seq, digest: '' }]))
  return {
    values,
    read: (account) => values[account] ?? { seq: 0, digest: '' },
    write: (account, mark) => {
      values[account] = mark
    },
  }
}

const directory = new Map<string, WkdResult>()

function lookup(address: string): Promise<WkdResult> {
  return Promise.resolve(directory.get(address) ?? { status: 'none' })
}

async function context(options: { api?: ReturnType<typeof memoryPinApi>; marks?: PinMarks; pins?: Record<string, string>; gen?: number; key?: Pair } = {}): Promise<E2eeContext> {
  const key = options.key ?? own
  const api = options.api ?? memoryPinApi()
  const pins = new KeyPinStore({ api, account: OWN, ownKey: key.privateKey, ownPublic: key.publicKey, marks: options.marks ?? memoryMarks() })
  await pins.load()
  for (const [address, fp] of Object.entries(options.pins ?? {})) await pins.pin(address, fp, undefined)
  const keyring = new RecipientKeyring({ lookup, pins: () => pins })
  return { gen: options.gen ?? 1, account: OWN, ownKey: key.privateKey, ownPublic: key.publicKey, ownUsable: await checkOwnKey(key.privateKey), pins, keyring }
}

function publish(address: string, key: openpgp.PublicKey): void {
  directory.set(address, { status: 'found', bytes: key.write() })
}

function fingerprint(pair: Pair): string {
  return pair.publicKey.getFingerprint().toUpperCase()
}

type Call = [string, Record<string, unknown>, string]

function fakeEngine(options: { api?: (calls: Call[]) => unknown[]; maxSizeUpload?: number; onUpload?: (body: string) => void; futureRelease?: boolean } = {}) {
  const calls: Call[][] = []
  const uploads: string[] = []
  let blob = 0
  const fetchImpl = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const url = String(input)
    if (url.endsWith('/jmap/session')) {
      return new Response(
        JSON.stringify({
          apiUrl: `${BASE}/jmap/api`,
          uploadUrl: `${BASE}/jmap/upload/{accountId}/`,
          downloadUrl: `${BASE}/jmap/download/{accountId}/{blobId}/{name}?type={type}`,
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' },
          capabilities: { 'urn:ietf:params:jmap:core': { maxSizeUpload: options.maxSizeUpload ?? 50_000_000 } },
          accounts: {
            acct1: {
              accountCapabilities: {
                'urn:ietf:params:jmap:submission':
                  options.futureRelease === false
                    ? { maxDelayedSend: 0, submissionExtensions: {} }
                    : { maxDelayedSend: 2592000, submissionExtensions: { FUTURERELEASE: [] } },
              },
            },
          },
        }),
        { status: 200 },
      )
    }
    if (url.includes('/jmap/upload/')) {
      const body = init.body instanceof Blob ? await init.body.text() : String(init.body)
      uploads.push(body)
      options.onUpload?.(body)
      blob += 1
      return new Response(JSON.stringify({ blobId: `blob${blob}`, size: body.length }), { status: 200 })
    }
    const payload = JSON.parse(String(init.body)) as { methodCalls: Call[] }
    calls.push(payload.methodCalls)
    const responses = options.api?.(payload.methodCalls) ?? defaultApi(payload.methodCalls)
    return new Response(JSON.stringify({ methodResponses: responses }), { status: 200 })
  }) as typeof fetch
  return { client: new JmapClient(BASE, 'token', fetchImpl), calls, uploads }
}

function defaultApi(methodCalls: Call[]): unknown[] {
  return methodCalls.map(([name, args, id]) => {
    if (name === 'Identity/get') return [name, { list: [{ id: 'id1', email: OWN }] }, id]
    if (name === 'Email/import') {
      const emails = args.emails as Record<string, unknown>
      return [name, { created: Object.fromEntries(Object.keys(emails).map((key) => [key, { id: `em-${key}` }])) }, id]
    }
    if (name === 'EmailSubmission/set') {
      const create = (args.create ?? {}) as Record<string, unknown>
      const update = (args.update ?? {}) as Record<string, unknown>
      return [
        name,
        {
          created: Object.fromEntries(Object.keys(create).map((key) => [key, { id: `sub-${key}` }])),
          updated: Object.fromEntries(Object.keys(update).map((key) => [key, null])),
        },
        id,
      ]
    }
    if (name === 'Email/set') {
      const create = (args.create ?? {}) as Record<string, unknown>
      const update = (args.update ?? {}) as Record<string, unknown>
      return [
        name,
        {
          created: Object.fromEntries(Object.keys(create).map((key) => [key, { id: `plain-${key}` }])),
          updated: Object.fromEntries(Object.keys(update).map((key) => [key, null])),
          destroyed: (args.destroy as string[] | undefined) ?? [],
        },
        id,
      ]
    }
    return [name, {}, id]
  })
}

function managerWith(client: JmapClient | null, ctx: () => E2eeContext | null, patch: Partial<DraftDeps> = {}) {
  const notices = new NoticeCenter()
  const guard = new SessionGuard()
  const deps: DraftDeps = {
    client: () => client,
    mailboxIds: () => ({ inbox: 'mb-in', sent: 'mb-sent', drafts: 'mb-drafts', archive: 'mb-arch', trash: 'mb-trash' }),
    displayName: () => 'Mira',
    signature: () => '',
    defaultFrom: () => OWN,
    undoSeconds: () => 0,
    canHold: () => true,
    composeExpanded: () => false,
    notices,
    guard,
    local: { upsertDraft: vi.fn(), remove: vi.fn(), addSent: vi.fn() },
    afterSend: vi.fn(async () => undefined),
    e2ee: { context: ctx, isCurrent: (gen) => ctx()?.gen === gen, canSubmit: (gen) => ctx()?.gen === gen },
    ...patch,
  }
  return { manager: new DraftManager(deps), notices, guard }
}

async function settle(manager: DraftManager, key: string): Promise<void> {
  await manager.refreshSecurity(key)
}

function armorFrom(raw: string): string {
  const start = raw.indexOf('-----BEGIN PGP MESSAGE-----')
  const end = raw.indexOf('-----END PGP MESSAGE-----') + '-----END PGP MESSAGE-----'.length
  return raw.slice(start, end)
}

async function canDecrypt(raw: string, key: openpgp.PrivateKey): Promise<boolean> {
  try {
    await decryptBytes(armorFrom(raw), key)
    return true
  } catch {
    return false
  }
}

function methodNames(calls: Call[][]): string[] {
  return calls.flat().map((call) => call[0])
}

describe('Recipient key checks', () => {
  it('accepts a valid key and refuses mismatched, expired, revoked, sign-only, extra, private, garbage and oversized keys', async () => {
    expect((await checkRecipientKey(lena.publicKey.write(), LENA)).ok).toBe(true)
    expect((await checkRecipientKey(lena.publicKey.write(), 'LENA@mail.example.test')).ok).toBe(true)
    expect(await checkRecipientKey(lena.publicKey.write(), KAI)).toEqual({ ok: false, reason: 'user-id' })

    const expired = await makeKey(LENA, { keyExpirationTime: 1, date: new Date(Date.now() - 60_000) })
    expect(await checkRecipientKey(expired.publicKey.write(), LENA)).toEqual({ ok: false, reason: 'primary' })

    const revoked = await openpgp.revokeKey({ key: (await makeKey(LENA)).privateKey, format: 'object' })
    expect(await checkRecipientKey(revoked.publicKey.write(), LENA)).toEqual({ ok: false, reason: 'primary' })

    const signOnly = await makeKey(LENA, { subkeys: [{ sign: true }] })
    expect(await checkRecipientKey(signOnly.publicKey.write(), LENA)).toEqual({ ok: false, reason: 'encryption' })

    const twoKeys = new Uint8Array([...lena.publicKey.write(), ...kai.publicKey.write()])
    expect(await checkRecipientKey(twoKeys, LENA)).toEqual({ ok: false, reason: 'count' })

    expect(await checkRecipientKey(lena.privateKey.write(), LENA)).toEqual({ ok: false, reason: 'private' })
    expect(await checkRecipientKey(new Uint8Array([1, 2, 3, 4]), LENA)).toEqual({ ok: false, reason: 'unreadable' })
    expect(await checkRecipientKey(new Uint8Array(70 * 1024), LENA)).toEqual({ ok: false, reason: 'unreadable' })
    const padded = new TextEncoder().encode(lena.publicKey.armor() + '\n'.repeat(70 * 1024))
    expect(await checkRecipientKey(padded, LENA)).toEqual({ ok: false, reason: 'unreadable' })
    expect((await checkRecipientKey(new TextEncoder().encode(lena.publicKey.armor() + '\n'.repeat(1024)), LENA)).ok).toBe(true)
  })

  it('refuses a key whose matching user ID is revoked', async () => {
    const pair = await makeKey(LENA, { userIDs: [{ email: LENA }, { email: 'other@example.test' }] })
    const index = pair.privateKey.users.findIndex((user) => user.userID?.email === LENA)
    pair.privateKey.users[index] = await pair.privateKey.users[index].revoke(pair.privateKey.keyPacket as openpgp.SecretKeyPacket)
    const publicKey = pair.privateKey.toPublic()
    expect(await checkRecipientKey(publicKey.write(), LENA)).toEqual({ ok: false, reason: 'user-id' })
  })

  it('makes a recipient with an unusable key count as having no usable key', async () => {
    directory.set('bad@mail.example.test', { status: 'found', bytes: lena.publicKey.write() })
    const ctx = await context()
    const plan = await evaluateSecurity(ctx, ['bad@mail.example.test'], [], [])
    expect(plan.view).toEqual({ state: 'plain', reasons: ["bad@mail.example.test has a key that can't be used."] })
  })
})

describe('WKD lookups', () => {
  it('computes the WKD hash from the spec example and keeps lookups on the account origin', async () => {
    expect(await wkdHash('Joe.Doe')).toBe('iy9q119eutrkn8s1mk4r39qejnbu3n5q')
    expect(await wkdUrl(BASE, 'Joe.Doe@Example.ORG')).toBe(`${BASE}/.well-known/openpgpkey/example.org/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q`)
    expect(await wkdUrl(BASE, 'a@b@evil.test/x')).toBeNull()
    expect(await wkdUrl(BASE, 'joe@../../evil')).toBeNull()
  })

  it('omits credentials, refuses redirects and sorts replies into found, none, invalid and failed', async () => {
    const seen: RequestInit[] = []
    const reply = (response: Response) =>
      (async (_input: RequestInfo | URL, init?: RequestInit) => {
        seen.push(init ?? {})
        return response
      }) as typeof fetch
    expect((await lookupWkdKey(BASE, LENA, { fetchImpl: reply(new Response(new Uint8Array(lena.publicKey.write()), { status: 200 })) })).status).toBe('found')
    expect(seen[0]).toMatchObject({ credentials: 'omit', redirect: 'error', cache: 'no-store' })
    expect((await lookupWkdKey(BASE, LENA, { fetchImpl: reply(new Response('', { status: 404 })) })).status).toBe('none')
    expect((await lookupWkdKey(BASE, LENA, { fetchImpl: reply(new Response('', { status: 429 })) })).status).toBe('failed')
    expect((await lookupWkdKey(BASE, LENA, { fetchImpl: reply(new Response(new Uint8Array(65 * 1024), { status: 200 })) })).status).toBe('invalid')
  })
})

describe('Missing keys, failed lookups and timeouts', () => {
  it('says not end-to-end encrypted with the reason when a key is missing or the lookup fails or times out', async () => {
    publish(LENA, lena.publicKey)
    directory.set('down@mail.example.test', { status: 'failed' })
    const ctx = await context()
    expect((await evaluateSecurity(ctx, [LENA], [], [])).view).toEqual({ state: 'e2ee' })
    expect((await evaluateSecurity(ctx, [LENA, 'nobody@example.test'], [], [])).view).toEqual({
      state: 'plain',
      reasons: ['nobody@example.test has no key.'],
    })
    expect((await evaluateSecurity(ctx, ['down@mail.example.test'], [], [])).view).toEqual({
      state: 'plain',
      reasons: ["Couldn't check the key for down@mail.example.test."],
    })
    const hanging = (async (_input: RequestInfo | URL, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => init?.signal?.addEventListener('abort', () => reject(new Error('aborted'))))) as typeof fetch
    expect((await lookupWkdKey(BASE, LENA, { fetchImpl: hanging, timeoutMs: 20 })).status).toBe('failed')
  })

  it('sends a readable message with an encrypted copy when the composer said not end-to-end encrypted', async () => {
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['nobody@example.test'], subject: 'Hi', html: '<p>Plain hello</p>' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view.state).toBe('plain')
    await manager.send(draft.key)
    expect(uploads).toHaveLength(1)
    expect(await canDecrypt(uploads[0], own.privateKey)).toBe(true)
    const names = methodNames(calls)
    expect(names.indexOf('EmailSubmission/set')).toBeGreaterThan(-1)
    expect(names.indexOf('Email/import')).toBeGreaterThan(names.indexOf('EmailSubmission/set'))
    const create = calls.flat().find(([name]) => name === 'Email/set')?.[1].create as { d0: { bodyValues: { text: { value: string } } } }
    expect(create.d0.bodyValues.text.value).toBe('Plain hello')
  })

  it('never falls back to plaintext when the composer said end-to-end encrypted and the encrypted send fails', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) =>
          name === 'Identity/get'
            ? [name, { list: [{ id: 'id1', email: OWN }] }, id]
            : name === 'Email/import'
              ? [name, { notCreated: { m0: { type: 'invalidEmail' } } }, id]
              : [name, { notCreated: { sm: { type: 'invalidProperties' } } }, id],
        ),
    })
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>Secret plan</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    const createdPlain = calls.flat().some(([name, args]) => name === 'Email/set' && args.create)
    expect(createdPlain).toBe(false)
    expect(manager.visible[0]?.error).toBe('The message was not sent.')
  })
})

describe('Plaintext sends the composer did not announce', () => {
  it('asks before sending plaintext when Send was pressed while keys were still being checked', async () => {
    const ctx = await context()
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['nobody@example.test'], subject: 'Hi', html: '<p>hi</p>' })
    expect(manager.find(draft.key)?.security.view.state).toBe('checking')
    await manager.send(draft.key)
    expect(manager.find(draft.key)?.prompt).toBe('plain-confirm')
    expect(manager.find(draft.key)?.plainWarnings).toEqual(['nobody@example.test has no key.'])
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
    await manager.send(draft.key, undefined, { confirmPlain: true })
    expect(methodNames(calls)).toContain('EmailSubmission/set')
  })

  it('checks keys again at Send and asks when an encrypted plan turned plain', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view.state).toBe('e2ee')
    directory.delete(LENA)
    ctx.keyring.forget(LENA)
    await manager.send(draft.key)
    expect(manager.find(draft.key)?.prompt).toBe('plain-confirm')
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('warns and asks before sending plaintext to someone whose saved key is gone', async () => {
    const ctx = await context({ pins: { [LENA]: fingerprint(lena) } })
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    const view = manager.find(draft.key)?.security.view
    expect(view).toEqual({ state: 'plain', reasons: [`${LENA} had a saved key that can't be used now.`], confirm: true })
    await manager.send(draft.key)
    expect(manager.find(draft.key)?.prompt).toBe('plain-confirm')
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
    directory.set(LENA, { status: 'failed' })
    ctx.keyring.forget(LENA)
    expect(await ctx.keyring.resolve(LENA)).toEqual({ status: 'failed', address: LENA, pinned: fingerprint(lena) })
    directory.delete(LENA)
  })
})

describe('Encrypted sends', () => {
  it('uploads only multipart/encrypted copies, with no plaintext body or attachment leaving the browser', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Plans', html: '<p>The vault code is quince-7781</p>' })
    await manager.attach(draft.key, [new File(['attachment secret quince-5521'], 'notes.txt', { type: 'text/plain' })])
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view.state).toBe('e2ee')
    await manager.send(draft.key)
    expect(uploads).toHaveLength(1)
    const raw = uploads[0]
    expect(raw).toMatch(/Content-Type: multipart\/encrypted; protocol="application\/pgp-encrypted"/)
    const everything = uploads.join('\n') + JSON.stringify(calls)
    expect(everything).not.toContain('quince-7781')
    expect(raw).toMatch(/^Subject: \[\.\.\.\]\r?$/m)
    expect(uploads.join('\n')).not.toContain('Plans')
    expect(everything).not.toContain('quince-5521')
    expect(everything).not.toContain(btoa('attachment secret quince-5521'))
    expect(methodNames(calls)).toEqual(expect.arrayContaining(['Email/import', 'EmailSubmission/set']))
    const opened = await decryptBytes(armorFrom(raw), lena.privateKey, own.publicKey)
    expect(opened.verified).toBe(true)
    const body = parseMime(opened.data)
    expect(body.protectedSubject).toBe('Plans')
    expect(body.html).toContain('quince-7781')
    expect(new TextDecoder().decode(body.attachments[0].bytes)).toBe('attachment secret quince-5521')
    expect(await canDecrypt(raw, own.privateKey)).toBe(true)
  })

  it('encrypts the To and Cc copy without Bcc keys and gives each Bcc person a separate copy without a Bcc header', async () => {
    publish(LENA, lena.publicKey)
    publish(KAI, kai.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], cc: [KAI], bcc: [PAT], subject: 'Group', html: '<p>hello</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(uploads).toHaveLength(2)
    const [main, copy] = uploads
    expect(await canDecrypt(main, lena.privateKey)).toBe(true)
    expect(await canDecrypt(main, kai.privateKey)).toBe(true)
    expect(await canDecrypt(main, pat.privateKey)).toBe(false)
    expect(await canDecrypt(copy, pat.privateKey)).toBe(true)
    expect(await canDecrypt(copy, lena.privateKey)).toBe(false)
    expect(await canDecrypt(copy, kai.privateKey)).toBe(false)
    expect(await canDecrypt(copy, own.privateKey)).toBe(true)
    expect(copy).not.toMatch(/^Bcc:/m)
    const submit = calls.flat().find(([name]) => name === 'EmailSubmission/set') as Call
    const create = submit[1].create as Record<string, { envelope: { rcptTo: Array<{ email: string }> } }>
    expect(create.sm.envelope.rcptTo.map((r) => r.email)).toEqual([LENA, KAI])
    expect(create.sc0.envelope.rcptTo.map((r) => r.email)).toEqual([PAT])
  })

  it('cancels and deletes every created copy when one copy fails', async () => {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, args, id]) => {
          if (name === 'EmailSubmission/set' && args.create) {
            return [name, { created: { sm: { id: 'sub-main' } }, notCreated: { sc0: { type: 'forbiddenToSend' } } }, id]
          }
          return defaultApi([[name, args, id]])[0]
        }),
    })
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Group', html: '<p>hello</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    const flat = calls.flat()
    const cancel = flat.find(([name, args]) => name === 'EmailSubmission/set' && args.update) as Call
    expect(cancel[1].update).toEqual({ 'sub-main': { undoStatus: 'canceled' } })
    const destroy = flat.find(([name, args]) => name === 'Email/set' && args.destroy) as Call
    expect(destroy[1].destroy).toEqual(['em-m0', 'em-c0'])
    expect(manager.visible[0]?.error).toBe('The message was not sent.')
  })
})

describe('Recipients the mail server refused', () => {
  const NOBODY = 'nobody@mail.example.test'

  function refusing(addresses: string[], extra: (call: Call) => unknown = () => undefined, reply = '550 5.1.1 Mailbox does not exist.') {
    const envelopes = new Map<string, string[]>()
    const checks: string[][] = []
    const engine = fakeEngine({
      futureRelease: true,
      api: (methodCalls) =>
        methodCalls.map((call) => {
          const [name, args, id] = call
          const special = extra(call)
          if (special) return special
          if (name === 'EmailSubmission/set' && args.create) {
            for (const [key, value] of Object.entries(args.create as Record<string, { envelope: { rcptTo: Array<{ email: string }> } }>)) {
              envelopes.set(`sub-${key}`, value.envelope.rcptTo.map((item) => item.email))
            }
          }
          if (name === 'EmailSubmission/get') {
            checks.push(args.ids as string[])
            const ids = (args.ids as string[]).map((item) => item.replace('#', 'sub-'))
            const status = (email: string) => (addresses.includes(email) ? { delivered: 'no', smtpReply: reply } : { delivered: 'unknown', smtpReply: '250 2.1.5 Queued' })
            return [name, { list: ids.map((item) => ({ id: item, deliveryStatus: Object.fromEntries((envelopes.get(item) ?? []).map((email) => [email, status(email)])) })) }, id]
          }
          return defaultApi([call])[0]
        }),
    })
    return { ...engine, checks }
  }

  async function plain(engine: ReturnType<typeof refusing>, to: string[], patch: Partial<DraftDeps> = {}) {
    const { manager, notices } = managerWith(engine.client, () => null, patch)
    const draft = manager.openNew()
    manager.update(draft.key, { to, subject: 'Plain', html: '<p>hello</p>' })
    await manager.send(draft.key)
    return { manager, notices }
  }

  it('puts the message back in Drafts and names the address when nobody can get it', async () => {
    const engine = refusing([NOBODY])
    const { manager, notices } = await plain(engine, [NOBODY])
    expect(notices.error).toBe(`Not sent to ${NOBODY}. Check the address.`)
    expect(notices.notice).toBeNull()
    expect(manager.visible[0]?.serverId).toBe('plain-d0')
    expect(manager.visible[0]?.error).toContain(NOBODY)
    const back = engine.calls.flat().filter(([name, args]) => name === 'Email/set' && args.update).at(-1) as Call
    expect(back[1].update).toEqual({ 'plain-d0': { 'mailboxIds/mb-sent': null, 'mailboxIds/mb-drafts': true, 'keywords/$draft': true } })
  })

  it('says who was left out when others got it, and keeps it sent', async () => {
    const engine = refusing([NOBODY])
    const { manager, notices } = await plain(engine, [LENA, NOBODY])
    expect(notices.error).toBe(`This won't reach ${NOBODY}. Check the address.`)
    expect(manager.visible).toHaveLength(0)
    expect(engine.calls.flat().some(([name, args]) => name === 'Email/set' && args.update)).toBe(false)
  })

  it('checks after the undo delay too', async () => {
    const engine = refusing([NOBODY])
    const { notices } = await plain(engine, [LENA, NOBODY], { canHold: () => false, undoSeconds: () => 0.05 })
    await vi.waitFor(() => expect(notices.error).toContain(NOBODY))
  })

  it.each([
    ['fails', (call: Call) => (call[0] === 'EmailSubmission/get' ? ['error', { type: 'serverFail' }, call[2]] : undefined)],
    ['is malformed', (call: Call) => (call[0] === 'EmailSubmission/get' ? [call[0], { list: [null, { id: 'sub-sub0', deliveryStatus: 'no' }] }, call[2]] : undefined)],
  ])('keeps the message sent when the check %s', async (_name, extra) => {
    const engine = refusing([], extra)
    const { manager, notices } = await plain(engine, [LENA])
    expect(notices.error).toBe('')
    expect(notices.notice?.title).toBe('Accepted for sending.')
    expect(manager.visible).toHaveLength(0)
  })

  async function group(engine: ReturnType<typeof refusing>, patch: Partial<DraftDeps> = {}, bcc = [PAT], to = [LENA]) {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    publish(KAI, kai.publicKey)
    const ctx = await context()
    const { manager, notices } = managerWith(engine.client, () => ctx, patch)
    const draft = manager.openNew()
    manager.update(draft.key, { to, bcc, subject: 'Group', html: '<p>hello</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    return { manager, notices }
  }

  it.each([
    [LENA, 'sub-sc0'],
    [PAT, 'sub-sm'],
  ])('undoes only what was queued in an encrypted group when %s was refused', async (refused, queued) => {
    const engine = refusing([refused])
    const { manager, notices } = await group(engine, { undoSeconds: () => 10 })
    expect(engine.checks).toEqual([['#sm', '#sc0']])
    expect(notices.error).toBe(`This won't reach ${refused}. Check the address.`)
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    const cancel = engine.calls.flat().find(([name, args]) => name === 'EmailSubmission/set' && args.update) as Call
    expect(cancel[1].update).toEqual({ [queued]: { undoStatus: 'canceled' } })
    await vi.waitFor(() => expect(notices.notice?.title).toBe('Sending undone.'))
    expect(notices.error).toBe('')
  })

  it('reopens the message on Undo when the To copy was refused and one hidden copy already left', async () => {
    const engine = refusing([LENA], ([name, args, id]) =>
      name === 'EmailSubmission/set' && args.update ? [name, { updated: { 'sub-sc0': null }, notUpdated: { 'sub-sc1': { type: 'cannotUnsend' } } }, id] : undefined,
    )
    const { manager, notices } = await group(engine, { undoSeconds: () => 10 }, [PAT, KAI])
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    expect(notices.error).toContain(KAI)
  })

  it('names only people who may have it when Undo comes too late for a partly refused copy', async () => {
    const engine = refusing([KAI], ([name, args, id]) =>
      name === 'EmailSubmission/set' && args.update ? [name, { updated: { 'sub-sc0': null }, notUpdated: { 'sub-sm': { type: 'cannotUnsend' } } }, id] : undefined,
    )
    const { notices } = await group(engine, { undoSeconds: () => 10 }, [PAT], [LENA, KAI])
    expect(notices.error).toContain(KAI)
    notices.runAction()
    await vi.waitFor(() => expect(notices.error).toContain(LENA))
    expect(notices.error).not.toContain(KAI)
  })

  it('says who was left out of an encrypted message after the undo delay', async () => {
    const engine = refusing([KAI])
    const { notices } = await group(engine, { canHold: () => false, undoSeconds: () => 0.05 }, [], [LENA, KAI])
    await vi.waitFor(() => expect(notices.error).toBe(`This won't reach ${KAI}. Check the address.`))
  })

  it('does not claim a scheduled message was sent, and forgets the warning on Undo', async () => {
    const engine = refusing([NOBODY])
    const { manager, notices } = managerWith(engine.client, () => null)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA, NOBODY], subject: 'Later', html: '<p>hello</p>' })
    await manager.send(draft.key, new Date(Date.now() + 86_400_000))
    expect(notices.notice?.title).toBe('Scheduled')
    expect(notices.error).toBe(`This won't reach ${NOBODY}. Check the address.`)
    notices.runAction()
    await vi.waitFor(() => expect(notices.notice?.title).toBe('Sending undone.'))
    expect(notices.error).toBe('')
  })

  it('suggests trying again later for a temporary refusal', async () => {
    const { notices } = await plain(refusing([NOBODY], undefined, '451 4.4.3 Unable to verify address at this time.'), [NOBODY])
    expect(notices.error).toBe(`Not sent to ${NOBODY}. Try again later.`)
  })

  it('saves the reopened draft again when the refused message stayed in Sent', async () => {
    const engine = refusing([NOBODY], ([name, args, id]) => (name === 'Email/set' && args.update ? [name, { notUpdated: { 'plain-d0': { type: 'serverFail' } } }, id] : undefined))
    const { manager } = await plain(engine, [NOBODY])
    expect(manager.visible[0]?.saveState).not.toBe('saved')
    const before = engine.calls.length
    await manager.flush(manager.visible[0].key)
    expect(engine.calls.slice(before).flat().some(([name, args]) => name === 'Email/set' && args.create)).toBe(true)
  })

  it('reads the refusals in the same request as the send, so Undo is not delayed', async () => {
    const engine = refusing([NOBODY])
    const { notices } = await plain(engine, [LENA, NOBODY], { undoSeconds: () => 10 })
    const batch = engine.calls.find((calls) => calls.some(([name]) => name === 'EmailSubmission/set')) as Call[]
    expect(batch.map(([name]) => name)).toEqual(['Email/set', 'EmailSubmission/set', 'EmailSubmission/get'])
    expect(notices.notice?.title).toBe('Sending')
    expect(engine.calls.flat().filter(([name]) => name === 'EmailSubmission/get')).toHaveLength(1)
  })

  it('recognises a refused address on a domain written with other letters', async () => {
    const typed = 'petras@\u017euvys.test'
    const ascii = 'petras@xn--uvys-kbb.test'
    const status = ([name, args, id]: Call) =>
      name === 'EmailSubmission/get'
        ? [name, { list: (args.ids as string[]).map((item) => ({ id: item.replace('#', 'sub-'), deliveryStatus: { [ascii]: { delivered: 'no', smtpReply: '452 4.4.5 Rate limit exceeded.' } } })) }, id]
        : undefined
    const alone = await plain(refusing([], status), [typed])
    expect(alone.notices.error).toBe(`Not sent to ${typed}. Try again later.`)
    expect(alone.manager.visible).toHaveLength(1)
    const shared = await plain(refusing([], status), [LENA, typed])
    expect(shared.notices.error).toBe(`This won't reach ${typed}. Try again later.`)
  })

  it('refreshes the folders after a refusal, also after the undo delay', async () => {
    for (const patch of [{}, { canHold: () => false, undoSeconds: () => 0.05 }]) {
      const afterSend = vi.fn(async () => undefined)
      const engine = refusing([NOBODY], ([name, args, id]) => (name === 'Email/set' && args.update ? [name, { notUpdated: { 'plain-d0': { type: 'serverFail' } } }, id] : undefined))
      const { manager } = await plain(engine, [NOBODY], { ...patch, afterSend })
      await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
      expect(afterSend).toHaveBeenCalledTimes(1)
      const before = engine.calls.length
      await manager.flush(manager.visible[0].key)
      expect(engine.calls.slice(before).flat().some(([name, args]) => name === 'Email/set' && args.create)).toBe(true)
    }
  })

  it('leaves refused people out of the scheduled list', async () => {
    const sendAt = new Date(Date.now() + 86_400_000).toISOString()
    const { client } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) => {
          if (name === 'EmailSubmission/get') {
            return [name, { list: [{ id: 's1', emailId: 'e1', undoStatus: 'pending', sendAt, envelope: { rcptTo: [{ email: LENA }, { email: NOBODY }] }, deliveryStatus: { [NOBODY]: { delivered: 'no', smtpReply: '550 5.1.1 Mailbox does not exist.' } } }] }, id]
          }
          return [name, name === 'Email/get' ? { list: [{ id: 'e1', subject: 'Later' }] } : {}, id]
        }),
    })
    expect((await client.scheduledSends())[0].submissionRecipients).toEqual([[LENA]])
  })

  it('removes an encrypted group and reopens it when everyone was refused', async () => {
    const engine = refusing([LENA, PAT])
    const { manager, notices } = await group(engine)
    expect(notices.error).toBe(`Not sent to ${LENA}, ${PAT}. Check the addresses.`)
    const destroy = engine.calls.flat().find(([name, args]) => name === 'Email/set' && args.destroy) as Call
    expect(destroy[1].destroy).toEqual(['em-m0', 'em-c0'])
    expect(manager.visible[0]?.serverId).toBeNull()
  })
})

describe('Grouped sends that cannot be held or canceled', () => {
  it('refuses an encrypted send with Bcc before any upload when the server cannot hold mail', async () => {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine({ futureRelease: false })
    const { manager } = managerWith(client, () => ctx, { canHold: () => false })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Group', html: '<p>hello</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(uploads).toEqual([])
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
    expect(manager.visible[0]?.error).toBe(GROUP_NEEDS_HOLD_MESSAGE)
  })

  it('says some recipients may have the message when canceling a failed group did not work', async () => {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, args, id]) => {
          if (name === 'EmailSubmission/set' && args.create) {
            return [name, { created: { sm: { id: 'sub-main' } }, notCreated: { sc0: { type: 'forbiddenToSend' } } }, id]
          }
          if (name === 'EmailSubmission/set' && args.update) return [name, { notUpdated: { 'sub-main': { type: 'cannotUnsend' } } }, id]
          return defaultApi([[name, args, id]])[0]
        }),
    })
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Group', html: '<p>hello</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(calls.flat().some(([name, args]) => name === 'Email/set' && args.destroy)).toBe(false)
    expect(manager.visible[0]?.error).toBe(GROUP_MAYBE_SENT_MESSAGE)
    expect(manager.visible[0]?.serverId).toBeNull()
  })
})

describe('Size after encryption', () => {
  it('refuses an encrypted message over the upload limit before any upload', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, uploads } = fakeEngine({ maxSizeUpload: 4000 })
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Big', html: '<p>x</p>' })
    await manager.attach(draft.key, [new File([new Uint8Array(3000).fill(65)], 'big.bin')])
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(uploads).toEqual([])
    expect(manager.visible[0]?.error).toBe(ATTACHMENT_SIZE_MESSAGE)
  })
})

describe('Key changes and pin saving', () => {
  it('blocks Send on a changed key until the user confirms, then saves the new pin before sending', async () => {
    publish(KAI, kai.publicKey)
    const ctx = await context({ pins: { [KAI]: fingerprint(kaiOld) } })
    const { client, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [KAI], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view).toMatchObject({ state: 'changed', changes: [{ address: KAI, pinned: fingerprint(kaiOld), fingerprint: fingerprint(kai) }] })
    await manager.send(draft.key)
    expect(uploads).toEqual([])
    expect(manager.find(draft.key)?.prompt).toBe('key-change')
    manager.dismissPrompt(draft.key)
    await manager.send(draft.key)
    expect(uploads).toEqual([])
    expect(ctx.pins.get(KAI)).toBe(fingerprint(kaiOld))
    await manager.confirmKeyChange(draft.key)
    expect(ctx.pins.get(KAI)).toBe(fingerprint(kai))
    expect(manager.find(draft.key)?.security.view.state).toBe('e2ee')
    await manager.send(draft.key)
    expect(uploads).toHaveLength(1)
  })

  it('pins a first-seen key before sending and sends nothing when saving the pin fails', async () => {
    publish(LENA, lena.publicKey)
    const api = memoryPinApi()
    const ctx = await context({ api })
    const { client, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    api.failNext = true
    await manager.send(draft.key)
    expect(uploads).toEqual([])
    expect(manager.visible[0]?.error).toBe('Network down')
    const retry = manager.visible[0]
    await settle(manager, retry.key)
    await manager.send(retry.key)
    expect(uploads).toHaveLength(1)
    expect(ctx.pins.get(LENA)).toBe(fingerprint(lena))
  })
})

describe('Stale lookups', () => {
  it('ignores the result for an old recipient list', async () => {
    publish(LENA, lena.publicKey)
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const ctx = await context()
    const slow = new RecipientKeyring({
      lookup: async (address) => {
        if (address === 'nobody@example.test') await gate
        return lookup(address)
      },
      pins: () => ctx.pins,
    })
    const slowCtx = { ...ctx, keyring: slow }
    const { manager } = managerWith(null, () => slowCtx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['nobody@example.test'] })
    manager.update(draft.key, { to: [LENA] })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view.state).toBe('e2ee')
    release()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(manager.find(draft.key)?.security.view.state).toBe('e2ee')
  })
})

describe('Lock during a send', () => {
  it('submits nothing when the key is locked while the message is uploading', async () => {
    publish(LENA, lena.publicKey)
    let ctx: E2eeContext | null = await context()
    const { client, calls, uploads } = fakeEngine({
      onUpload: () => {
        ctx = null
      },
    })
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(uploads).toHaveLength(1)
    expect(methodNames(calls)).not.toContain('Email/import')
    expect(manager.visible[0]?.error).toBe('Sending stopped because your key was locked.')
  })

  it('refuses to send when the composer said encrypted but the key was locked before Send', async () => {
    publish(LENA, lena.publicKey)
    const live = await context()
    let ctx: E2eeContext | null = live
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx, { e2ee: { context: () => ctx, isCurrent: () => false, canSubmit: () => false } })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(calls.flat().filter(([name]) => name !== 'Identity/get')).toEqual([])
    expect(manager.find(draft.key)?.error).toBe('Your key was locked. Unlock it to send this message.')
    ctx = null
  })

  it('cancels a browser-held encrypted send on lock and reopens the message', async () => {
    publish(LENA, lena.publicKey)
    let ctx: E2eeContext | null = await context()
    const { client, calls } = fakeEngine()
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 30, canHold: () => false })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    vi.useFakeTimers()
    await manager.send(draft.key)
    expect(manager.hasPendingSends).toBe(true)
    ctx = null
    manager.afterLock()
    expect(notices.notice?.title).toBe('Sending stopped because your key was locked.')
    expect(notices.notice?.action).toBeUndefined()
    vi.advanceTimersByTime(31_000)
    vi.useRealTimers()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(methodNames(calls)).not.toContain('Email/import')
    expect(manager.visible).toHaveLength(1)
  })

  it('clears decrypted bodies and attachments from messages on lock', () => {
    const message = {
      id: 'm1',
      pgpBlobId: 'blob1',
      textBody: 'secret',
      htmlBody: '<p>secret</p>',
      preview: 'secret',
      decryptedAttachments: [{ id: 'm1:0', name: 'a.txt', type: 'text/plain', size: 3 }],
      security: { encrypted: true, decrypted: true, signed: true, verified: true },
    } as unknown as MailMessage
    const plain = { id: 'm2', textBody: 'hello', security: { encrypted: false, decrypted: true, signed: false, verified: false } } as unknown as MailMessage
    const [locked, untouched] = lockMessages([message, plain])
    expect(locked.textBody).toBe('')
    expect(locked.htmlBody).toBeUndefined()
    expect(locked.decryptedAttachments).toBeUndefined()
    expect(locked.security.decrypted).toBe(false)
    expect(untouched.textBody).toBe('hello')
  })

  it('forgets cached keys on lock and ignores a lookup that finishes after it', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const ctx = await context({ pins: { [LENA]: fingerprint(lena) } })
    const calls: string[] = []
    const keyring = new RecipientKeyring({
      lookup: async (address) => {
        calls.push(address)
        await gate
        return { status: 'found', bytes: lena.publicKey.write() }
      },
      pins: () => ctx.pins,
    })
    const pending = keyring.resolve(LENA)
    keyring.clear()
    release()
    expect(await pending).toEqual({ status: 'failed', address: LENA, pinned: fingerprint(lena) })
    await keyring.resolve(LENA)
    expect(calls).toEqual([LENA, LENA])
  })
})

describe('Undo and send later with copies', () => {
  it('cancels every copy in the group on Undo and reopens the message as unsaved', async () => {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine()
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    const submit = calls.flat().find(([name, args]) => name === 'EmailSubmission/set' && args.create) as Call
    const create = submit[1].create as Record<string, { envelope: { mailFrom: { parameters?: Record<string, string> } } }>
    expect(create.sm.envelope.mailFrom.parameters).toEqual({ HOLDFOR: '10' })
    expect(create.sc0.envelope.mailFrom.parameters).toEqual({ HOLDFOR: '10' })
    notices.runAction()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const cancel = calls.flat().find(([name, args]) => name === 'EmailSubmission/set' && args.update) as Call
    expect(Object.keys(cancel[1].update as object).sort()).toEqual(['sub-sc0', 'sub-sm'])
    const destroy = calls.flat().find(([name, args]) => name === 'Email/set' && args.destroy) as Call
    expect(destroy[1].destroy).toEqual(['em-c0'])
    expect(manager.visible).toHaveLength(1)
    await manager.flush(manager.visible[0].key)
    expect(manager.visible[0].serverId).toBe('em-d0')
    expect(calls.flat().some(([name, args]) => name === 'Email/set' && (args.destroy as string[] | undefined)?.includes('em-m0'))).toBe(true)
  })

  it('holds a group briefly even without undo so a failed copy can be canceled', async () => {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    const submit = calls.flat().find(([name, args]) => name === 'EmailSubmission/set' && args.create) as Call
    const create = submit[1].create as Record<string, { envelope: { mailFrom: { parameters?: Record<string, string> } } }>
    expect(create.sm.envelope.mailFrom.parameters).toEqual({ HOLDFOR: '5' })
  })

  it('shows one scheduled row per group and finds the main copy of a Bcc-only message', async () => {
    const group = `$sesame_group_${'a'.repeat(32)}`
    const solo = `$sesame_group_${'b'.repeat(32)}`
    const { client } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) => {
          if (name === 'EmailSubmission/get') {
            return [
              name,
              {
                list: [
                  { id: 's1', emailId: 'main1', sendAt: '2030-01-01T09:00:00Z', undoStatus: 'pending' },
                  { id: 's2', emailId: 'copy1', sendAt: '2030-01-01T09:00:00Z', undoStatus: 'pending', envelope: { rcptTo: [{ email: PAT }] } },
                  { id: 's3', emailId: 'copy2', sendAt: '2030-01-01T10:00:00Z', undoStatus: 'pending' },
                ],
              },
              id,
            ]
          }
          if (name === 'Email/get' && id === 'e0') {
            return [
              name,
              {
                list: [
                  { id: 'main1', subject: 'Group', to: [{ email: LENA }], keywords: { [group]: true } },
                  { id: 'copy1', subject: 'Group', to: [{ email: LENA }], keywords: { [group]: true, $sesame_bcc_copy: true } },
                  { id: 'copy2', subject: 'Quiet', to: [], keywords: { [solo]: true, $sesame_bcc_copy: true } },
                ],
              },
              id,
            ]
          }
          if (name === 'Email/get' && id === 'g1') return [name, { list: [{ id: 'main2', subject: 'Quiet', to: [] }] }, id]
          return [name, {}, id]
        }),
    })
    const list = await client.scheduledSends(new Date('2029-12-31T00:00:00Z'))
    expect(list).toEqual([
      { submissionId: 's1', mainSubmissionId: 's1', submissionIds: ['s1', 's2'], submissionRecipients: [[], [PAT]], copyEmailIds: ['copy1'], emailId: 'main1', sendAt: '2030-01-01T09:00:00.000Z', subject: 'Group', to: [LENA] },
      { submissionId: 's3', mainSubmissionId: null, submissionIds: ['s3'], submissionRecipients: [[]], copyEmailIds: ['copy2'], emailId: 'main2', sendAt: '2030-01-01T10:00:00.000Z', subject: 'Quiet', to: [] },
    ])
  })

  it('moves a canceled To and Cc copy to Drafts when a Bcc copy already went, and leaves the copies alone', async () => {
    const { client, calls } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) =>
          name === 'EmailSubmission/set' ? [name, { updated: { s1: null }, notUpdated: { s2: { type: 'cannotUnsend' } } }, id] : [name, {}, id],
        ),
    })
    const outcome = await client.cancelGroup({ submissionIds: ['s1', 's2'], mainSubmissionId: 's1', emailId: 'main1', copyEmailIds: ['copy1'], draftsMailboxId: 'd', sentMailboxId: 's' })
    expect(outcome).toEqual({ status: 'partly-sent', notCanceled: ['s2'], mainCanceled: true })
    const sets = calls.flat().filter(([name]) => name === 'Email/set') as Call[]
    expect(sets).toHaveLength(1)
    expect(sets[0][1].update).toEqual({ main1: { 'mailboxIds/s': null, 'mailboxIds/d': true, 'keywords/$draft': true } })
  })

  it('leaves the To and Cc copy in Sent when its own submission could not be canceled', async () => {
    const { client, calls } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) =>
          name === 'EmailSubmission/set' ? [name, { updated: { s2: null }, notUpdated: { s1: { type: 'cannotUnsend' } } }, id] : [name, {}, id],
        ),
    })
    const outcome = await client.cancelGroup({ submissionIds: ['s1', 's2'], mainSubmissionId: 's1', emailId: 'main1', copyEmailIds: ['copy1'], draftsMailboxId: 'd', sentMailboxId: 's' })
    expect(outcome).toEqual({ status: 'partly-sent', notCanceled: ['s1'], mainCanceled: false })
    expect(calls.flat().some(([name]) => name === 'Email/set')).toBe(false)
  })

  it('counts every cancel outcome before deciding and names the recipients it could not cancel', async () => {
    const mixed = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) =>
          name === 'EmailSubmission/set' ? [name, { updated: { s2: null }, notUpdated: { s1: { type: 'serverFail' } } }, id] : [name, {}, id],
        ),
    })
    const outcome = await mixed.client.cancelGroup({ submissionIds: ['s1', 's2'], mainSubmissionId: 's1', emailId: 'main1', copyEmailIds: ['copy1'], draftsMailboxId: 'd', sentMailboxId: 's' })
    expect(outcome).toEqual({ status: 'partly-sent', notCanceled: ['s1'], mainCanceled: false })
    const none = fakeEngine({
      api: (methodCalls) => methodCalls.map(([name, , id]) => (name === 'EmailSubmission/set' ? [name, { notUpdated: { s1: { type: 'serverFail' } } }, id] : [name, {}, id])),
    })
    await expect(none.client.cancelGroup({ submissionIds: ['s1'], mainSubmissionId: 's1', emailId: 'main1', copyEmailIds: [], draftsMailboxId: 'd', sentMailboxId: 's' })).rejects.toThrow(
      'The message could not be held back.',
    )

    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, args, id]) =>
          name === 'EmailSubmission/set' && args.update
            ? [name, { updated: { 'sub-sm': null }, notUpdated: { 'sub-sc0': { type: 'cannotUnsend' } } }, id]
            : defaultApi([[name, args, id]])[0],
        ),
    })
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    notices.runAction()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(notices.error).toContain(PAT)
    expect(manager.visible).toHaveLength(1)
    expect(manager.visible[0].error).toContain(PAT)
    expect(manager.visible[0].sealed).toBe(true)
  })

  it('cleans up only Bcc copies that were submitted and are no longer held', async () => {
    const { client, calls } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, args, id]) => {
          if (name === 'Email/query' && id === 'q0') return [name, { ids: ['done1', 'held1'] }, id]
          if (name === 'Email/query' && id === 'o0') return [name, { ids: [] }, id]
          if (name === 'EmailSubmission/query') return [name, { ids: ['p1'] }, id]
          if (name === 'EmailSubmission/get') return [name, { list: [{ id: 'p1', emailId: 'held1', undoStatus: 'pending' }] }, id]
          return defaultApi([[name, args, id]])[0]
        }),
    })
    await client.cleanupBccCopies()
    const query = calls.flat().find(([name]) => name === 'Email/query') as Call
    expect(query[1].filter).toEqual({ operator: 'AND', conditions: [{ hasKeyword: '$sesame_bcc_copy' }, { notKeyword: '$draft' }] })
    const destroy = calls.flat().find(([name, args]) => name === 'Email/set' && args.destroy) as Call
    expect(destroy[1].destroy).toEqual(['done1'])
  })

  it('hides Bcc copies from the message list', async () => {
    const { client } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) => {
          if (name === 'Mailbox/get') return [name, { list: [{ id: 'mb-sent', name: 'Sent', role: 'sent' }] }, id]
          if (name === 'Email/get') {
            return [
              name,
              {
                list: [
                  { id: 'main', mailboxIds: { 'mb-sent': true }, keywords: { $seen: true }, subject: 'Main' },
                  { id: 'copy', mailboxIds: { 'mb-sent': true }, keywords: { $seen: true, $sesame_bcc_copy: true }, subject: 'Copy' },
                ],
              },
              id,
            ]
          }
          return [name, { ids: [] }, id]
        }),
    })
    const { messages } = await client.fetchMessages()
    expect(messages.map((m) => m.id)).toEqual(['main'])
  })
})

describe('Sealed drafts', () => {
  it('keeps a sealed draft open when an attached file cannot be read', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew({ to: [LENA], subject: 'Notes' })
    const file = new File(['notes'], 'notes.txt')
    vi.spyOn(file, 'arrayBuffer').mockRejectedValue(new Error('unreadable'))
    await manager.attach(draft.key, [file])
    expect(draft.attachments[0].status).toBe('failed')
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(calls.flat().some(([name]) => name === 'EmailSubmission/set')).toBe(false)
    await manager.close(draft.key)
    expect(manager.visible).toHaveLength(1)
    manager.removeAttachment(draft.key, draft.attachments[0].key)
    await manager.close(draft.key)
    expect(manager.visible).toHaveLength(0)
  })

  it('saves drafts only as multipart/encrypted to the sender with attachments inside', async () => {
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    expect(draft.sealed).toBe(true)
    manager.update(draft.key, { to: [LENA], subject: 'Draft', html: '<p>draft secret quince-6612</p>' })
    await manager.attach(draft.key, [new File(['draft file quince-8890'], 'd.txt', { type: 'text/plain' })])
    await manager.flush(draft.key)
    expect(uploads).toHaveLength(1)
    expect(uploads[0]).toMatch(/multipart\/encrypted/)
    expect(uploads.join('') + JSON.stringify(calls)).not.toMatch(/quince-6612|quince-8890/)
    const opened = parseMime((await decryptBytes(armorFrom(uploads[0]), own.privateKey, own.publicKey)).data)
    expect(opened.html).toContain('quince-6612')
    expect(new TextDecoder().decode(opened.attachments[0].bytes)).toBe('draft file quince-8890')
    expect(await canDecrypt(uploads[0], lena.privateKey)).toBe(false)
    const imported = calls.flat().find(([name]) => name === 'Email/import') as Call
    expect(imported[1].emails).toMatchObject({ d0: { keywords: { $draft: true, $seen: true }, mailboxIds: { 'mb-drafts': true } } })
  })

  it('saves the draft before lock and never saves plaintext after it', async () => {
    let ctx: E2eeContext | null = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Draft', html: '<p>first</p>' })
    await manager.lockPrepare()
    expect(uploads).toHaveLength(1)
    ctx = null
    manager.afterLock()
    manager.update(draft.key, { html: '<p>after lock quince-4410</p>' })
    await manager.flush(draft.key)
    expect(uploads).toHaveLength(1)
    expect(JSON.stringify(calls)).not.toContain('quince-4410')
    expect(manager.find(draft.key)?.saveBlocked).toBe(true)
    expect(manager.find(draft.key)?.error).toBe('Unlock your mail to save this draft.')
  })

  it('reopens a sealed draft in the browser and sends its attachment only inside the encrypted message', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, uploads } = fakeEngine()
    const { manager, notices } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Draft', html: '<p>kept 7120</p>' })
    await manager.attach(draft.key, [new File(['kept file quince-3304'], 'k.txt', { type: 'text/plain' })])
    await manager.flush(draft.key)
    manager.discard(draft.key)
    const opened = await openEncryptedMessage(ctx, armorFrom(uploads[0]), OWN, new Set([OWN]))
    expect(opened?.verified).toBe(true)
    const message = {
      id: 'em-d0',
      mailbox: 'drafts',
      unread: false,
      from: { name: 'Mira', email: OWN },
      to: [{ name: '', email: 'planted@example.test' }],
      bcc: [{ name: '', email: 'planted@example.test' }],
      receivedAt: '2026-12-07T10:00:00Z',
      subject: 'Changed by the server',
      preview: '',
      textBody: '',
      security: { encrypted: true, decrypted: false, signed: false, verified: false },
    } as MailMessage
    const reopened = manager.openSealed(message, sealedDraftFrom(opened!)!)
    expect(reopened).toMatchObject({ to: [LENA], cc: [], bcc: [], subject: 'Draft', from: OWN })
    expect(reopened.html).toContain('7120')
    expect(reopened.attachments[0]).toMatchObject({ name: 'k.txt', local: true })
    await settle(manager, reopened.key)
    await manager.send(reopened.key)
    expect(notices.notice?.title).toBe('Accepted for sending.')
    const sent = uploads[uploads.length - 1]
    expect(sent).not.toContain('quince-3304')
    const body = parseMime((await decryptBytes(armorFrom(sent), lena.privateKey)).data)
    expect(new TextDecoder().decode(body.attachments[0].bytes)).toBe('kept file quince-3304')
  })

  it('keeps attachments of a sealed draft local and uploads them only for a plaintext send', async () => {
    const ctx = await context()
    const { client, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    await manager.attach(draft.key, [new File(['local only'], 'a.txt', { type: 'text/plain' })])
    expect(uploads).toEqual([])
    manager.update(draft.key, { to: ['nobody@example.test'], subject: 'Plain', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(uploads).toContain('local only')
  })
})

describe('Sealed draft trust', () => {
  it('keeps only ciphertext in the local copy of a sealed draft, so lock and export find nothing to leak', async () => {
    const ctx = await context()
    const { client } = fakeEngine()
    const upsertDraft = vi.fn()
    const { manager } = managerWith(client, () => ctx, { local: { upsertDraft, remove: vi.fn(), addSent: vi.fn() } })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Draft', html: '<p>local secret quince-5521</p>' })
    await manager.attach(draft.key, [new File(['local file quince-7734'], 'l.txt', { type: 'text/plain' })])
    await manager.flush(draft.key)
    const local = upsertDraft.mock.calls.at(-1)?.[0] as MailMessage
    expect(JSON.stringify({ ...local, pgpArmor: '' })).not.toMatch(/quince-5521|quince-7734/)
    expect(local.security).toEqual({ encrypted: true, decrypted: false, signed: false, verified: false })
    expect(local.attachments).toEqual([])
    const inner = parseMime((await decryptBytes(local.pgpArmor as string, own.privateKey, own.publicKey)).data)
    expect(inner.html).toContain('quince-5521')
    expect(lockMessages([local])[0]).toEqual({ ...local, subject: '[...]', outerSubject: undefined })
    expect(exportMessageToEml(local)).not.toMatch(/quince-5521/)
  })

  it('opens a sealed draft only when it is signed by the own key', async () => {
    const ctx = await context()
    const sealedMime = buildSealedDraftMime(
      { from: OWN, to: ['planted@example.test'], cc: [], bcc: [], subject: 'Planted', quotesEncrypted: false },
      { text: 'planted', html: '', attachments: [] },
    )
    const forged = await encryptBytes(sealedMime, [own.publicKey], lena.privateKey)
    const forgedOpen = await openEncryptedMessage(ctx, forged, OWN, new Set([OWN]))
    expect(forgedOpen && sealedDraftFrom(forgedOpen)).toBeNull()
    const unsigned = await openpgp.encrypt({ message: await openpgp.createMessage({ binary: sealedMime }), encryptionKeys: own.publicKey })
    const unsignedOpen = await openEncryptedMessage(ctx, unsigned as string, OWN, new Set([OWN]))
    expect(unsignedOpen && sealedDraftFrom(unsignedOpen)).toBeNull()
    const signed = await encryptBytes(sealedMime, [own.publicKey], own.privateKey)
    const signedOpen = await openEncryptedMessage(ctx, signed, OWN, new Set([OWN]))
    expect(sealedDraftFrom(signedOpen!)?.headers.to).toEqual(['planted@example.test'])
    const unmarked = new TextEncoder().encode(new TextDecoder().decode(sealedMime).replace('X-Sesame-Draft: 1\r\n', ''))
    const unmarkedOpen = await openEncryptedMessage(ctx, await encryptBytes(unmarked, [own.publicKey], own.privateKey), OWN, new Set([OWN]))
    expect(sealedDraftFrom(unmarkedOpen!)).toBeNull()
    const plainOpen = await openEncryptedMessage(ctx, await encryptBytes(buildInnerMime({ text: 'x', html: '', attachments: [] }), [own.publicKey], own.privateKey), OWN, new Set([OWN]))
    expect(sealedDraftFrom(plainOpen!)).toBeNull()
  })

  it('never seals or saves a draft with an own key that cannot encrypt or sign', async () => {
    const expired = await makeKey(OWN, { keyExpirationTime: 1, date: new Date(Date.now() - 60_000) })
    const ctx = await context({ key: expired })
    expect(ctx.ownUsable).toBe(false)
    const { client, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    expect(manager.openNew().sealed).toBe(false)
    const sealed = manager.openNew({ sealed: true })
    manager.update(sealed.key, { to: [LENA], subject: 'Draft', html: '<p>kept quince-9015</p>' })
    await manager.flush(sealed.key)
    expect(uploads).toEqual([])
    expect(manager.find(sealed.key)?.saveBlocked).toBe(true)
    manager.afterUnlock()
    expect(manager.find(sealed.key)?.sealed).toBe(true)
    await manager.flush(sealed.key)
    expect(uploads.join('')).not.toContain('quince-9015')
  })
})

describe('Drafts and sends with a locked or unusable key', () => {
  const decrypted = (id: string, text: string): MailMessage =>
    ({
      id,
      mailbox: 'inbox',
      unread: false,
      from: { name: 'Nobody', email: 'nobody@example.test' },
      to: [{ name: 'Mira', email: OWN }],
      receivedAt: '2026-12-01T10:00:00Z',
      subject: 'Secret',
      preview: '',
      textBody: text,
      pgpBlobId: 'blob1',
      security: { encrypted: true, decrypted: true, signed: false, verified: false },
    }) as MailMessage

  it('never saves a reply that quotes encrypted mail in plaintext when the own key cannot encrypt', async () => {
    const expired = await makeKey(OWN, { keyExpirationTime: 1, date: new Date(Date.now() - 60_000) })
    const ctx = await context({ key: expired })
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const reply = manager.openReply(decrypted('enc-3', 'quoted secret quince-4471'), OWN)
    expect(reply.sealed).toBe(true)
    manager.update(reply.key, { html: '<p>answer</p>' })
    await manager.flush(reply.key)
    expect(uploads.join('') + JSON.stringify(calls)).not.toContain('quince-4471')
    expect(manager.find(reply.key)?.saveBlocked).toBe(true)
    const forward = manager.openForward({ ...decrypted('enc-5', 'quoted secret quince-6642'), subject: 'Board plan quince-7720' }, OWN)
    expect(forward.sealed).toBe(true)
    manager.update(forward.key, { includeQuote: false, html: '<p>see below</p>' })
    await manager.flush(forward.key)
    expect(uploads.join('') + JSON.stringify(calls)).not.toMatch(/quince-7720|quince-6642/)
    expect(manager.find(forward.key)?.saveBlocked).toBe(true)
    const locked = managerWith(client, () => null).manager
    const lockedReply = locked.openReply(decrypted('enc-4', 'quoted secret quince-5582'), OWN)
    locked.update(lockedReply.key, { html: '<p>answer</p>' })
    await locked.flush(lockedReply.key)
    expect(uploads.join('') + JSON.stringify(calls)).not.toContain('quince-5582')
  })

  it('leaves the subject empty when the message it answers is still locked', () => {
    const { manager } = managerWith(fakeEngine().client, () => null)
    const locked = { ...decrypted('enc-8', ''), subject: '[...]', security: { encrypted: true, decrypted: false, signed: false, verified: false } }
    expect(manager.openReply(locked, OWN).subject).toBe('')
    expect(manager.openForward(locked, OWN).subject).toBe('')
  })

  it('keeps the protected subject of a reply or forward out of every saved draft, quote or not', async () => {
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const upsertDraft = vi.fn()
    const { manager } = managerWith(client, () => ctx, { local: { upsertDraft, remove: vi.fn(), addSent: vi.fn() } })
    const source = { ...decrypted('enc-9', 'quoted secret 6631'), subject: 'Quarterly plan quince-6620' }
    const reply = manager.openReply(source, OWN)
    expect(reply.subject).toBe('Re: Quarterly plan quince-6620')
    manager.update(reply.key, { includeQuote: false, html: '<p>answer</p>' })
    await manager.flush(reply.key)
    const forward = manager.openForward(source, OWN)
    manager.update(forward.key, { to: [LENA], includeQuote: false, html: '<p>see below</p>' })
    await manager.flush(forward.key)
    expect(uploads.length).toBeGreaterThan(1)
    expect(uploads.join('\n') + JSON.stringify(calls)).not.toContain('quince-6620')
    expect(uploads.every((raw) => raw.includes('Subject: [...]'))).toBe(true)
    const local = upsertDraft.mock.calls.at(-1)?.[0] as MailMessage
    expect(local.outerSubject).toBe('[...]')
    expect(lockMessages([local])[0].subject).toBe('[...]')
    const inner = parseSealedDraft((await decryptBytes(local.pgpArmor as string, own.privateKey, own.publicKey)).data)
    expect(inner?.headers.subject).toBe('Fwd: Quarterly plan quince-6620')
  })

  it('asks before a sealed draft goes out in plaintext because the own key was locked', async () => {
    let ctx: E2eeContext | null = await context()
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['nobody@example.test'], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    ctx = null
    manager.afterLock()
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(manager.find(draft.key)?.prompt).toBe('plain-confirm')
    expect(manager.find(draft.key)?.plainWarnings).toContain(SEALED_WARNING)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('asks before a plaintext send while saved keys are not available', async () => {
    const ctx = await context({ api: memoryPinApi({ version: 1, sealed: 'garbage' }) })
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>hi</p>' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view).toEqual({ state: 'plain', reasons: ["Saved keys can't be read with this key."], confirm: true })
    await manager.send(draft.key)
    expect(manager.find(draft.key)?.prompt).toBe('plain-confirm')
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('seals a draft that was saved in plaintext as soon as the key is unlocked', async () => {
    let ctx: E2eeContext | null = null
    const unlocked = await context()
    const { client, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>typed while locked</p>' })
    await manager.flush(draft.key)
    expect(manager.find(draft.key)?.serverId).toBe('plain-d0')
    ctx = unlocked
    manager.afterUnlock()
    await manager.flush(draft.key)
    expect(uploads.at(-1)).toMatch(/multipart\/encrypted/)
    expect(manager.find(draft.key)?.serverId).toBe('em-d0')
  })

  it('uses the own key for the own address and never asks WKD or pins it', async () => {
    const ctx = await context()
    ctx.ownAddresses = () => new Set(['alias@mail.example.test'])
    const seen: string[] = []
    ctx.keyring = new RecipientKeyring({
      lookup: async (address) => {
        seen.push(address)
        return { status: 'found', bytes: stranger.publicKey.write() }
      },
      pins: () => ctx.pins,
    })
    const plan = await evaluateSecurity(ctx, [OWN], ['alias@mail.example.test'], [])
    expect(plan.view).toEqual({ state: 'e2ee' })
    expect(seen).toEqual([])
    expect(plan.keys.get(OWN)).toMatchObject({ status: 'ok', fingerprint: fingerprint(own), pinned: fingerprint(own) })
  })

  it('does not send a second copy to a Bcc address that is also in To', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const plan = await evaluateSecurity(ctx, [LENA], [], [LENA])
    const parts = await buildEncryptedSend(plan, { from: { name: '', email: OWN }, to: [LENA], cc: [], bcc: [LENA], subject: 'S' }, { text: 'x', html: '', attachments: [] })
    expect(parts.copies).toEqual([])
  })

  it('says some recipients may have the message when the group request fails in transit', async () => {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client } = fakeEngine({
      api: (methodCalls) => {
        if (methodCalls.some(([name]) => name === 'Email/import')) throw new Error('connection reset')
        return defaultApi(methodCalls)
      },
    })
    const { manager } = managerWith(client, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Group', html: '<p>hello</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(manager.visible[0]?.error).toBe(GROUP_MAYBE_SENT_MESSAGE)
    expect(manager.visible[0]?.serverId).toBeNull()
  })

  it('opens an own signed message without the draft marker read-only and refuses one signed by someone else', async () => {
    const ctx = await context()
    const sent = await encryptBytes(buildInnerMime({ text: 'sent body', html: '', attachments: [] }), [own.publicKey], own.privateKey)
    expect(await openSealedDraftMessage(ctx, sent, () => true)).toEqual({ kind: 'own-message' })
    const forged = await encryptBytes(buildInnerMime({ text: 'x', html: '', attachments: [] }), [own.publicKey], lena.privateKey)
    expect(await openSealedDraftMessage(ctx, forged, () => true)).toEqual({ kind: 'refused' })
    let current = true
    const pending = openSealedDraftMessage(ctx, sent, () => current)
    current = false
    expect(await pending).toBeNull()
    let checks = 0
    expect(await openSealedDraftMessage(ctx, sent, () => (checks += 1) <= 2)).toBeNull()
    expect(checks).toBe(3)
  })

  it('drops a decrypted message when the key changes while it is being read', async () => {
    const ctx = await context()
    const armored = await encryptBytes(buildInnerMime({ text: 'read body', html: '', attachments: [] }), [own.publicKey], own.privateKey)
    expect((await readEncryptedMessage(ctx, armored, OWN, new Set([OWN]), () => true))?.body.text).toBe('read body')
    let current = true
    const pending = readEncryptedMessage(ctx, armored, OWN, new Set([OWN]), () => current)
    current = false
    expect(await pending).toBeNull()
    let checks = 0
    expect(await readEncryptedMessage(ctx, armored, OWN, new Set([OWN]), () => (checks += 1) <= 2)).toBeNull()
    expect(checks).toBe(3)
  })

  it('reseals the draft right after Undo so Drafts holds a sealed draft, and names recipients it could not cancel', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>undo me</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    notices.runAction()
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0))
    const last = uploads.at(-1) as string
    const opened = await openSealedDraftMessage(ctx, armorFrom(last), () => true)
    expect(opened?.kind).toBe('draft')
    const imports = calls.flat().filter(([name]) => name === 'Email/import')
    expect(imports.length).toBe(2)
    expect(partlyCanceledMessage([PAT, KAI])).toBe(`Couldn't cancel for ${PAT}, ${KAI}. The rest was canceled.`)
    expect(partlyCanceledMessage([])).toBe("Some copies couldn't be canceled.")
  })

  it('keeps only ciphertext in preview mode drafts and sent copies of encrypted mail', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const upsertDraft = vi.fn()
    const addSent = vi.fn()
    const { manager } = managerWith(null, () => ctx, { local: { upsertDraft, remove: vi.fn(), addSent } })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Hi', html: '<p>preview secret quince-6203</p>' })
    await manager.flush(draft.key)
    expect(JSON.stringify({ ...upsertDraft.mock.calls.at(-1)?.[0], pgpArmor: '' })).not.toContain('quince-6203')
    await settle(manager, draft.key)
    await manager.send(draft.key)
    const sent = addSent.mock.calls.at(-1)?.[0] as MailMessage
    expect(JSON.stringify({ ...sent, pgpArmor: '' })).not.toContain('quince-6203')
    expect(sent.mailbox).toBe('sent')
    expect(await canDecrypt(`x\n${sent.pgpArmor}\n`, lena.privateKey)).toBe(true)
  })
})

describe('Replies that quote encrypted mail', () => {
  it('asks before sending a quote of encrypted mail without end-to-end encryption', async () => {
    const ctx = await context()
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const source = {
      id: 'enc-1',
      mailbox: 'inbox',
      unread: false,
      from: { name: 'Nobody', email: 'nobody@example.test' },
      to: [{ name: 'Mira', email: OWN }],
      receivedAt: '2026-12-01T10:00:00Z',
      subject: 'Secret',
      preview: 'the secret',
      textBody: 'the secret 3391',
      pgpBlobId: 'blob1',
      security: { encrypted: true, decrypted: true, signed: false, verified: false },
    } as MailMessage
    const reply = manager.openReply(source, OWN)
    await settle(manager, reply.key)
    await manager.send(reply.key)
    expect(manager.find(reply.key)?.prompt).toBe('plain-confirm')
    expect(manager.find(reply.key)?.plainWarnings).toContain(QUOTE_WARNING)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
    await manager.send(reply.key, undefined, { confirmPlain: true })
    expect(methodNames(calls)).toContain('EmailSubmission/set')
  })

  it('keeps the files of a forwarded decrypted message encrypted and asks before a plain forward', async () => {
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const source = {
      id: 'enc-3',
      mailbox: 'inbox',
      unread: false,
      from: { name: 'Nobody', email: 'nobody@example.test' },
      to: [{ name: 'Mira', email: OWN }],
      receivedAt: '2026-12-01T10:00:00Z',
      subject: 'Secret',
      preview: 'the secret',
      textBody: 'the secret quince-4417',
      pgpBlobId: 'blob1',
      attachments: [{ name: 'encrypted.asc', size: 900, blobId: 'blob1' }],
      security: { encrypted: true, decrypted: true, signed: false, verified: false },
    } as MailMessage
    const forward = manager.openForward(source, OWN, [{ name: 'plan.txt', type: 'text/plain', bytes: new TextEncoder().encode('plan quince-5150') }])
    expect(forward.attachments.map((att) => [att.name, att.local, att.blobId])).toEqual([['plan.txt', true, undefined]])
    manager.update(forward.key, { to: ['nobody@example.test'] })
    await manager.flush(forward.key)
    const opened = await openEncryptedMessage(ctx, armorFrom(uploads[uploads.length - 1]), OWN, new Set([OWN]))
    const sealed = sealedDraftFrom(opened!)!
    expect(sealed.headers.quotesEncrypted).toBe(true)
    expect(sealed.body.attachments.map((att) => [att.name, new TextDecoder().decode(att.bytes)])).toEqual([['plan.txt', 'plan quince-5150']])
    expect(uploads.some((body) => body.includes('plan quince-5150') || body.includes('quince-4417'))).toBe(false)
    await settle(manager, forward.key)
    await manager.send(forward.key)
    expect(manager.find(forward.key)?.prompt).toBe('plain-confirm')
    expect(manager.find(forward.key)?.plainWarnings).toContain(QUOTE_WARNING)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('still treats forwarded decrypted files as encrypted after the quote is left out', async () => {
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const source = {
      id: 'enc-4',
      mailbox: 'inbox',
      unread: false,
      from: { name: 'Nobody', email: 'nobody@example.test' },
      to: [{ name: 'Mira', email: OWN }],
      receivedAt: '2026-12-01T10:00:00Z',
      subject: 'Secret',
      preview: 'the secret',
      textBody: 'the secret quince-4417',
      pgpBlobId: 'blob1',
      attachments: [{ name: 'encrypted.asc', size: 900, blobId: 'blob1' }],
      security: { encrypted: true, decrypted: true, signed: false, verified: false },
    } as MailMessage
    const forward = manager.openForward(source, OWN, [{ name: 'plan.txt', type: 'text/plain', bytes: new TextEncoder().encode('plan quince-5150') }])
    manager.update(forward.key, { to: ['nobody@example.test'], includeQuote: false })
    await manager.flush(forward.key)
    const opened = await openEncryptedMessage(ctx, armorFrom(uploads[uploads.length - 1]), OWN, new Set([OWN]))
    expect(sealedDraftFrom(opened!)!.headers.quotesEncrypted).toBe(true)
    await settle(manager, forward.key)
    await manager.send(forward.key)
    expect(manager.find(forward.key)?.prompt).toBe('plain-confirm')
    expect(manager.find(forward.key)?.plainWarnings).toEqual([FILES_WARNING])
    expect(uploads.some((body) => body.includes('plan quince-5150') || body.includes('quince-4417'))).toBe(false)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('keeps the quote warning on a sealed reply that is reopened later', async () => {
    const ctx = await context()
    const { client, calls, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const source = {
      id: 'enc-2',
      mailbox: 'inbox',
      unread: false,
      from: { name: 'Nobody', email: 'nobody@example.test' },
      to: [{ name: 'Mira', email: OWN }],
      receivedAt: '2026-12-01T10:00:00Z',
      subject: 'Secret',
      preview: 'the secret',
      textBody: 'the secret quince-6620',
      pgpBlobId: 'blob1',
      messageId: ['orig@example.test'],
      security: { encrypted: true, decrypted: true, signed: false, verified: false },
    } as MailMessage
    const reply = manager.openReply(source, OWN)
    manager.update(reply.key, { html: '<p>my answer</p>' })
    await manager.flush(reply.key)
    await manager.close(reply.key)
    const opened = await openEncryptedMessage(ctx, armorFrom(uploads[uploads.length - 1]), OWN, new Set([OWN]))
    const sealed = sealedDraftFrom(opened!)!
    expect(sealed.headers).toMatchObject({ quotesEncrypted: true, inReplyTo: ['orig@example.test'] })
    const reopened = manager.openSealed({ ...source, id: 'em-d0', mailbox: 'drafts' }, sealed)
    const other = manager.openNew()
    expect(manager.openSealed({ ...source, id: 'em-d0', mailbox: 'drafts' }, sealed).key).toBe(reopened.key)
    expect(other.state).toBe('minimised')
    expect(reopened.state).toBe('open')
    expect(reopened.html).toContain('quince-6620')
    await settle(manager, reopened.key)
    await manager.send(reopened.key)
    expect(manager.find(reopened.key)?.prompt).toBe('plain-confirm')
    expect(manager.find(reopened.key)?.plainWarnings).toContain(QUOTE_WARNING)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })
})

describe('Signature checks on read', () => {
  async function signedBy(signer: Pair): Promise<string> {
    return encryptBytes(buildInnerMime({ text: 'hello', html: '', attachments: [] }), [own.publicKey], signer.privateKey)
  }

  it('shows verified only for a good signature from the pinned or first-seen key', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const first = await openEncryptedMessage(ctx, await signedBy(lena), LENA, new Set([OWN]))
    expect(first?.verified).toBe(true)
    expect(ctx.pins.get(LENA)).toBe(fingerprint(lena))
    const forged = await openEncryptedMessage(ctx, await signedBy(stranger), LENA, new Set([OWN]))
    expect(forged?.verified).toBe(false)
    const unsigned = await openpgp.encrypt({
      message: await openpgp.createMessage({ binary: buildInnerMime({ text: 'x', html: '', attachments: [] }) }),
      encryptionKeys: own.publicKey,
      format: 'armored',
    })
    const plain = await openEncryptedMessage(ctx, String(unsigned), LENA, new Set([OWN]))
    expect(plain?.signed).toBe(false)
    expect(plain?.verified).toBe(false)
  })

  it('does not verify against a changed key and does not pin a key whose signature fails', async () => {
    publish(KAI, kai.publicKey)
    const ctx = await context({ pins: { [KAI]: fingerprint(kaiOld) } })
    const changed = await openEncryptedMessage(ctx, await signedBy(kai), KAI, new Set([OWN]))
    expect(changed?.verified).toBe(false)
    expect(changed?.sender?.status).toBe('changed')
    publish(PAT, pat.publicKey)
    const wrong = await openEncryptedMessage(ctx, await signedBy(stranger), PAT, new Set([OWN]))
    expect(wrong?.verified).toBe(false)
    expect(ctx.pins.get(PAT)).toBeUndefined()
  })

  it('does not show a first-seen sender as verified when saving the pin fails', async () => {
    publish(LENA, lena.publicKey)
    const api = memoryPinApi()
    const ctx = await context({ api })
    api.failNext = true
    const opened = await openEncryptedMessage(ctx, await signedBy(lena), LENA, new Set([OWN]))
    expect(opened?.verified).toBe(false)
    expect(opened?.fingerprint).toBeUndefined()
  })

  it('does not verify a sender that has no published key', async () => {
    const ctx = await context()
    const opened = await openEncryptedMessage(ctx, await signedBy(lena), 'unknown@example.test', new Set([OWN]))
    expect(opened?.signed).toBe(true)
    expect(opened?.verified).toBe(false)
    expect(ctx.pins.get('unknown@example.test')).toBeUndefined()
  })

  it('never verifies when saved keys are unavailable', async () => {
    publish(LENA, lena.publicKey)
    const api = memoryPinApi({ version: 1, sealed: 'garbage' })
    const ctx = await context({ api })
    expect(ctx.pins.state).toBe('unreadable')
    const opened = await openEncryptedMessage(ctx, await signedBy(lena), LENA, new Set([OWN]))
    expect(opened?.verified).toBe(false)
  })
})

describe('Sealed pin list', () => {
  async function sealWith(signer: Pair, payload: unknown, recipient = own): Promise<string> {
    return encryptBytes(new TextEncoder().encode(JSON.stringify(payload)), [recipient.publicKey], signer.privateKey)
  }

  it('refuses a pin list that is not signed by the own key, names another account, or is malformed', async () => {
    const good = { v: 1, account: OWN, seq: 1, pins: { [LENA]: fingerprint(lena) } }
    const cases = [
      await sealWith(stranger, good),
      await sealWith(own, { ...good, account: 'other@mail.example.test' }),
      await sealWith(own, { ...good, pins: { [LENA]: 'not-a-fingerprint' } }),
      await sealWith(own, { ...good, v: 2 }),
      await sealWith(own, good, stranger),
      'not a pgp message',
    ]
    for (const sealed of cases) {
      const api = memoryPinApi({ version: 3, sealed })
      const store = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
      await store.load()
      expect(store.state).toBe('unreadable')
      await expect(store.pin(KAI, fingerprint(kai), undefined)).rejects.toThrow('Saved keys are unavailable.')
      expect(api.puts).toEqual([])
    }
    const api = memoryPinApi({ version: 3, sealed: await sealWith(own, good) })
    const store = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
    await store.load()
    expect(store.state).toBe('ready')
    expect(store.get(LENA)).toBe(fingerprint(lena))
  })

  it('stays closed when a Start over write is refused after the store closed', async () => {
    const gate = deferred()
    let reads = 0
    let writing = false
    const api: PinApi = {
      getKeyPins: async () => {
        reads += 1
        return { version: 3, sealed: 'not a pgp message' }
      },
      putKeyPins: async () => {
        writing = true
        await gate.promise
        throw new KeyPinConflictError()
      },
    }
    const store = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
    await store.load()
    expect(store.state).toBe('unreadable')
    const starting = store.startOver()
    await vi.waitFor(() => expect(writing).toBe(true))
    store.close()
    gate.resolve()
    await starting
    expect(store.state).toBe('closed')
    expect(reads).toBe(1)
  })

  it('writes nothing from Start over when the store freezes while the list is sealed', async () => {
    const api = memoryPinApi({ version: 3, sealed: 'not a pgp message' })
    let store: KeyPinStore | null = null
    const marks: PinMarks = {
      read: () => {
        store?.freeze()
        return { seq: 0, digest: '' }
      },
      write: () => undefined,
    }
    store = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks })
    await store.load()
    expect(store.state).toBe('unreadable')
    await expect(store.startOver()).rejects.toThrow('Saved keys are unavailable.')
    expect(api.puts).toEqual([])
  })

  it('refuses to save a pin list larger than the server accepts', async () => {
    const entries = (count: number): Record<string, string> => {
      const pins: Record<string, string> = {}
      for (let i = 0; i < count; i += 1) pins[`${'p'.repeat(60)}${String(i).padStart(4, '0')}@${'d'.repeat(190)}.example.test`] = fingerprint(lena)
      return pins
    }
    const sealedFor = (count: number) => sealWith(own, { v: 1, account: OWN, seq: 1, pins: entries(count) })
    let low = 1
    let high = 1400
    while (high - low > 1) {
      const middle = Math.floor((low + high) / 2)
      if ((await sealedFor(middle)).length <= MAX_SEALED_PIN_BYTES) low = middle
      else high = middle
    }
    const longKai = `${'k'.repeat(64)}@${'d'.repeat(190)}.example.test`
    const sealed = await sealedFor(low)
    expect((await sealedFor(low + 1)).length).toBeGreaterThan(MAX_SEALED_PIN_BYTES)
    const api = memoryPinApi({ version: 1, sealed })
    const store = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
    await store.load()
    expect(store.state).toBe('ready')
    expect(sealed.length).toBeLessThanOrEqual(MAX_SEALED_PIN_BYTES)
    await expect(store.pin(longKai, fingerprint(kai), undefined)).rejects.toThrow('Too many saved keys.')
    expect(api.puts).toEqual([])
  }, 30000)

  it('treats a server reply larger than the size limit as unreadable without opening it', async () => {
    const pins: Record<string, string> = {}
    for (let i = 0; i < 1400; i += 1) pins[`${'p'.repeat(60)}${String(i).padStart(4, '0')}@${'d'.repeat(190)}.example.test`] = fingerprint(lena)
    const sealed = await sealWith(own, { v: 1, account: OWN, seq: 1, pins })
    expect(sealed.length).toBeGreaterThan(MAX_SEALED_PIN_BYTES)
    const api = memoryPinApi({ version: 1, sealed })
    const store = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
    await store.load()
    expect(store.state).toBe('unreadable')
  })

  it('refuses a pin list older than this browser has seen, and a wiped list', async () => {
    const api = memoryPinApi({ version: 3, sealed: await sealWith(own, { v: 1, account: OWN, seq: 2, pins: {} }) })
    const store = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks({ [OWN]: 5 }) })
    await store.load()
    expect(store.state).toBe('rollback')
    await expect(store.pin(KAI, fingerprint(kai), undefined)).rejects.toThrow()
    const wiped = new KeyPinStore({ api: memoryPinApi(), account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks({ [OWN]: 1 }) })
    await wiped.load()
    expect(wiped.state).toBe('rollback')
    await wiped.acceptServerCopy()
    expect(wiped.state).toBe('ready')
  })

  it('reapplies its own change after a conflict and stops when the other writer changed the same address', async () => {
    const api = memoryPinApi()
    const marks = memoryMarks()
    const mine = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks })
    const other = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
    await mine.load()
    await other.load()
    await other.pin(LENA, fingerprint(lena), undefined)
    await mine.pin(KAI, fingerprint(kai), undefined)
    expect(mine.get(LENA)).toBe(fingerprint(lena))
    expect(mine.get(KAI)).toBe(fingerprint(kai))
    await other.load()
    await other.pin(PAT, fingerprint(pat), undefined)
    await expect(mine.pin(PAT, fingerprint(stranger), undefined)).rejects.toBeInstanceOf(PinChangedError)
    expect(mine.get(PAT)).toBe(fingerprint(pat))
  })

  it('refuses a list with the same sequence number as the last one seen but different content', async () => {
    const api = memoryPinApi()
    const marks = memoryMarks()
    const mine = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks })
    await mine.load()
    await mine.pin(LENA, fingerprint(lena), undefined)
    const seen = marks.read(OWN)
    expect(seen.seq).toBe(1)
    expect(seen.digest).toMatch(/^[0-9a-f]{64}$/)
    api.set({ version: 9, sealed: await sealWith(own, { v: 1, account: OWN, seq: 1, pins: { [KAI]: fingerprint(kai) } }) })
    const again = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks })
    await again.load()
    expect(again.state).toBe('rollback')
    expect(parsePinMark(formatPinMark(seen))).toEqual(seen)
    expect(parsePinMark('7')).toEqual({ seq: 7, digest: '' })
    expect(parsePinMark('nonsense')).toEqual({ seq: 0, digest: '' })
  })

  it('carries saved keys to a new key and starts a new list only from an unreadable one', async () => {
    const api = memoryPinApi()
    const marks = memoryMarks()
    const old = new KeyPinStore({ api, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks })
    await old.load()
    await old.pin(LENA, fingerprint(lena), undefined)
    const carry = old.snapshot()
    expect(carry?.seq).toBe(1)
    const fresh = await makeKey(OWN)
    const next = new KeyPinStore({ api, account: OWN, ownKey: fresh.privateKey, ownPublic: fresh.publicKey, marks })
    await next.load()
    expect(next.state).toBe('unreadable')
    await next.startOver(carry)
    expect(next.state).toBe('ready')
    expect(next.get(LENA)).toBe(fingerprint(lena))
    expect(marks.read(OWN).seq).toBe(2)
    const reread = new KeyPinStore({ api, account: OWN, ownKey: fresh.privateKey, ownPublic: fresh.publicKey, marks })
    await reread.load()
    expect(reread.state).toBe('ready')
    expect(reread.get(LENA)).toBe(fingerprint(lena))
    const puts = api.puts.length
    await reread.startOver()
    expect(api.puts).toHaveLength(puts)

    const broken = memoryPinApi({ version: 4, sealed: 'garbage' })
    const reset = new KeyPinStore({ api: broken, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks({ [OWN]: 6 }) })
    await reset.load()
    expect(reset.state).toBe('unreadable')
    await reset.startOver()
    expect(reset.state).toBe('ready')
    expect(broken.puts[0].version).toBe(4)
    const opened = JSON.parse(new TextDecoder().decode((await decryptBytes(broken.state().sealed!, own.privateKey, own.publicKey)).data))
    expect(opened).toMatchObject({ seq: 7, pins: {} })

    const down: PinApi = { getKeyPins: () => Promise.reject(new Error('Network down')), putKeyPins: broken.putKeyPins }
    const offline = new KeyPinStore({ api: down, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
    await offline.load()
    expect(offline.state).toBe('error')
    await offline.startOver()
    expect(offline.state).toBe('error')
  })

  it('ignores a pin list reply that arrives after the store is closed', async () => {
    let release!: () => void
    const gate = new Promise<void>((resolve) => (release = resolve))
    const api = memoryPinApi()
    const slow: PinApi = {
      getKeyPins: async () => {
        await gate
        return api.getKeyPins()
      },
      putKeyPins: api.putKeyPins,
    }
    const store = new KeyPinStore({ api: slow, account: OWN, ownKey: own.privateKey, ownPublic: own.publicKey, marks: memoryMarks() })
    const loading = store.load()
    store.close()
    release()
    await loading
    expect(store.state).toBe('closed')
  })
})

describe('The sender key', () => {
  it('says not end-to-end encrypted when the own key cannot encrypt or sign', async () => {
    publish(LENA, lena.publicKey)
    const expired = await makeKey(OWN, { keyExpirationTime: 1, date: new Date(Date.now() - 60_000) })
    expect(await checkOwnKey(expired.privateKey)).toBe(false)
    expect(await checkOwnKey(own.privateKey)).toBe(true)
    const noSigning = new Proxy(own.privateKey, {
      get: (target, property, receiver) =>
        property === 'getSigningKey' ? () => Promise.reject(new Error('Could not find valid signing key packet')) : Reflect.get(target, property, receiver),
    })
    expect(await checkOwnKey(noSigning)).toBe(false)
    const noEncryption = new Proxy(own.privateKey, {
      get: (target, property, receiver) =>
        property === 'getEncryptionKey' ? () => Promise.reject(new Error('Could not find valid encryption key packet')) : Reflect.get(target, property, receiver),
    })
    expect(await checkOwnKey(noEncryption)).toBe(false)
    const ctx = await context({ key: expired })
    expect((await evaluateSecurity(ctx, [LENA], [], [])).view).toEqual({
      state: 'plain',
      reasons: ["Your key can't encrypt or sign. Make a new one in Settings."],
    })
    expect((await evaluateSecurity(null, [LENA], [], [])).view).toEqual({ state: 'plain', reasons: ['Your key is locked.'] })
  })
})

describe('MIME parsing and building', () => {
  it('round-trips text, HTML and attachments with non-ASCII names and keeps the boundary out of the content', () => {
    const body = {
      text: 'Labas, ačiū --=_sesame_ not a boundary',
      html: '<p>Žinutė</p>',
      attachments: [{ name: 'ataskaita ž.pdf', type: 'application/pdf', bytes: new Uint8Array([0, 1, 2, 255]) }],
    }
    const bytes = buildInnerMime(body)
    const parsed = parseMime(bytes)
    expect(parsed.text).toBe(body.text)
    expect(parsed.html).toBe(body.html)
    expect(parsed.attachments[0].name).toBe('ataskaita ž.pdf')
    expect(Array.from(parsed.attachments[0].bytes)).toEqual([0, 1, 2, 255])
    const boundaries = [...new TextDecoder().decode(bytes).matchAll(/boundary="([^"]+)"/g)].map((m) => m[1])
    for (const boundary of boundaries) expect(body.text.includes(boundary)).toBe(false)
  })

  it('encodes non-ASCII subjects and names as RFC 2047 words and folds them', () => {
    const encoded = encodeWords('Susitikimas ketvirtadienį su visa komanda ir svečiais iš užsienio')
    for (const line of encoded.split('\r\n')) expect(line.length).toBeLessThanOrEqual(76)
    expect(encoded).toMatch(/^=\?UTF-8\?B\?/)
    const raw = buildEncryptedMessage(
      {
        from: { name: 'Žydrė "Quote"', email: OWN },
        to: [LENA],
        cc: [],
        bcc: [],
        subject: 'Ačiū',
        messageId: 'abc@mail.example.test',
        date: new Date('2026-12-07T10:00:00Z'),
      },
      '-----BEGIN PGP MESSAGE-----\nabc\n-----END PGP MESSAGE-----',
      { includeBcc: false },
    )
    expect(raw).toMatch(/^From: =\?UTF-8\?B\?/)
    expect(raw).toContain('Subject: =?UTF-8?B?')
    expect(raw).toContain('Date: Mon, 07 Dec 2026 10:00:00 +0000')
    expect(raw).not.toMatch(/[^\r]\n/)
  })

  it('folds a very long ASCII subject so no header line passes the RFC 5322 limit', () => {
    const subject = `${'word '.repeat(240)}end`
    const encoded = encodeWords(subject)
    for (const line of encoded.split('\r\n')) expect(line.length).toBeLessThanOrEqual(998)
    const sealed = buildSealedDraftMime({ from: OWN, to: [], cc: [], bcc: [], subject, quotesEncrypted: false }, { text: 'x', html: '', attachments: [] })
    expect(parseSealedDraft(sealed)?.headers.subject).toBe(subject)
  })

  it('keeps a line break in a sealed draft subject from adding a header', () => {
    const subject = `Ačiū\r\nBcc: ${KAI}`
    const sealed = buildSealedDraftMime({ from: OWN, to: [LENA], cc: [], bcc: [], subject, quotesEncrypted: false }, { text: 'x', html: '', attachments: [] })
    const parsed = parseSealedDraft(sealed)
    expect(parsed?.headers.bcc).toEqual([])
    expect(parsed?.headers.subject.startsWith('Ačiū')).toBe(true)
  })

  it('stops at fixed limits, cleans names and falls back to text for broken input', () => {
    let nested = 'Content-Type: text/plain\r\n\r\ndeep'
    for (let i = 0; i < 20; i++) nested = `Content-Type: multipart/mixed; boundary="b${i}"\r\n\r\n--b${i}\r\n${nested}\r\n--b${i}--\r\n`
    expect(parseMime(new TextEncoder().encode(nested)).text).toBe('')
    const many = ['Content-Type: multipart/mixed; boundary="x"', '']
    for (let i = 0; i < 300; i++) many.push('--x', 'Content-Type: application/octet-stream', 'Content-Disposition: attachment; filename="a.bin"', '', 'AA')
    many.push('--x--')
    expect(parseMime(new TextEncoder().encode(many.join('\r\n'))).attachments.length).toBeLessThanOrEqual(MAX_MIME_PARTS)
    const unsafe = parseMime(
      new TextEncoder().encode(
        'Content-Type: multipart/mixed; boundary="y"\r\n\r\n--y\r\nContent-Type: text/plain\r\n\r\nhi\r\n--y\r\nContent-Type: weird type!!\r\nContent-Disposition: attachment; filename="../../etc/‮passwd"\r\nContent-Transfer-Encoding: base64\r\n\r\n%%%notbase64\r\n--y--',
      ),
    )
    expect(unsafe.attachments[0].name).toBe('passwd')
    expect(unsafe.attachments[0].type).toBe('application/octet-stream')
    expect(parseMime(new TextEncoder().encode('just some words\nwith no headers')).text).toBe('just some words\nwith no headers')
    expect(parseMime(new TextEncoder().encode('Content-Type: text/plain\r\n\r\nfirst\r\n\r\nsecond\r\nthird')).text).toBe('first\n\nsecond\nthird')
    expect(parseMime(new TextEncoder().encode('Content-Type: multipart/mixed\r\n\r\nno boundary here')).text).toBe(
      'Content-Type: multipart/mixed\r\n\r\nno boundary here',
    )
  })
})

describe('building encrypted sends', () => {
  it('refuses to build when the plan is not end-to-end encrypted', async () => {
    const plan: SecurityPlan = { recipients: '', view: { state: 'plain', reasons: [] }, context: null, keys: new Map() }
    await expect(
      buildEncryptedSend(plan, { from: { name: '', email: OWN }, to: [LENA], cc: [], bcc: [], subject: 'x' }, { text: 'x', html: '', attachments: [] }),
    ).rejects.toThrow('The message cannot be encrypted.')
  })
})

describe('Export of encrypted mail', () => {
  it('exports the ciphertext of an encrypted message and never its decrypted text', () => {
    const opened = {
      id: 'enc-2',
      mailbox: 'inbox',
      unread: false,
      from: { name: 'Lena', email: LENA },
      to: [{ name: 'Mira', email: OWN }],
      receivedAt: '2026-12-07T10:00:00Z',
      subject: 'Codes',
      preview: 'decrypted quince-5150',
      textBody: 'decrypted quince-5150',
      pgpBlobId: 'blob9',
      security: { encrypted: true, decrypted: true, signed: true, verified: true },
    } as MailMessage
    const armored = '-----BEGIN PGP MESSAGE-----\n\nwcBMA\n-----END PGP MESSAGE-----'
    const eml = exportMessageToEml(opened, new Map([['enc-2', armored]]))
    expect(eml).toContain('-----BEGIN PGP MESSAGE-----')
    expect(eml).not.toContain('quince-5150')
    expect(exportMessageToEml(opened)).not.toContain('quince-5150')
    expect(exportMessagesToMbox([opened])).not.toContain('quince-5150')
  })

  it('downloads the ciphertext of blob-backed messages and names each one that could not be downloaded', async () => {
    const base = { mailbox: 'inbox', unread: false, from: { name: '', email: LENA }, to: [], receivedAt: '2026-12-07T10:00:00Z', subject: 's', preview: '', textBody: '' }
    const list = [
      { ...base, id: 'a', pgpBlobId: 'blob-a', security: { encrypted: true, decrypted: false, signed: false, verified: false } },
      { ...base, id: 'b', textBody: 'plain', security: { encrypted: false, decrypted: true, signed: false, verified: false } },
    ] as MailMessage[]
    const found = await collectEncryptedArmor(list, async (blobId) => (blobId === 'blob-a' ? '-----BEGIN PGP MESSAGE-----\nx\n-----END PGP MESSAGE-----' : null))
    expect(found.armor.get('a')).toContain('BEGIN PGP MESSAGE')
    expect(found.missing.size).toBe(0)
    expect([...(await collectEncryptedArmor(list, async () => null)).missing]).toEqual(['a'])
    const offline = await collectEncryptedArmor(list, () => Promise.reject(new Error('offline')))
    expect([...offline.missing]).toEqual(['a'])
    expect(offline.armor.size).toBe(0)
    expect(leftOutMessage(1)).toBe("1 encrypted message couldn't be downloaded, so it was left out.")
    expect(leftOutMessage(3)).toBe("3 encrypted messages couldn't be downloaded, so they were left out.")
  })
})

function deferred<T = void>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function sessionWith(options: { settleMs?: number; carries?: ReturnType<typeof memoryCarries>; api?: PinApi; marks?: ReturnType<typeof memoryMarks>; drafts?: Partial<KeySessionDrafts>; checkKey?: (key: openpgp.PrivateKey) => Promise<boolean> } = {}) {
  const api = options.api ?? memoryPinApi()
  const marks = options.marks ?? memoryMarks()
  const unlocks: boolean[] = []
  const drafts: KeySessionDrafts = {
    lockPrepare: async () => undefined,
    afterLock: vi.fn(),
    afterUnlock: (rekeyed: boolean) => {
      unlocks.push(rekeyed)
    },
    ...options.drafts,
  }
  const cleared = vi.fn()
  const server: SessionServer = { published: null, fails: false }
  const carries = options.carries ?? memoryCarries()
  const session = new KeySession({
    pinApi: () => api,
    marks,
    carries,
    published: async () => {
      await server.wait
      if (server.fails) throw new Error('offline')
      return server.published
    },
    lookup,
    ownAddresses: () => new Set<string>(),
    drafts,
    clearDecrypted: cleared,
    changed: () => undefined,
    preview: false,
    settleMs: options.settleMs,
    checkKey: options.checkKey,
  })
  servers.set(session, server)
  return { session, api, marks, drafts, cleared, unlocks, server, carries }
}

interface SessionServer {
  published: string | null
  fails: boolean
  wait?: Promise<unknown>
}

const servers = new WeakMap<KeySession, SessionServer>()

function unlock(session: KeySession, key: openpgp.PrivateKey, input: { account: string; published: string | null }): Promise<'open' | 'superseded'> {
  const server = servers.get(session)
  if (server) server.published = input.published
  return session.activate(key, { account: input.account })
}

function memoryCarries(): PinCarryStore & { values: Map<string, string> } {
  const values = new Map<string, string>()
  return {
    values,
    read: (account) => values.get(account) ?? null,
    write: (account, sealed) => void values.set(account, sealed),
    clear: (account) => void values.delete(account),
  }
}

function grouped(fp: string): string {
  return fp.toLowerCase().replace(/(.{4})/g, '$1 ').trim()
}

describe('Key session unlock, lock and switch', () => {
  let ownNext: Pair

  beforeAll(async () => {
    ownNext = await makeKey(OWN)
  })

  it('refuses to start without an account or with a key that is not the published one', async () => {
    const { session, marks } = sessionWith()
    await expect(unlock(session, own.privateKey, { account: '', published: fingerprint(own) })).rejects.toThrow(MAILBOX_NOT_READY_MESSAGE)
    await expect(unlock(session, own.privateKey, { account: OWN, published: fingerprint(stranger) })).rejects.toThrow(KEY_NOT_PUBLISHED_MESSAGE)
    await expect(unlock(session, own.privateKey, { account: OWN, published: null })).rejects.toThrow(KEY_NOT_PUBLISHED_MESSAGE)
    expect(session.key).toBeNull()
    expect(session.phase).toBe('locked')
    expect(marks.values).toEqual({})
  })

  it('seals the pin list, its mark and the own address check to the account it is given', async () => {
    const api = memoryPinApi()
    const { session, marks } = sessionWith({ api })
    expect(await unlock(session, own.privateKey, { account: OWN, published: grouped(fingerprint(own)) })).toBe('open')
    const context = session.context as E2eeContext
    await context.pins.pin(LENA, fingerprint(lena), undefined)
    expect(Object.keys(marks.values)).toEqual([OWN])
    const opened = await decryptBytes(api.state().sealed as string, own.privateKey, own.publicKey)
    expect(JSON.parse(new TextDecoder().decode(opened.data)).account).toBe(OWN)
    expect(isOwnAddress(context, OWN)).toBe(true)
    expect(isOwnAddress(context, 'mira@other.example.test')).toBe(false)
  })

  it('lets a lock that arrives during an unlock win, so the key is never kept', async () => {
    const check = deferred<boolean>()
    const { session } = sessionWith({ checkKey: () => check.promise })
    const pending = unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await vi.waitFor(() => expect(session.phase).toBe('opening'))
    expect(await session.lock()).toBe(true)
    check.resolve(true)
    expect(await pending).toBe('superseded')
    expect(session.key).toBeNull()
    expect(session.context).toBeNull()
    expect(session.phase).toBe('locked')
  })

  it('lets a sign out during a key switch win, so neither key is kept', async () => {
    const flush = deferred()
    const { session, cleared } = sessionWith({ drafts: { lockPrepare: () => flush.promise } })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    const switching = unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    await vi.waitFor(() => expect(session.phase).toBe('closing'))
    session.close()
    flush.resolve()
    expect(await switching).toBe('superseded')
    expect(session.key).toBeNull()
    expect(session.context).toBeNull()
    expect(session.phase).toBe('locked')
    expect(cleared).toHaveBeenCalled()
  })

  it('stops new submissions as soon as a lock starts while drafts can still be sealed', async () => {
    const flush = deferred()
    let sealable = false
    const box: { session?: KeySession; gen: number } = { gen: 0 }
    const { session } = sessionWith({
      drafts: {
        lockPrepare: async () => {
          sealable = Boolean(box.session?.isCurrent(box.gen))
          await flush.promise
        },
      },
    })
    box.session = session
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    box.gen = (session.context as E2eeContext).gen
    expect(session.canSubmit(box.gen)).toBe(true)
    const locking = session.lock()
    expect(session.canSubmit(box.gen)).toBe(false)
    expect(sealable).toBe(true)
    flush.resolve()
    expect(await locking).toBe(true)
    expect(session.isCurrent(box.gen)).toBe(false)
    expect(session.key).toBeNull()
  })

  it('moves saved keys to a new key and tells drafts when the key changed', async () => {
    const { session, api, marks, unlocks } = sessionWith()
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    expect(await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })).toBe('open')
    expect(session.pinState).toBe('ready')
    expect(session.carryPending).toBe(false)
    expect((session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))
    const reread = new KeyPinStore({ api, account: OWN, ownKey: ownNext.privateKey, ownPublic: ownNext.publicKey, marks })
    await reread.load()
    expect(reread.get(LENA)).toBe(fingerprint(lena))
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(unlocks).toEqual([false, true, false])
  })

  it('waits for a pin write from the old key before it copies the saved keys', async () => {
    const api = memoryPinApi()
    const gate = deferred()
    let holding = false
    const slow: PinApi = {
      getKeyPins: () => api.getKeyPins(),
      putKeyPins: async (version, sealed) => {
        if (holding) {
          holding = false
          await gate.promise
        }
        return api.putKeyPins(version, sealed)
      },
    }
    const { session } = sessionWith({ api: slow })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    holding = true
    const pinning = (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    const switching = unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    await new Promise((resolve) => setTimeout(resolve, 10))
    gate.resolve()
    await pinning
    expect(await switching).toBe('open')
    expect((session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))
  })

  it('keeps the saved keys after a failed move and moves them on Try again', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    api.failNext = true
    expect(await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })).toBe('open')
    expect(session.pinState).toBe('unreadable')
    expect(session.carryPending).toBe(true)
    await session.retry()
    expect(session.pinState).toBe('ready')
    expect(session.carryPending).toBe(false)
    expect((session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))
  })

  it('moves saved keys after a conflict with another writer', async () => {
    const api = memoryPinApi()
    let conflictNext = false
    const racing: PinApi = {
      getKeyPins: () => api.getKeyPins(),
      putKeyPins: async (version, sealed) => {
        if (conflictNext) {
          conflictNext = false
          throw new KeyPinConflictError()
        }
        return api.putKeyPins(version, sealed)
      },
    }
    const { session } = sessionWith({ api: racing })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    conflictNext = true
    expect(await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })).toBe('open')
    expect(session.pinState).toBe('ready')
    expect((session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))
  })

  it('starts over with the carried keys rather than an empty list', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    api.failNext = true
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(session.carryPending).toBe(true)
    await session.startOver()
    expect((session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))
  })

  it('keeps saved keys across a lock and drops them at sign out', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    await session.lock()
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect((session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))

    const other = memoryPinApi()
    const second = sessionWith({ api: other })
    await unlock(second.session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (second.session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    await second.session.lock()
    second.session.close()
    await unlock(second.session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(second.session.pinState).toBe('unreadable')
    expect(second.session.carryPending).toBe(false)
    await second.session.startOver()
    expect((second.session.context as E2eeContext).pins.get(LENA)).toBeUndefined()
  })
})

describe('Drafts and sends across a key change', () => {
  let ownNext: Pair
  let kaiNewer: Pair

  beforeAll(async () => {
    ;[ownNext, kaiNewer] = await Promise.all([makeKey(OWN), makeKey(KAI)])
  })

  it('reseals drafts sealed to the old key when the key changes', async () => {
    const ctxA = await context()
    const ctxB = await context({ key: ownNext, gen: 2 })
    let current: E2eeContext | null = ctxA
    const { client, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => current)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Plan', html: '<p>plan 4410</p>' })
    await manager.flush(draft.key)
    expect(await canDecrypt(uploads.at(-1) as string, own.privateKey)).toBe(true)
    current = ctxB
    manager.afterUnlock(true)
    await manager.flush(draft.key)
    expect(await canDecrypt(uploads.at(-1) as string, ownNext.privateKey)).toBe(true)
    expect(await canDecrypt(uploads.at(-1) as string, own.privateKey)).toBe(false)
  })

  it('saves again when the key changes while the first save is running', async () => {
    const ctxA = await context()
    const ctxB = await context({ key: ownNext, gen: 2 })
    let current: E2eeContext | null = ctxA
    const { client, uploads } = fakeEngine({
      onUpload: () => {
        current = ctxB
      },
    })
    const { manager } = managerWith(client, () => current)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Race', html: '<p>race 7730</p>' })
    await manager.flush(draft.key)
    await manager.flush(draft.key)
    expect(uploads).toHaveLength(2)
    expect(await canDecrypt(uploads[1], ownNext.privateKey)).toBe(true)
  })

  it('seals a draft that is reopened after the key was unlocked', async () => {
    const ctx = await context()
    let current: E2eeContext | null = null
    const { client, uploads } = fakeEngine()
    const { manager, notices } = managerWith(client, () => current, { undoSeconds: () => 10 })
    const draft = manager.openNew()
    expect(draft.sealed).toBe(false)
    manager.update(draft.key, { to: [LENA], subject: 'Plain', html: '<p>plain 6620</p>' })
    await manager.send(draft.key, undefined, { confirmPlain: true })
    current = ctx
    notices.runAction()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(manager.visible).toHaveLength(1)
    const reopened = manager.visible[0]
    expect(reopened.sealed).toBe(true)
    await manager.flush(reopened.key)
    expect(uploads.at(-1)).toMatch(/multipart\/encrypted/)
    expect(await canDecrypt(uploads.at(-1) as string, own.privateKey)).toBe(true)
  })

  it('drops file bytes when a draft closes, and at lock asks for files that are gone', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client } = fakeEngine()
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const bytes = (manager as unknown as { bytes: Map<string, Uint8Array> }).bytes
    const first = manager.openNew()
    await manager.attach(first.key, [new File(['closed file 3301'], 'a.txt', { type: 'text/plain' })])
    manager.update(first.key, { to: [LENA], subject: 'Close' })
    expect(bytes.size).toBe(1)
    await manager.close(first.key)
    expect(bytes.size).toBe(0)

    const second = manager.openNew()
    await manager.attach(second.key, [new File(['held file 3302'], 'b.txt', { type: 'text/plain' })])
    manager.update(second.key, { to: [LENA], subject: 'Held', html: '<p>held</p>' })
    await settle(manager, second.key)
    await manager.send(second.key)
    expect(bytes.size).toBe(1)
    manager.afterLock()
    expect(bytes.size).toBe(0)
    notices.runAction()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await new Promise((resolve) => setTimeout(resolve, 0))
    const reopened = manager.visible[0]
    expect(reopened.attachments[0].status).toBe('failed')
    expect(reopened.attachments[0].error).toBe(REATTACH_MESSAGE)
    expect(reopened.serverId).toBeNull()
  })

  it('saves only the key change the dialog showed', async () => {
    publish(KAI, kai.publicKey)
    const ctx1 = await context({ pins: { [KAI]: fingerprint(kaiOld) } })
    const ctx2 = await context({ api: memoryPinApi(), pins: { [KAI]: fingerprint(kai) }, gen: 2 })
    let current: E2eeContext | null = ctx1
    const { manager } = managerWith(null, () => current)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [KAI], subject: 'Keys' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view.state).toBe('changed')
    publish(KAI, kaiNewer.publicKey)
    current = ctx2
    await manager.confirmKeyChange(draft.key)
    expect(ctx1.pins.get(KAI)).toBe(fingerprint(kaiOld))
    expect(ctx2.pins.get(KAI)).toBe(fingerprint(kai))
    expect(manager.find(draft.key)?.error).toBe(KEY_CHANGED_AGAIN_MESSAGE)
    expect(manager.find(draft.key)?.prompt).toBe('key-change')
    publish(KAI, kai.publicKey)
  })

  it('refuses an encrypted send once a lock has started', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, uploads, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx, { e2ee: { context: () => ctx, isCurrent: () => true, canSubmit: () => false } })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Locked', html: '<p>locked</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(manager.find(draft.key)?.error).toBe('Your key was locked. Unlock it to send this message.')
    expect(uploads).toHaveLength(0)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('stops an encrypted send whose upload is running when a lock starts', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    let closing = false
    const { client, calls } = fakeEngine({
      onUpload: () => {
        closing = true
      },
    })
    const { manager } = managerWith(client, () => ctx, { e2ee: { context: () => ctx, isCurrent: () => true, canSubmit: () => !closing } })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Mid', html: '<p>mid upload</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('drops file bytes once an encrypted message is sent with no undo', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const bytes = (manager as unknown as { bytes: Map<string, Uint8Array> }).bytes
    const draft = manager.openNew()
    await manager.attach(draft.key, [new File(['sent file 3303'], 'c.txt', { type: 'text/plain' })])
    manager.update(draft.key, { to: [LENA], subject: 'Sent', html: '<p>sent</p>' })
    await settle(manager, draft.key)
    expect(bytes.size).toBe(1)
    await manager.send(draft.key)
    expect(bytes.size).toBe(0)
  })

  it('removes Bcc copies left as drafts for more than an hour', async () => {
    const { client, calls } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, args, id]) => {
          if (name === 'Email/query' && id === 'q0') return [name, { ids: [] }, id]
          if (name === 'Email/query' && id === 'o0') return [name, { ids: ['orphan1', 'held2'] }, id]
          if (name === 'EmailSubmission/query') return [name, { ids: ['p1'] }, id]
          if (name === 'EmailSubmission/get') return [name, { list: [{ id: 'p1', emailId: 'held2', undoStatus: 'pending' }] }, id]
          return defaultApi([[name, args, id]])[0]
        }),
    })
    await client.cleanupBccCopies(new Date('2030-01-01T12:00:00Z'))
    const orphans = calls.flat().find(([name, , id]) => name === 'Email/query' && id === 'o0') as Call
    expect(orphans[1].filter).toEqual({
      operator: 'AND',
      conditions: [{ hasKeyword: '$sesame_bcc_copy' }, { hasKeyword: '$draft' }, { before: '2030-01-01T11:00:00.000Z' }],
    })
    const destroy = calls.flat().find(([name, args]) => name === 'Email/set' && args.destroy) as Call
    expect(destroy[1].destroy).toEqual(['orphan1'])
  })
})

function sealList(signer: Pair, payload: unknown, recipient: Pair = signer): Promise<string> {
  return encryptBytes(new TextEncoder().encode(JSON.stringify(payload)), [recipient.publicKey], signer.privateKey)
}

describe('Saved keys when keys change elsewhere', () => {
  let ownNext: Pair

  beforeAll(async () => {
    ownNext = await makeKey(OWN)
  })

  it('asks the server for the published key at unlock and refuses a key it no longer publishes', async () => {
    const api = memoryPinApi()
    const { session, server } = sessionWith({ api })
    server.published = fingerprint(ownNext)
    await expect(session.activate(own.privateKey, { account: OWN })).rejects.toThrow(KEY_NOT_PUBLISHED_MESSAGE)
    server.published = fingerprint(own)
    server.fails = true
    await expect(session.activate(own.privateKey, { account: OWN })).rejects.toThrow(PUBLISHED_CHECK_MESSAGE)
    expect(session.key).toBeNull()
    expect(api.puts).toHaveLength(0)
  })

  it('lets a lock win while the published key is still being checked', async () => {
    const check = deferred()
    const { session, server } = sessionWith()
    server.wait = check.promise
    const pending = unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await session.lock()
    check.resolve()
    expect(await pending).toBe('superseded')
    expect(session.key).toBeNull()
    expect(session.phase).toBe('locked')
  })

  it('writes nothing when another device published a new key before Start over', async () => {
    const api = memoryPinApi()
    const { session, server } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    const theirs = { version: 7, sealed: await sealList(ownNext, { v: 1, account: OWN, seq: 4, pins: { [KAI]: fingerprint(kai) } }) }
    api.set(theirs)
    await (session.context as E2eeContext).pins.load()
    expect(session.pinState).toBe('unreadable')
    server.published = fingerprint(ownNext)
    await expect(session.startOver()).rejects.toThrow(KEY_NOT_PUBLISHED_MESSAGE)
    expect(api.state()).toEqual(theirs)
  })

  it('does not move saved keys once a different key is published', async () => {
    const api = memoryPinApi()
    const { session, server } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    api.failNext = true
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(session.carryPending).toBe(true)
    const before = { ...api.state() }
    server.published = fingerprint(stranger)
    await expect(session.retry()).rejects.toThrow(KEY_NOT_PUBLISHED_MESSAGE)
    expect(api.state()).toEqual(before)
    expect(session.pinState).toBe('unreadable')
  })

  it('moves a copy only while the server still holds the version it was read at', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    await session.lock()
    const newer = { version: api.state().version + 1, sealed: await sealList(own, { v: 1, account: OWN, seq: 5, pins: { [LENA]: fingerprint(lena), [KAI]: fingerprint(kai) } }) }
    api.set(newer)
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(session.pinState).toBe('unreadable')
    expect(session.carryPending).toBe(false)
    expect(api.state()).toEqual(newer)
  })

  it('reads the list again with the old key at a switch, so pins saved on another device move too', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    api.set({ version: api.state().version + 1, sealed: await sealList(own, { v: 1, account: OWN, seq: 5, pins: { [LENA]: fingerprint(lena), [KAI]: fingerprint(kai) } }) })
    expect(await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })).toBe('open')
    expect(session.pinState).toBe('ready')
    expect((session.context as E2eeContext).pins.get(KAI)).toBe(fingerprint(kai))
  })

  it('refuses pin writes once a lock starts, so the copy holds every pin', async () => {
    const flush = deferred()
    const { session } = sessionWith({ drafts: { lockPrepare: () => flush.promise } })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    const pins = (session.context as E2eeContext).pins
    const locking = session.lock()
    await expect(pins.pin(KAI, fingerprint(kai), undefined)).rejects.toThrow('Saved keys are unavailable.')
    flush.resolve()
    await locking
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect((session.context as E2eeContext).pins.get(KAI)).toBeUndefined()
  })

  it('reports an unlock as overtaken when a lock arrives while saved keys load', async () => {
    const gate = deferred()
    const api = memoryPinApi()
    let held = false
    const slow: PinApi = {
      getKeyPins: async () => {
        if (!held) {
          held = true
          await gate.promise
        }
        return api.getKeyPins()
      },
      putKeyPins: (version, sealed) => api.putKeyPins(version, sealed),
    }
    const carries = memoryCarries()
    const read = vi.spyOn(carries, 'read')
    const { session } = sessionWith({ api: slow, carries })
    const pending = unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await vi.waitFor(() => expect(session.phase).toBe('open'))
    expect(await session.lock()).toBe(true)
    gate.resolve()
    expect(await pending).toBe('superseded')
    expect(session.key).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('does not write a copy over an unreadable list when the same key is unlocked again', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    await session.lock()
    const odd = { version: api.state().version, sealed: await sealList(stranger, { v: 1, account: OWN, seq: 9, pins: {} }, own) }
    api.set(odd)
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    expect(session.pinState).toBe('unreadable')
    expect(session.carryPending).toBe(false)
    expect(api.state()).toEqual(odd)
  })

  it('offers the rollback choice even when a copy is held', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    const pins = (session.context as E2eeContext).pins
    await pins.pin(LENA, fingerprint(lena), undefined)
    const older = { ...api.state() }
    await pins.pin(KAI, fingerprint(kai), undefined)
    await session.lock()
    api.set({ version: api.state().version + 1, sealed: older.sealed })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    expect(session.pinState).toBe('rollback')
    expect(session.carryPending).toBe(false)
  })

  it('offers the rollback choice when the new key reads an older list than this browser saw', async () => {
    const api = memoryPinApi()
    const marks = memoryMarks()
    const { session } = sessionWith({ api, marks })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    await session.lock()
    marks.values[OWN] = { seq: 9, digest: '' }
    api.set({ version: api.state().version, sealed: await sealList(ownNext, { v: 1, account: OWN, seq: 3, pins: {} }) })
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(session.pinState).toBe('rollback')
    expect(session.carryPending).toBe(false)
  })

  it('reports an unlock as overtaken when a lock arrives while saved keys move', async () => {
    const gate = deferred()
    const api = memoryPinApi()
    let holdPut = false
    const slow: PinApi = {
      getKeyPins: () => api.getKeyPins(),
      putKeyPins: async (version, sealed) => {
        if (holdPut) {
          holdPut = false
          await gate.promise
        }
        return api.putKeyPins(version, sealed)
      },
    }
    const { session } = sessionWith({ api: slow, settleMs: 20 })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    holdPut = true
    const pending = unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    await vi.waitFor(() => expect(holdPut).toBe(false))
    expect(await session.lock()).toBe(true)
    gate.resolve()
    expect(await pending).toBe('superseded')
    expect(session.key).toBeNull()
  })

  it('keeps a copy sealed to the new key in this browser, so a reload still moves it', async () => {
    const api = memoryPinApi()
    const marks = memoryMarks()
    const first = sessionWith({ api, marks })
    await unlock(first.session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (first.session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    api.failNext = true
    await unlock(first.session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(first.session.carryPending).toBe(true)
    expect(first.carries.values.has(OWN)).toBe(true)
    first.session.close()

    const reloaded = sessionWith({ api, marks, carries: first.carries })
    await unlock(reloaded.session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(reloaded.session.pinState).toBe('ready')
    expect((reloaded.session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))
    expect(first.carries.values.has(OWN)).toBe(false)
  })

  it('stores the copy before a new key is published, so closing the tab during the switch loses nothing', async () => {
    const api = memoryPinApi()
    const marks = memoryMarks()
    const first = sessionWith({ api, marks })
    await unlock(first.session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (first.session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    await first.session.stageSwitch(ownNext.privateKey)

    const reloaded = sessionWith({ api, marks, carries: first.carries })
    await unlock(reloaded.session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect((reloaded.session.context as E2eeContext).pins.get(LENA)).toBe(fingerprint(lena))
  })

  it('ignores a stored copy that another key signed or that names another account', async () => {
    const carry = { account: OWN, from: fingerprint(own), snapshot: { pins: new Map([[LENA, fingerprint(lena)]]), seq: 1, version: 1 } }
    const forged = await encryptBytes(
      new TextEncoder().encode(JSON.stringify({ v: 1, kind: 'carry', account: OWN, from: fingerprint(own), version: 1, seq: 1, pins: { [LENA]: fingerprint(stranger) } })),
      [ownNext.publicKey],
      stranger.privateKey,
    )
    expect(await openPinCarry(forged, OWN, ownNext.privateKey)).toBeNull()
    const sealed = await sealPinCarry(carry, ownNext.privateKey)
    expect(await openPinCarry(sealed, 'kai@mail.example.test', ownNext.privateKey)).toBeNull()
    expect((await openPinCarry(sealed, OWN, ownNext.privateKey))?.snapshot.pins.get(LENA)).toBe(fingerprint(lena))

    const api = memoryPinApi({ version: 1, sealed: await sealList(own, { v: 1, account: OWN, seq: 1, pins: {} }) })
    const carries = memoryCarries()
    carries.values.set(OWN, forged)
    const { session } = sessionWith({ api, carries })
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(session.pinState).toBe('unreadable')
    expect(api.puts).toHaveLength(0)
  })

  it('moves a stored copy only when this browser has seen no newer list', async () => {
    const carry = { account: OWN, from: fingerprint(own), snapshot: { pins: new Map([[LENA, fingerprint(lena)]]), seq: 3, version: 1 } }
    for (const [seen, moves] of [[3, true], [4, false]] as const) {
      const api = memoryPinApi({ version: 1, sealed: await sealList(own, { v: 1, account: OWN, seq: 3, pins: {} }) })
      const carries = memoryCarries()
      carries.values.set(OWN, await sealPinCarry(carry, ownNext.privateKey))
      const { session } = sessionWith({ api, carries, marks: memoryMarks({ [OWN]: seen }) })
      await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
      expect(session.pinState, `seen ${seen}`).toBe(moves ? 'ready' : 'unreadable')
      expect(api.puts, `seen ${seen}`).toHaveLength(moves ? 1 : 0)
    }
  })
})

describe('Sends and drafts around a lock', () => {
  it('reopens an encrypted send whose undo timer ends while a lock is closing', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    let closing = false
    const { client, calls } = fakeEngine()
    const { manager, notices } = managerWith(client, () => ctx, {
      undoSeconds: () => 30,
      canHold: () => false,
      e2ee: { context: () => ctx, isCurrent: () => true, canSubmit: () => !closing },
    })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Timer', html: '<p>timer 5120</p>' })
    await settle(manager, draft.key)
    vi.useFakeTimers()
    await manager.send(draft.key)
    closing = true
    vi.advanceTimersByTime(31_000)
    vi.useRealTimers()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
    expect(manager.visible).toHaveLength(1)
    expect(notices.error).toBe('Sending stopped because your key was locked.')
  })

  it('seals a plaintext draft opened from Drafts while the key is usable', async () => {
    const ctx = await context()
    const { client, uploads } = fakeEngine()
    const { manager } = managerWith(client, () => ctx)
    const message = {
      id: 'draft-plain-1',
      from: { email: OWN, name: '' },
      to: [{ email: LENA, name: '' }],
      subject: 'Old plan',
      textBody: 'plain draft 7781',
      attachments: [],
      security: { encrypted: false, decrypted: true, signed: false, verified: false },
    } as unknown as MailMessage
    const opened = manager.openExisting(message)
    await manager.flush(opened.key)
    expect(uploads.at(-1)).toMatch(/multipart\/encrypted/)
    expect(await canDecrypt(uploads.at(-1) as string, own.privateKey)).toBe(true)
  })

  it('drops file bytes when a server held undo ends or a message is scheduled', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client } = fakeEngine({ futureRelease: true })
    const { manager } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const bytes = (manager as unknown as { bytes: Map<string, Uint8Array> }).bytes
    const held = manager.openNew()
    await manager.attach(held.key, [new File(['held file 4401'], 'h.txt', { type: 'text/plain' })])
    manager.update(held.key, { to: [LENA], subject: 'Held', html: '<p>held</p>' })
    await settle(manager, held.key)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await manager.send(held.key)
      expect(bytes.size).toBe(1)
      vi.advanceTimersByTime(10_000)
      expect(bytes.size).toBe(0)

      const later = manager.openNew()
      await manager.attach(later.key, [new File(['later file 4402'], 'l.txt', { type: 'text/plain' })])
      manager.update(later.key, { to: [LENA], subject: 'Later', html: '<p>later</p>' })
      await settle(manager, later.key)
      await manager.send(later.key, new Date(Date.now() + 3_600_000))
      expect(bytes.size).toBe(1)
      vi.advanceTimersByTime(NOTICE_WITH_ACTION_MS)
      expect(bytes.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('drops file bytes of a plaintext send when the server held undo ends or it is scheduled', async () => {
    const ctx = await context()
    let current: E2eeContext | null = ctx
    const { client } = fakeEngine({ futureRelease: true })
    const { manager } = managerWith(client, () => current, { undoSeconds: () => 10 })
    const bytes = (manager as unknown as { bytes: Map<string, Uint8Array> }).bytes
    const held = manager.openNew()
    await manager.attach(held.key, [new File(['plain held 4403'], 'p.txt', { type: 'text/plain' })])
    manager.update(held.key, { to: [LENA], subject: 'Plain held', html: '<p>plain</p>' })
    const later = manager.openNew()
    await manager.attach(later.key, [new File(['plain later 4404'], 'q.txt', { type: 'text/plain' })])
    manager.update(later.key, { to: [LENA], subject: 'Plain later', html: '<p>later</p>' })
    current = null
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await manager.send(held.key, undefined, { confirmPlain: true })
      expect(bytes.size).toBe(2)
      vi.advanceTimersByTime(10_000)
      expect(bytes.size).toBe(1)
      await manager.send(later.key, new Date(Date.now() + 3_600_000), { confirmPlain: true })
      expect(bytes.size).toBe(1)
      vi.advanceTimersByTime(NOTICE_WITH_ACTION_MS)
      expect(bytes.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('reports the To and Cc copy as canceled when moving it to Drafts fails', async () => {
    const { client } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, , id]) => {
          if (name === 'EmailSubmission/set') return [name, { updated: { s1: null }, notUpdated: { s2: { type: 'cannotUnsend' } } }, id]
          if (name === 'Email/set') return ['error', { type: 'serverFail' }, id]
          return [name, {}, id]
        }),
    })
    const outcome = await client.cancelGroup({ submissionIds: ['s1', 's2'], mainSubmissionId: 's1', emailId: 'main1', copyEmailIds: ['copy1'], draftsMailboxId: 'd', sentMailboxId: 's' })
    expect(outcome).toEqual({ status: 'partly-sent', notCanceled: ['s2'], mainCanceled: true })
  })
})

describe('Overtaken work and shared state', () => {
  let ownNext: Pair

  beforeAll(async () => {
    ownNext = await makeKey(OWN)
  })

  it('reports an overtaken unlock as overtaken even when its published key check fails', async () => {
    const check = deferred()
    const { session, server } = sessionWith()
    server.wait = check.promise
    server.published = fingerprint(stranger)
    const pending = session.activate(own.privateKey, { account: OWN })
    await session.lock()
    check.resolve()
    expect(await pending).toBe('superseded')
  })

  it('reports a failed move on Try again', async () => {
    const api = memoryPinApi()
    const { session } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    api.failNext = true
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(session.carryPending).toBe(true)
    api.failNext = true
    await expect(session.retry()).rejects.toThrow('Network down')
    expect(session.carryPending).toBe(true)
  })

  it('writes nothing from Try again when a newer unlock starts before it finishes', async () => {
    const api = memoryPinApi()
    const { session, server } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    api.failNext = true
    await unlock(session, ownNext.privateKey, { account: OWN, published: fingerprint(ownNext) })
    expect(session.carryPending).toBe(true)
    const writes = api.puts.length
    const check = deferred()
    server.wait = check.promise
    const retrying = session.retry()
    const newer = session.activate(own.privateKey, { account: OWN }).catch((err: unknown) => err)
    check.resolve()
    await expect(retrying).resolves.toBeUndefined()
    expect(await newer).toBeInstanceOf(KeyActivationError)
    expect(api.puts).toHaveLength(writes)
    expect(session.carryPending).toBe(true)
  })

  it('says whether a copy of saved keys is held after a lock', async () => {
    const { session } = sessionWith()
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    expect(session.holdsCopy).toBe(false)
    await session.lock()
    expect(session.holdsCopy).toBe(true)
    session.close()
    expect(session.holdsCopy).toBe(false)
  })

  it('drops only the sent message bytes when its undo window ends', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client } = fakeEngine({ futureRelease: true })
    const { manager } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const bytes = (manager as unknown as { bytes: Map<string, Uint8Array> }).bytes
    const sent = manager.openNew()
    await manager.attach(sent.key, [new File(['sent file 5501'], 's.txt', { type: 'text/plain' })])
    manager.update(sent.key, { to: [LENA], subject: 'Sent', html: '<p>sent</p>' })
    await settle(manager, sent.key)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await manager.send(sent.key)
      const kept = bytes.keys().next().value as string
      ;(manager as unknown as { drafts: unknown[] }).drafts.splice(0)
      bytes.set('in-flight-file', new Uint8Array([1, 2, 3]))
      vi.advanceTimersByTime(10_000)
      expect(bytes.has(kept)).toBe(false)
      expect(bytes.has('in-flight-file')).toBe(true)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows a composer as not end-to-end encrypted while a lock is closing, and refuses Send with the lock message', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => ctx, { e2ee: { context: () => ctx, isCurrent: () => true, canSubmit: () => false } })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Closing', html: '<p>closing</p>' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.security.view.state).not.toBe('e2ee')
    await manager.send(draft.key)
    expect(manager.find(draft.key)?.error).toBe('Your key was locked. Unlock it to send this message.')
    expect(manager.find(draft.key)?.prompt).toBeNull()
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('keeps a key check that Send waits on when another change refreshes every composer', async () => {
    publish(LENA, lena.publicKey)
    const base = await context()
    const gate = deferred()
    const slow = async (address: string, signal?: AbortSignal): Promise<WkdResult> => {
      await gate.promise
      if (signal?.aborted) return { status: 'failed' }
      return lookup(address)
    }
    const ctx: E2eeContext = { ...base, keyring: new RecipientKeyring({ lookup: slow, pins: () => base.pins }) }
    const { manager } = managerWith(null, () => ctx)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Wait' })
    const waiting = manager.refreshSecurity(draft.key)
    manager.refreshAll()
    gate.resolve()
    expect((await waiting)?.view.state).toBe('e2ee')
  })

  it('reopens the composer on Undo when the To and Cc copy was canceled but could not move to Drafts', async () => {
    publish(LENA, lena.publicKey)
    publish(PAT, pat.publicKey)
    const ctx = await context()
    const { client } = fakeEngine({
      api: (methodCalls) =>
        methodCalls.map(([name, args, id]) => {
          if (name === 'EmailSubmission/set' && args.update) return [name, { updated: { 'sub-sm': null }, notUpdated: { 'sub-sc0': { type: 'cannotUnsend' } } }, id]
          if (name === 'Email/set' && args.update && JSON.stringify(args.update).includes('keywords/$draft')) return ['error', { type: 'serverFail' }, id]
          return defaultApi([[name, args, id]])[0]
        }),
    })
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], bcc: [PAT], subject: 'Undo', html: '<p>undo</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    expect(manager.visible).toHaveLength(0)
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
  })
})

describe('Send after a key switch during its key check', () => {
  let ownNext: Pair

  beforeAll(async () => {
    ownNext = await makeKey(OWN)
  })

  it('refuses a send whose key check ran under a key that was switched meanwhile', async () => {
    publish(LENA, lena.publicKey)
    const first = await context()
    const second = await context({ key: ownNext, gen: 2 })
    const gate = deferred()
    const held: E2eeContext = {
      ...first,
      keyring: new RecipientKeyring({
        lookup: async (address) => {
          await gate.promise
          return lookup(address)
        },
        pins: () => first.pins,
      }),
    }
    let current: E2eeContext = held
    const { client, uploads, calls } = fakeEngine()
    const { manager } = managerWith(client, () => current, {
      e2ee: { context: () => current, isCurrent: (gen) => current.gen === gen, canSubmit: (gen) => current.gen === gen },
    })
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Switch', html: '<p>switch 6611</p>' })
    const sending = manager.send(draft.key)
    current = second
    gate.resolve()
    await sending
    expect(manager.find(draft.key)?.error).toBe('Your key was locked. Unlock it to send this message.')
    expect(uploads.filter((body) => body.includes('multipart/encrypted') && !body.includes('X-Sesame-Draft'))).toHaveLength(0)
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })
})

describe('Work overtaken by a lock, and state kept across refreshes', () => {
  it('lets the later of two overlapping unlocks win', async () => {
    const check = deferred()
    const { session, server } = sessionWith()
    server.published = fingerprint(own)
    server.wait = check.promise
    const first = session.activate(own.privateKey, { account: OWN })
    const second = session.activate(own.privateKey, { account: OWN })
    check.resolve()
    expect(await first).toBe('superseded')
    expect(await second).toBe('open')
  })

  it('keeps no key when a sign out arrives while the published key is checked', async () => {
    const check = deferred()
    const { session, server } = sessionWith()
    server.published = fingerprint(own)
    server.wait = check.promise
    const pending = session.activate(own.privateKey, { account: OWN })
    session.close()
    check.resolve()
    expect(await pending).toBe('superseded')
    expect(session.key).toBeNull()
  })

  it('reports nothing from Start over or Try again once a lock overtook them', async () => {
    const api = memoryPinApi()
    const { session, server } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    api.set({ version: 5, sealed: await sealList(stranger, { v: 1, account: OWN, seq: 2, pins: {} }, own) })
    await (session.context as E2eeContext).pins.load()
    const check = deferred()
    server.wait = check.promise
    server.fails = true
    const starting = session.startOver()
    const retrying = session.retry()
    await session.lock()
    check.resolve()
    await expect(starting).resolves.toBeUndefined()
    await expect(retrying).resolves.toBeUndefined()
  })

  it('reports nothing from Start over when a lock starts before it finishes', async () => {
    for (const fails of [true, false]) {
      const api = memoryPinApi()
      const closing = deferred()
      const { session, server } = sessionWith({ api, drafts: { lockPrepare: () => closing.promise } })
      await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
      api.set({ version: 5, sealed: await sealList(stranger, { v: 1, account: OWN, seq: 2, pins: {} }, own) })
      await (session.context as E2eeContext).pins.load()
      const check = deferred()
      server.wait = check.promise
      server.fails = fails
      const starting = session.startOver()
      const locking = session.lock()
      check.resolve()
      await expect(starting).resolves.toBeUndefined()
      expect(api.puts).toHaveLength(0)
      closing.resolve()
      await locking
    }
  })

  it('reports nothing from Try again when a lock starts while the saved keys reload', async () => {
    const api = memoryPinApi()
    const down: PinApi = {
      getKeyPins: async () => {
        throw new Error('offline')
      },
      putKeyPins: (version, sealed) => api.putKeyPins(version, sealed),
    }
    const closing = deferred()
    const { session } = sessionWith({ api: down, drafts: { lockPrepare: () => closing.promise } })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    expect(session.pinState).toBe('error')
    const retrying = session.retry()
    const locking = session.lock()
    await expect(retrying).resolves.toBeUndefined()
    closing.resolve()
    await locking
  })

  it('reports nothing from Start over when a newer unlock starts before it finishes', async () => {
    const api = memoryPinApi()
    const { session, server } = sessionWith({ api })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    api.set({ version: 5, sealed: await sealList(stranger, { v: 1, account: OWN, seq: 2, pins: {} }, own) })
    await (session.context as E2eeContext).pins.load()
    const check = deferred()
    server.wait = check.promise
    server.fails = true
    const starting = session.startOver()
    const newer = session.activate(own.privateKey, { account: OWN }).catch((err: unknown) => err)
    check.resolve()
    await expect(starting).resolves.toBeUndefined()
    expect(await newer).toBeInstanceOf(Error)
  })

  it('stores the copy taken at a lock when the switch is staged again after it', async () => {
    const next = await makeKey(OWN)
    const carries = memoryCarries()
    const { session } = sessionWith({ carries })
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    await session.stageSwitch(next.privateKey)
    expect((await openPinCarry(carries.values.get(OWN) as string, OWN, next.privateKey))?.snapshot.pins.has(LENA)).toBe(false)
    await (session.context as E2eeContext).pins.pin(LENA, fingerprint(lena), undefined)
    await session.lock()
    await session.stageSwitch(next.privateKey)
    expect((await openPinCarry(carries.values.get(OWN) as string, OWN, next.privateKey))?.snapshot.pins.get(LENA)).toBe(fingerprint(lena))
  })

  it('says so when Try again cannot load the saved keys either', async () => {
    let down = false
    const api = memoryPinApi()
    const flaky: PinApi = {
      getKeyPins: async () => {
        if (down) throw new Error('offline')
        return api.getKeyPins()
      },
      putKeyPins: (version, sealed) => api.putKeyPins(version, sealed),
    }
    const { session } = sessionWith({ api: flaky })
    down = true
    await unlock(session, own.privateKey, { account: OWN, published: fingerprint(own) })
    expect(session.pinState).toBe('error')
    await expect(session.retry()).rejects.toThrow(PINS_UNAVAILABLE_MESSAGE)
    down = false
    await session.retry()
    expect(session.pinState).toBe('ready')
  })

  it('keeps file bytes for a message sent again after Undo when the first undo window ends', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client } = fakeEngine({ futureRelease: true })
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const bytes = (manager as unknown as { bytes: Map<string, Uint8Array> }).bytes
    const draft = manager.openNew()
    await manager.attach(draft.key, [new File(['again file 7701'], 'a.txt', { type: 'text/plain' })])
    manager.update(draft.key, { to: [LENA], subject: 'Again', html: '<p>again</p>' })
    await settle(manager, draft.key)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      await manager.send(draft.key)
      notices.runAction()
      await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
      const reopened = manager.visible[0]
      await settle(manager, reopened.key)
      vi.advanceTimersByTime(5_000)
      await manager.send(reopened.key)
      vi.advanceTimersByTime(5_000)
      expect(bytes.size).toBe(1)
      vi.advanceTimersByTime(5_000)
      expect(bytes.size).toBe(0)
    } finally {
      vi.useRealTimers()
    }
  })

  it('seals the plaintext copy again when Undo returns a sealed draft that was sent in plaintext', async () => {
    const ctx = await context()
    const model = new SendingModel()
    const { manager, notices } = managerWith(model.client, () => ctx, { undoSeconds: () => 10 })
    const draft = manager.openNew()
    manager.update(draft.key, { to: ['no-key-7703@example.test'], subject: 'Plain anyway', html: '<p>plain anyway 7703</p>' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.sealed).toBe(true)
    await manager.send(draft.key, undefined, { confirmPlain: true })
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    const reopened = manager.visible[0]
    await manager.flush(reopened.key)
    await vi.waitFor(() => expect(model.emails.size).toBe(1))
    const [saved] = model.stored('mb-drafts')
    expect(model.raw(saved)).toMatch(/multipart\/encrypted/)
    expect(await canDecrypt(model.raw(saved), own.privateKey)).toBe(true)
  })

  it.each([
    { label: 'undo without hold', refuse: false, patch: { canHold: () => false, undoSeconds: () => 10 }, lock: false, undo: true },
    { label: 'refused send', refuse: true, patch: {}, lock: false, undo: false },
    { label: 'refused send after the undo delay', refuse: true, patch: { canHold: () => false, undoSeconds: () => 0.05 }, lock: false, undo: false },
    { label: 'undo after lock', refuse: false, patch: { undoSeconds: () => 10 }, lock: true, undo: true },
  ])('seals the plaintext copy again when a sealed draft sent in plaintext comes back by $label', async (item) => {
    const ctx = await context()
    const model = new SendingModel()
    const { manager, notices } = managerWith(model.client, () => ctx, item.patch)
    const draft = manager.openNew()
    if (item.lock) await manager.attach(draft.key, [new File(['plain file 7704'], 'p.txt', { type: 'text/plain' })])
    manager.update(draft.key, { to: ['no-key-7704@example.test'], subject: 'Plain path', html: '<p>plain path 7704</p>' })
    await settle(manager, draft.key)
    expect(manager.find(draft.key)?.sealed).toBe(true)
    if (item.refuse) model.fault = (name) => (name === 'EmailSubmission/set' ? 'refuse' : undefined)
    await manager.send(draft.key, undefined, { confirmPlain: true })
    if (item.lock) manager.afterLock()
    if (item.undo) notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    await manager.flush(manager.visible[0].key)
    await vi.waitFor(() => expect(model.emails.size).toBe(1))
    const [saved] = model.stored('mb-drafts')
    expect(model.raw(saved)).toMatch(/multipart\/encrypted/)
    expect(model.raw(saved)).not.toContain('plain path 7704')
    expect(manager.visible[0].serverId).toBe(saved.id)
    expect(model.submissions.size).toBe(item.label === 'undo after lock' ? 1 : 0)
    expect(model.delivered()).toEqual([])
  })

  it('keeps the encrypted copy in Drafts when Undo reopens a held message whose files are gone', async () => {
    publish(LENA, lena.publicKey)
    const ctx = await context()
    const { client, uploads, calls } = fakeEngine({ futureRelease: true })
    const { manager, notices } = managerWith(client, () => ctx, { undoSeconds: () => 10 })
    const draft = manager.openNew()
    await manager.attach(draft.key, [new File(['gone file 7702'], 'a.txt', { type: 'text/plain' })])
    manager.update(draft.key, { to: [LENA], subject: 'Gone', html: '<p>gone</p>' })
    await settle(manager, draft.key)
    await manager.send(draft.key)
    manager.afterLock()
    notices.runAction()
    await vi.waitFor(() => expect(manager.visible).toHaveLength(1))
    const reopened = manager.visible[0]
    expect(reopened.attachments[0].error).toBe(REATTACH_MESSAGE)
    expect(reopened.serverId).toBeNull()
    const before = calls.length
    await manager.flush(reopened.key)
    expect(uploads.at(-1)).toMatch(/multipart\/encrypted/)
    expect(calls.slice(before).flat().some(([name, args]) => name === 'Email/set' && args.destroy)).toBe(false)
  })

  it('says the key was locked when Send finishes its key check after the key dropped', async () => {
    publish(LENA, lena.publicKey)
    const base = await context()
    const gate = deferred()
    const held: E2eeContext = {
      ...base,
      keyring: new RecipientKeyring({
        lookup: async () => {
          await gate.promise
          return { status: 'failed' }
        },
        pins: () => base.pins,
      }),
    }
    let current: E2eeContext | null = held
    const { client, calls } = fakeEngine()
    const { manager } = managerWith(client, () => current)
    const draft = manager.openNew()
    manager.update(draft.key, { to: [LENA], subject: 'Dropped', html: '<p>dropped</p>' })
    const sending = manager.send(draft.key)
    current = null
    gate.resolve()
    await sending
    expect(manager.find(draft.key)?.error).toBe('Your key was locked. Unlock it to send this message.')
    expect(methodNames(calls)).not.toContain('EmailSubmission/set')
  })

  it('quotes the text of decrypted mail in a reply, whether the ciphertext was inline or a blob', () => {
    const base = { id: 'q', mailbox: 'inbox', unread: false, from: { name: 'Lena', email: LENA }, to: [], receivedAt: '2026-12-07T10:00:00Z', subject: 's', preview: '', textBody: 'quoted text 8804', htmlBody: '<p>quoted html <b>8805</b></p>', security: { encrypted: true, decrypted: true, signed: false, verified: false } } as MailMessage
    for (const message of [{ ...base, pgpBlobId: 'blob-q' }, { ...base, pgpArmor: '-----BEGIN PGP MESSAGE-----\nx\n-----END PGP MESSAGE-----' }]) {
      const quote = buildReplyQuote(message)
      expect(quote.text).toContain('> quoted text 8804')
      expect(quote.text).not.toContain('quoted html')
    }
    expect(buildReplyQuote({ ...base, security: { ...base.security, encrypted: false } }).text).toContain('quoted html')
  })

  it('keeps a decrypted body across a refresh only while the sender and ciphertext stay the same', () => {
    type Item = { from: { email: string; name: string }; pgpArmor?: string; pgpBlobId?: string; textBody: string; preview: string; security: { encrypted: boolean; decrypted: boolean } }
    const base: Item = { from: { email: LENA, name: '' }, pgpArmor: 'armor-1', textBody: '', preview: 'Encrypted message', security: { encrypted: true, decrypted: false } }
    const decrypted: Item = { ...base, textBody: 'secret 8801', preview: 'secret 8801', security: { encrypted: true, decrypted: true } }
    expect(keepDecrypted(decrypted, { ...base }).textBody).toBe('secret 8801')
    expect(keepDecrypted(decrypted, { ...base, from: { email: KAI, name: '' } }).textBody).toBe('')
    expect(keepDecrypted(decrypted, { ...base, pgpArmor: 'armor-2' }).textBody).toBe('')
    expect(keepDecrypted(decrypted, { ...base, pgpArmor: undefined, pgpBlobId: 'blob-1' }).textBody).toBe('')
    expect(sameEncryptedSource(base, { ...base, from: { email: LENA.toUpperCase(), name: 'Lena' } } as Item)).toBe(true)
    const locked: Item = { ...base, textBody: 'locked 8802', preview: 'locked 8802' }
    expect(keepDecrypted(locked, { ...base, textBody: 'fresh 8803' }).textBody).toBe('fresh 8803')
  })
})

describe.each(['plain', 'encrypted'])('%s submission result', (mode) => {
  it.each([
    ['Outbound mail is temporarily paused for this mailbox', 'Sending paused. Ask for a review in Help.', 'MAIL-FROM'],
    ['Outbound mail is temporarily paused for this mailbox', 'Sending paused. Ask for a review in Help.', 'DATA'],
    ['Limit of 1 external recipients in 60 minutes. Try later or ask Support for a higher limit.', '1 external recipient in 60 minutes'],
    ['Limit of 15 external recipients in 60 minutes. Try later or ask Support for a higher limit.', '15 external recipients in 60 minutes'],
    ['Limit of 150 external recipients in 24 hours. Try later or ask Support for a higher limit.', '150 external recipients in 24 hours'],
    ['Sending paused. This message exceeds the limit of 30 external recipients in 60 minutes. Contact Support for review.', 'Sending paused'],
    ['Sending paused. A message to more than 15 external recipients pauses sending. Contact Support for review.', 'more than 15 external recipients pauses sending. Ask for a review in Help.'],
    ['Sending paused. A message to more than 15 external recipients pauses sending. Visit an unknown site.', 'The message was not sent.'],
    ['Verify your email address in Account before sending outside Sesame.', 'Verify your email'],
    ['Limit of 50 external recipients in 24 hours. Visit an unknown site.', 'The message was not sent.'],
    ['Sending outside Sesame is paused for everyone. Try again later.', 'paused for everyone right now', 'DATA', '451 4.7.1'],
    ['Sending outside Sesame is paused for everyone. Visit an unknown site.', 'The message was not sent.', 'DATA', '451 4.7.1'],
  ])('handles a refused submission %# with %s', async (reason, expected, stage = 'DATA', code = '550 5.7.1') => {
    const { client } = fakeEngine({
      api: (methods) => defaultApi(methods).map((response) => {
        const [name, , tag] = response as Call
        if (name !== 'EmailSubmission/set') return response
        const key = mode === 'plain' ? 'sub0' : 'sm'
        const refusal = stage === 'MAIL-FROM'
          ? { type: 'forbiddenMailFrom', description: `Server rejected MAIL-FROM: 550 5.7.1 ${reason}` }
          : { type: 'forbiddenToSend', description: `Server rejected DATA: ${code} ${reason}` }
        return [name, { notCreated: { [key]: refusal } }, tag]
      }),
    })
    const target = { draftsMailboxId: 'drafts', sentMailboxId: 'sent', replaceId: 'original' }
    const send = mode === 'plain'
      ? client.sendDraft({ ...target, message: { from: { name: '', email: OWN }, to: [LENA], cc: [], bcc: [], subject: 'Plans', html: '', text: 'Hello', attachments: [] } })
      : client.sendEncryptedGroup({ ...target, from: OWN, main: { raw: 'fictional', rcptTo: [LENA] }, copies: [] })
    await expect(send).rejects.toMatchObject({ message: expect.stringContaining(expected), draftId: expect.any(String) })
    if (reason.endsWith('ask Support for a higher limit.')) {
      await expect(send).rejects.toThrow('ask for more in Help.')
    }
    await expect(send).rejects.not.toThrow('unknown site')
  })

  it.each(['lost', 'missing', 'invalid', 'conflicting', 'duplicate', 'mismatched'])('keeps the original draft on a %s response', async (fault) => {
    const { client, calls } = fakeEngine({
      api: (methods) => {
        const responses = defaultApi(methods) as Call[]
        const submission = responses.find(([name]) => name === 'EmailSubmission/set')
        if (!submission) return responses
        const key = mode === 'plain' ? 'sub0' : 'sm'
        if (fault === 'lost') throw new Error('connection reset')
        if (fault === 'missing') submission[1] = {}
        if (fault === 'invalid') submission[1].created = { [key]: { id: '../wrong' } }
        if (fault === 'conflicting') submission[1].notCreated = { [key]: { type: 'forbidden' } }
        if (fault === 'duplicate') responses.push(submission)
        if (fault === 'mismatched') submission[2] = 'other'
        return responses
      },
    })
    const target = { draftsMailboxId: 'drafts', sentMailboxId: 'sent', replaceId: 'original' }
    const send = mode === 'plain'
      ? client.sendDraft({ ...target, message: { from: { name: '', email: OWN }, to: [LENA], cc: [], bcc: [], subject: 'Plans', html: '', text: 'Hello', attachments: [] } })
      : client.sendEncryptedGroup({ ...target, from: OWN, main: { raw: 'fictional', rcptTo: [LENA] }, copies: [] })
    await expect(send).rejects.toMatchObject({ message: expect.stringContaining('Check Sent'), draftId: 'original' })
    expect(calls.flat().filter(([name]) => name === 'EmailSubmission/set')).toHaveLength(1)
    expect(calls.flat().some(([, args]) => args.destroy)).toBe(false)
  })
})
