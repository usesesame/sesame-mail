import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/svelte'
import type * as OpenPGP from 'openpgp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { DraftManager } from '../src/lib/drafts.svelte'
import { KeySession } from '../src/lib/keySession'
import { ACCOUNT_API, ADDRESS, FakeServer, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'
import { openSettings } from './support/ui'

const keys = vi.hoisted(() => ({
  generated: [] as Array<{ fingerprint: string; privateKeyArmored: string; publicKeyArmored: string }>,
  byArmor: new Map<string, string>(),
  decryptGate: Promise.resolve() as Promise<void>,
  plaintext: '',
}))

vi.mock('../src/lib/navigate', () => ({ navigateTo: () => undefined }))

vi.mock('../src/lib/pgp', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/lib/pgp')>()
  const fake = (fingerprint: string): OpenPGP.PrivateKey => {
    const pub = { getFingerprint: () => fingerprint.toLowerCase() }
    return { getFingerprint: () => fingerprint.toLowerCase(), toPublic: () => pub } as unknown as OpenPGP.PrivateKey
  }
  return {
    ...actual,
    generateLocalKeyPair: async () => {
      const next = keys.generated.shift()
      if (!next) throw new Error('No fictional key left.')
      keys.byArmor.set(next.privateKeyArmored, next.fingerprint)
      return next
    },
    unlockPrivateKey: async (armored: string) => {
      const fingerprint = keys.byArmor.get(armored.trim())
      if (!fingerprint) throw new Error('Unable to unlock private key.')
      return fake(fingerprint)
    },
    checkOwnKey: async () => true,
    decryptBytes: async () => {
      await keys.decryptGate
      return { data: new TextEncoder().encode(keys.plaintext || 'Content-Type: text/plain; charset=utf-8\r\n\r\nsecret body 9901'), signed: false, verified: false }
    },
  }
})

const FP_A = 'A1B2C3D4E5F60718293A4B5C6D7E8F9001122334'
const FP_B = 'B1B2C3D4E5F60718293A4B5C6D7E8F9001122334'
const ARMOR_A = '-----BEGIN PGP PRIVATE KEY BLOCK-----\nfictional key a\n-----END PGP PRIVATE KEY BLOCK-----'

function keyPair(fingerprint: string) {
  return {
    fingerprint,
    privateKeyArmored: `-----BEGIN PGP PRIVATE KEY BLOCK-----\nfictional ${fingerprint}\n-----END PGP PRIVATE KEY BLOCK-----`,
    publicKeyArmored: `-----BEGIN PGP PUBLIC KEY BLOCK-----\nfictional ${fingerprint}\n-----END PGP PUBLIC KEY BLOCK-----`,
  }
}

let server: FakeServer
let published: string | null
let mailboxFails: boolean

function profile() {
  return { primaryAddress: ADDRESS, aliases: [], customDomains: [], planTier: 'free', quotaBytes: 15e9, usedBytes: 1e9, ...(published ? { pgpFingerprint: published } : {}) }
}

beforeEach(() => {
  window.localStorage.clear()
  keys.generated = []
  keys.byArmor = new Map([[ARMOR_A, FP_A]])
  keys.decryptGate = Promise.resolve()
  keys.plaintext = ''
  published = null
  mailboxFails = false
  server = new FakeServer()
  server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () => (mailboxFails ? json({ error: { code: 'unavailable', message: 'Down.' } }, 503) : json(profile())))
  server.route(`GET ${ACCOUNT_API}/v1/mail/key-pins`, () => json({ version: 0, sealed: null }))
  vi.stubGlobal('URL', Object.assign(URL, { createObjectURL: () => 'blob:fictional', revokeObjectURL: () => undefined }))
  startLiveSession(server)
})

afterEach(() => {
  cleanup()
  endLiveSession()
})

async function signIn(): Promise<void> {
  render(App)
  await waitFor(() => expect(screen.getAllByRole('button', { name: /Account menu/ }).length).toBeGreaterThan(0))
}

async function openEncryption(): Promise<void> {
  await openSettings()
  await fireEvent.click(screen.getByRole('button', { name: /Encryption/ }))
}

async function createKey(): Promise<void> {
  await fireEvent.input(screen.getByLabelText('New key passphrase'), { target: { value: 'fictional passphrase 12' } })
  await fireEvent.click(screen.getByRole('button', { name: 'Create and download key' }))
}

async function unlockA(): Promise<void> {
  await fireEvent.input(screen.getByLabelText('Armored private key'), { target: { value: ARMOR_A } })
  await fireEvent.input(screen.getByLabelText('Unlock passphrase'), { target: { value: 'fictional passphrase 12' } })
  await fireEvent.click(screen.getByRole('button', { name: 'Unlock' }))
}

async function menuItems(): Promise<string[]> {
  await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
  const items = screen.getAllByRole('menuitem').map((item) => item.textContent?.trim() ?? '')
  await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  return items
}

describe('keys in a signed-in mailbox', () => {
  it('keeps showing no key, and offers no Unlock key, when publishing a new key fails', async () => {
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => json({ error: { code: 'failed', message: 'Key upload failed.' } }, 500))
    await signIn()
    await openEncryption()
    await createKey()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Key upload failed.'))
    expect(screen.getByText('No key yet')).toBeTruthy()
    expect(await menuItems()).not.toContain('Unlock key')
  })

  it('unlocks a new key for the real mailbox address once it is published', async () => {
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      return json(profile())
    })
    await signIn()
    await openEncryption()
    await createKey()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    await waitFor(() => expect(Object.keys(window.localStorage).filter((name) => name.startsWith('sesame-mail:pin-seq:'))).toEqual([`sesame-mail:pin-seq:${ADDRESS}`]))
  })

  it('locks the old key when the new key cannot be unlocked after it is published', async () => {
    published = FP_A
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      mailboxFails = true
      return json(profile())
    })
    await signIn()
    await openEncryption()
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    const staged = vi.spyOn(KeySession.prototype, 'stageSwitch')
    const locked = vi.spyOn(KeySession.prototype, 'lock')
    await createKey()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Your new key is published but couldn't be unlocked here."))
    await waitFor(() => expect(screen.getByLabelText('Armored private key')).toBeTruthy())
    expect(screen.queryByText('Unlocked')).toBeNull()
    expect(staged).toHaveBeenCalledTimes(2)
    expect(locked).toHaveBeenCalledTimes(1)
    expect(staged.mock.invocationCallOrder[1]).toBeGreaterThan(locked.mock.invocationCallOrder[0])
    staged.mockRestore()
    locked.mockRestore()
  })

  it('shows nothing after sign out when an unlock was still checking the published key', async () => {
    published = FP_A
    let release: () => void = () => undefined
    let hold = false
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, async () => {
      if (hold) await new Promise<void>((resolve) => (release = resolve))
      return json({ ...profile(), pgpFingerprint: FP_B })
    })
    await signIn()
    await openEncryption()
    hold = true
    await unlockA()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(screen.getByRole('button', { name: 'Sign in with Sesame' })).toBeTruthy()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('says the saved keys move to a new key only when this tab holds a copy of them', async () => {
    published = FP_A
    await signIn()
    await openEncryption()
    expect(screen.getByText(/Unlock your current key first/)).toBeTruthy()
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    await waitFor(() => expect(Object.keys(window.localStorage)).toContain(`sesame-mail:pin-seq:${ADDRESS}`))
    await fireEvent.click(screen.getByRole('button', { name: 'Lock key' }))
    await waitFor(() => expect(screen.getAllByText('Key locked.').length).toBeGreaterThan(0))
    expect(screen.getByLabelText('Armored private key')).toBeTruthy()
    expect(screen.queryByText(/Unlock your current key first/)).toBeNull()
    expect(screen.getByText("Mail sent to your current key won't open with a new key.")).toBeTruthy()
  })

  it('does not show a decrypted body on a message the server changed while it was decrypting', async () => {
    published = FP_A
    const encrypted = (from: string) => ({
      id: 'm-secret',
      mailboxIds: { 'mb-in': true },
      subject: 'Sealed note',
      from: [{ name: from, email: `${from.toLowerCase()}@example.test` }],
      receivedAt: '2026-12-07T10:00:00Z',
      textBody: [{ partId: '1' }],
      bodyValues: { '1': { value: '-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake9902\n-----END PGP MESSAGE-----' } },
      keywords: { $seen: true },
    })
    server.messages = [encrypted('Lena')]
    let release!: () => void
    keys.decryptGate = new Promise<void>((resolve) => {
      release = resolve
    })
    await signIn()
    await openEncryption()
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    await fireEvent.click(screen.getAllByRole('button', { name: /^Inbox/ })[0])
    await waitFor(() => expect(document.querySelector('[data-message-id="m-secret"]')).toBeTruthy())
    await fireEvent.click(document.querySelector('[data-message-id="m-secret"]') as HTMLElement)
    await fireEvent.click(await screen.findByRole('button', { name: 'Decrypt' }))
    server.messages = [encrypted('Kai')]
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(document.querySelector('[data-message-id="m-secret"]')?.textContent).toContain('Kai'))
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(document.body.textContent).not.toContain('secret body 9901')
  })


  it('shows the subject from inside the encrypted part once the message is decrypted', async () => {
    published = FP_A
    keys.plaintext = 'Subject: Quarterly plan\r\nHP-Outer: Subject: [...]\r\nContent-Type: text/plain; charset=utf-8; hp="cipher"\r\n\r\nsecret body 9903'
    server.messages = [
      {
        id: 'm-hidden',
        mailboxIds: { 'mb-in': true },
        subject: '[...]',
        from: [{ name: 'Lena', email: 'lena@example.test' }],
        receivedAt: '2026-12-07T10:00:00Z',
        textBody: [{ partId: '1' }],
        bodyValues: { '1': { value: '-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake9903\n-----END PGP MESSAGE-----' } },
        keywords: { $seen: true },
      },
    ]
    await signIn()
    await openEncryption()
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    await fireEvent.click(screen.getAllByRole('button', { name: /^Inbox/ })[0])
    await waitFor(() => expect(document.querySelector('[data-message-id="m-hidden"]')).toBeTruthy())
    expect(document.querySelector('[data-message-id="m-hidden"]')?.textContent).toContain('[...]')
    await fireEvent.click(document.querySelector('[data-message-id="m-hidden"]') as HTMLElement)
    await fireEvent.click(await screen.findByRole('button', { name: 'Decrypt' }))
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9903'))
    expect(document.querySelector('[data-message-id="m-hidden"]')?.textContent).toContain('Quarterly plan')
    expect(document.querySelector('[data-message-id="m-hidden"]')?.textContent).not.toContain('[...]')
  })

  it('exports every other message, and says how many were left out, when encrypted mail cannot be downloaded', async () => {
    const files: Blob[] = []
    URL.createObjectURL = (blob: Blob | MediaSource) => {
      files.push(blob as Blob)
      return 'blob:fictional'
    }
    server.messages = [
      { id: 'm-plain', mailboxIds: { 'mb-in': true }, subject: 'Plain note', from: [{ name: 'Lena', email: 'lena@example.test' }], receivedAt: '2026-12-07T10:00:00Z', textBody: [{ partId: '1' }], bodyValues: { '1': { value: 'plain body 9911' } }, keywords: { $seen: true } },
      {
        id: 'm-gone',
        mailboxIds: { 'mb-in': true },
        subject: 'Gone note',
        from: [{ name: 'Kai', email: 'kai@example.test' }],
        receivedAt: '2026-12-07T11:00:00Z',
        bodyStructure: { type: 'multipart/encrypted', subParts: [{ type: 'application/pgp-encrypted', blobId: 'blob-version' }, { type: 'application/octet-stream', blobId: 'blob-gone', size: 80 }] },
        keywords: { $seen: true },
      },
    ]
    await signIn()
    await waitFor(() => expect(document.querySelector('[data-message-id="m-gone"]')).toBeTruthy())
    await fireEvent.click(document.querySelector('[data-message-id="m-gone"]') as HTMLElement)
    await fireEvent.click(await screen.findByRole('button', { name: 'More actions' }))
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Export EML' }))
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Couldn't download the encrypted message."))
    expect(files).toHaveLength(0)
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: /^Export/ }))
    const buttons = screen.getAllByRole('button', { name: 'Export' })
    await fireEvent.click(buttons[buttons.length - 1])
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("1 encrypted message couldn't be downloaded, so it was left out."))
    expect(files).toHaveLength(1)
    const mbox = await files[0].text()
    expect(mbox).toContain('plain body 9911')
    expect(mbox).not.toContain('Gone note')
  })

})

describe('a stored draft with an unlocked key', () => {
  it.each(['stays unlocked', 'is locked'])('waits for the draft text when the key %s', async (outcome) => {
    published = FP_A
    server.messages = [{
      id: 'm-1', blobId: 'b-1', mailboxIds: { 'mb-drafts': true }, keywords: { $draft: true, $seen: true },
      from: [{ name: null, email: ADDRESS }], to: [{ name: null, email: 'lena@example.test' }], subject: 'Plans', preview: 'First line',
      receivedAt: '2026-12-20T10:00:00Z', textBody: [{ partId: '1', type: 'text/plain' }], htmlBody: [{ partId: '1', type: 'text/plain' }],
      bodyValues: { '1': { value: 'First line\nSecond line' } },
    }]
    let release = (): void => undefined
    const held = new Promise<void>((resolve) => { release = resolve })
    server.route(`POST ${JMAP}/jmap/api`, async (_url, _init, body) => {
      const [name, args] = (body as { methodCalls: [string, { fetchTextBodyValues?: boolean }][] }).methodCalls[0]
      if (name === 'Email/get' && args.fetchTextBodyValues) await held
      return server.handleJmap(body)
    })
    const opened = vi.spyOn(DraftManager.prototype, 'openExisting')
    const saved = vi.spyOn(DraftManager.prototype, 'flush')
    await signIn()
    await openEncryption()
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    await fireEvent.click(screen.getAllByRole('button', { name: /^Drafts/ })[0])
    await waitFor(() => expect(document.querySelector('[data-message-id="m-1"]')).toBeTruthy())
    await fireEvent.click(document.querySelector('[data-message-id="m-1"]') as HTMLElement)
    if (outcome === 'is locked') {
      await openEncryption()
      await fireEvent.click(screen.getByRole('button', { name: 'Lock key' }))
      await waitFor(() => expect(screen.queryByText('Unlocked')).toBeNull())
    }
    expect(opened).not.toHaveBeenCalled()
    expect(saved).not.toHaveBeenCalled()
    release()
    if (outcome === 'is locked') {
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0))
      expect(opened).not.toHaveBeenCalled()
    } else {
      await waitFor(() => expect(opened).toHaveBeenCalledTimes(1))
      expect(opened.mock.calls[0][0].textBody).toBe('First line\nSecond line')
      expect(document.querySelector('[data-composer]')?.textContent).toContain('Second line')
    }
    opened.mockRestore()
    saved.mockRestore()
  })
})
