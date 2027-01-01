import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/svelte'
import { IDBFactory } from 'fake-indexeddb'
import type * as OpenPGP from 'openpgp'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import App from '../src/App.svelte'
import { DraftManager } from '../src/lib/drafts.svelte'
import { FileVault } from '../src/lib/fileVault'
import { TAB_RETURN_MS, TAB_SEEN_EVERY_MS } from '../src/lib/openKey'
import { JmapClient } from '../src/lib/jmap'
import { KeySession } from '../src/lib/keySession'
import { OpenedPreviews } from '../src/lib/openedPreviews.svelte'
import { ACCOUNT_API, ADDRESS, FakeServer, JMAP, endLiveSession, json, startLiveSession } from './support/liveServer'
import { enterPassphrase, messageRoot, newPassphrase, openSettings, pasteKey } from './support/ui'

const keys = vi.hoisted(() => ({
  generated: [] as Array<{ fingerprint: string; privateKeyArmored: string; publicKeyArmored: string }>,
  byArmor: new Map<string, string>(),
  decryptGate: Promise.resolve() as Promise<void>,
  sealGate: Promise.resolve() as Promise<void>,
  deviceGate: Promise.resolve() as Promise<void>,
  plaintext: '',
  readableBy: '',
  decrypts: 0,
  seals: 0,
  left: [] as string[],
}))

vi.mock('../src/lib/navigate', () => ({ navigateTo: (url: string) => { keys.left.push(url) }, replaceWith: (url: string) => { keys.left.push(url) } }))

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
      if (armored.includes('no passphrase')) throw new Error('Private key must be passphrase-protected.')
      const fingerprint = keys.byArmor.get(armored.trim())
      if (!fingerprint) throw new Error('Unable to unlock private key.')
      return fake(fingerprint)
    },
    checkOwnKey: async () => true,
    encryptWithPassphrase: async (text: string, passphrase: string) => {
      await keys.deviceGate
      return btoa(JSON.stringify({ text, passphrase }))
    },
    encryptKeyBackup: async (text: string, passphrase: string) => {
      keys.seals += 1
      await keys.sealGate
      return btoa(JSON.stringify({ text, passphrase }))
    },
    lockKey: async (key: OpenPGP.PrivateKey) => {
      const armored = `-----BEGIN PGP PRIVATE KEY BLOCK-----\nrelocked ${key.getFingerprint()}\n-----END PGP PRIVATE KEY BLOCK-----`
      keys.byArmor.set(armored, key.getFingerprint().toUpperCase())
      return armored
    },
    decryptWithPassphrase: async (sealed: string, passphrase: string) => {
      const record = JSON.parse(atob(sealed)) as { text: string; passphrase: string }
      if (record.passphrase !== passphrase) throw new Error('Incorrect key passphrase')
      return record.text
    },
    encryptBytes: async () => 'fictional sealed bytes',
    exportOpenKey: (key: OpenPGP.PrivateKey) => `open:${key.getFingerprint()}`,
    importOpenKey: async (text: string) => fake(text.slice(5).toUpperCase()),
    decryptBytes: async (armored: string, key: OpenPGP.PrivateKey) => {
      keys.decrypts += 1
      if (armored.includes('olderkey') || (keys.readableBy && key.getFingerprint().toUpperCase() !== keys.readableBy)) throw new Error('Session key decryption failed.')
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
  keys.sealGate = Promise.resolve()
  keys.deviceGate = Promise.resolve()
  keys.plaintext = ''
  keys.readableBy = ''
  keys.decrypts = 0
  keys.seals = 0
  keys.left = []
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
  const replace = screen.queryByRole('button', { name: 'Replace key' })
  if (replace) await fireEvent.click(replace)
  await newPassphrase('fictional lantern copper tide', replace ? 'Create new key' : 'Create key')
}

async function unlockA(): Promise<void> {
  await pasteKey(ARMOR_A, 'fictional passphrase 12')
}

async function menuItems(): Promise<string[]> {
  await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
  const items = screen.getAllByRole('menuitem').map((item) => item.textContent?.trim() ?? '')
  await fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })
  return items
}

describe('keys in a signed-in mailbox', () => {
  it('keeps showing no key, and offers no Unlock mail, when publishing a new key fails', async () => {
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => json({ error: { code: 'failed', message: 'Key upload failed.' } }, 500))
    await signIn()
    await openEncryption()
    await createKey()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Key upload failed.'))
    expect(screen.getByText('Create your key')).toBeTruthy()
    expect(await menuItems()).not.toContain('Unlock mail')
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
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("Your new key is ready but couldn't be unlocked here."))
    await waitFor(() => expect(screen.getByLabelText('Unlock passphrase')).toBeTruthy())
    expect(screen.queryByText('Unlocked')).toBeNull()
    expect(screen.queryByText('Drop your key file here')).toBeNull()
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
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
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
    await fireEvent.click(screen.getByRole('button', { name: 'Lock mail' }))
    await waitFor(() => expect(screen.getAllByText('Mail locked.').length).toBeGreaterThan(0))
    expect(screen.getByLabelText('Unlock passphrase')).toBeTruthy()
    expect(screen.queryByText(/Unlock your current key first/)).toBeNull()
    expect(screen.getByText(/Only do this if someone else may have your key/)).toBeTruthy()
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
    server.messages = [encrypted('Kai')]
    await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
    await waitFor(() => expect(document.querySelector('[data-message-id="m-secret"]')?.textContent).toContain('Kai'))
    release()
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(document.body.textContent).not.toContain('secret body 9901')
  })


  describe('pictures that came inside an encrypted message', () => {
    const part = (type: string, head: string, body: string) => `--b\r\nContent-Type: ${type}\r\n${head}\r\n${body}\r\n`
    const picture = (id: string, name: string, body = 'iVBORw0KGgo=') => part('image/png', `Content-ID: <${id}@example.test>\r\nContent-Transfer-Encoding: base64\r\nContent-Disposition: inline; filename="${name}"\r\n`, body)
    const sealed = (html: string, ...pictures: string[]) => `Content-Type: multipart/related; boundary=b\r\n\r\n${part('text/html', '', html)}${pictures.join('')}--b--\r\n`
    const listed = (label = 'Attachments') => [...document.querySelectorAll(`[aria-label="${label}"] .decrypted-file-name`)].map((name) => name.textContent)
    const image = () => messageRoot()!.querySelector('img') as HTMLImageElement
    const group = () => screen.getByText('Pictures in this message').closest('details') as HTMLDetailsElement
    const row = (id: string) => document.querySelector(`[data-message-id="${id}"]`) as HTMLElement

    async function openSealed(plaintext: string): Promise<void> {
      published = FP_A
      keys.plaintext = plaintext
      server.messages = ['m-secret', 'm-next'].map((id, index) => ({
        id, mailboxIds: { 'mb-in': true }, subject: `Sealed ${id}`, from: [{ name: 'Lena', email: 'lena@example.test' }], receivedAt: `2026-12-07T1${index}:00:00Z`, keywords: { $seen: true },
        textBody: [{ partId: '1' }], bodyValues: { '1': { value: `-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake990${index}\n-----END PGP MESSAGE-----` } },
      }))
      await signIn()
      await openEncryption()
      await unlockA()
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
      await fireEvent.click(screen.getAllByRole('button', { name: /^Inbox/ })[0])
      await waitFor(() => expect(row('m-secret')).toBeTruthy())
      await fireEvent.click(row('m-secret'))
      await waitFor(() => expect(image()?.getAttribute('src')).toBe('blob:fictional'))
    }

    function watchSaves(): string[] {
      const saved: string[] = []
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { saved.push(this.download) })
      return saved
    }

    afterEach(() => { vi.restoreAllMocks() })

    it('are shown where they belong, and every file stays within reach', async () => {
      const downloads = vi.spyOn(JmapClient.prototype, 'downloadBlob')
      await openSealed(sealed('<h1>Sealed page</h1><img src="cid:mark@example.test" alt="Mark"><img src="cid:fake@example.test" alt="Fake"><img src="cid:plan@example.test" alt="Plan">',
        picture('mark', 'mark.png'), picture('fake', 'fake.png', btoa('<svg/>')), picture('mark', 'second.png'), picture('loose', 'loose.png'), picture('plan', 'plan.pdf').replace('image/png', 'application/pdf')))
      await waitFor(() => expect([...messageRoot()!.querySelectorAll('img')].map(({ alt }) => alt)).toContain('Mark'))
      expect(messageRoot()!.textContent).toContain('Fake')
      expect(listed()).toEqual(['second.png', 'loose.png', 'plan.pdf'])
      expect(listed('Pictures in this message')).toEqual(['mark.png', 'fake.png'])
      await fireEvent(image(), new Event('error'))
      expect(listed('Pictures in this message')).toEqual(['mark.png', 'fake.png'])
      expect(downloads).not.toHaveBeenCalled()
      expect(screen.queryByRole('button', { name: 'Show images' })).toBeNull()
    })

    it('can be saved when they are the only files', async () => {
      const saved = watchSaves()
      await openSealed(sealed('<img src="cid:pass@example.test" alt="Pass">', picture('pass', 'pass.png')))
      expect(group().open).toBe(false)
      expect(screen.queryByRole('list', { name: 'Attachments' })).toBeNull()
      await fireEvent.click(screen.getByText('Pictures in this message'))
      await fireEvent.click(within(group()).getByRole('button', { name: 'Save' }))
      await waitFor(() => expect(saved).toEqual(['pass.png']))
    })

    it('stay open when the message is drawn again, and start closed in the next message', async () => {
      await openSealed(sealed('<img src="cid:pass@example.test" alt="Pass"><img src="https://images.example.test/a.png">', picture('pass', 'pass.png')))
      const opened = group()
      await fireEvent.click(screen.getByText('Pictures in this message'))
      await fireEvent.click(screen.getByRole('button', { name: 'Show images' }))
      await waitFor(() => expect(messageRoot()!.querySelectorAll('img')).toHaveLength(2))
      expect([group() === opened, opened.open]).toEqual([true, true])
      await fireEvent.click(row('m-next'))
      await waitFor(() => expect(group()).not.toBe(opened))
      expect(group().open).toBe(false)
    })

    it('leave nothing in memory once mail is locked', async () => {
      const kept = vi.spyOn(FileVault.prototype, 'set')
      await openSealed(sealed('<img src="cid:pass@example.test" alt="Pass">', picture('pass', 'pass.png')))
      const files = kept.mock.contexts[0] as FileVault
      expect(files.size).toBe(1)
      await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Lock mail' }))
      await waitFor(() => expect(files.size).toBe(0))
    })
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
    expect(document.querySelector('[data-message-id="m-hidden"]')?.textContent).not.toContain('[...]')
    await fireEvent.click(document.querySelector('[data-message-id="m-hidden"]') as HTMLElement)
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9903'))
    expect(document.querySelector('[data-message-id="m-hidden"]')?.textContent).toContain('Quarterly plan')
    expect(document.querySelector('[data-message-id="m-hidden"]')?.textContent).not.toContain('[...]')
  })

  it('finds mail by its hidden subject only while mail is unlocked', async () => {
    published = FP_A
    keys.plaintext = 'Subject: Quarterly plan\r\nHP-Outer: Subject: [...]\r\nContent-Type: text/plain; charset=utf-8; hp="cipher"\r\n\r\nsecret body 9903'
    server.mailboxes = [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }, { id: 'mb-sent', name: 'Sent', role: 'sent' }]
    server.messages = [{
      id: 'm-hidden', mailboxIds: { 'mb-in': true }, subject: '[...]', from: [{ name: 'Lena', email: 'lena@example.test' }],
      receivedAt: '2026-12-07T10:00:00Z', keywords: { $seen: true },
      bodyStructure: { type: 'multipart/encrypted', subParts: [{ type: 'application/pgp-encrypted', blobId: 'blob-version' }, { type: 'application/octet-stream', blobId: 'blob-hidden', size: 80 }] },
    }]
    const download = vi.spyOn(JmapClient.prototype, 'downloadPreview').mockResolvedValue('-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake9903\n-----END PGP MESSAGE-----')
    const found = () => document.querySelector('[data-message-id="m-hidden"]')
    const search = async (value: string) => fireEvent.input(screen.getByRole('searchbox', { name: 'Search mail' }), { target: { value } })
    await signIn()
    await waitFor(() => expect(found()?.textContent ?? '').toContain('Encrypted message'))
    await search('quarterly')
    await waitFor(() => expect(found()).toBeNull())
    await search('')
    await fireEvent.click(screen.getAllByRole('button', { name: /^Sent/ })[0])
    await openEncryption()
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    await waitFor(() => expect(Object.keys(window.localStorage).some((name) => name.startsWith('sesame-mail:device-key:'))).toBe(true))
    await fireEvent.click(screen.getAllByRole('button', { name: /^Sent/ })[0])
    expect(keys.decrypts).toBe(0)
    await search('quarterly')
    await waitFor(() => expect(found()?.textContent ?? '').toContain('Quarterly plan'))
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Lock mail' }))
    await waitFor(() => expect(found()).toBeNull())
    await search('lena')
    await waitFor(() => expect(found()?.textContent ?? '').toContain('Encrypted message'))
    download.mockRestore()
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

describe('a key that stays open in this browser', () => {
  const SEALED = {
    id: 'm-secret', mailboxIds: { 'mb-in': true }, subject: 'Sealed note', from: [{ name: 'Lena', email: 'lena@example.test' }],
    receivedAt: '2026-12-07T10:00:00Z', textBody: [{ partId: '1' }], keywords: { $seen: true },
    bodyValues: { '1': { value: '-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake9902\n-----END PGP MESSAGE-----' } },
  }
  const OTHER = { ...SEALED, id: 'm-plain', subject: 'Plain note', bodyValues: { '1': { value: 'plain body 9904' } } }
  const PASS = 'fictional passphrase 12'
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

  beforeEach(() => {
    published = FP_A
    server.messages = [SEALED, OTHER]
    vi.stubGlobal('indexedDB', new IDBFactory())
  })

  afterEach(settle)

  async function reload(): Promise<void> {
    await settle()
    cleanup()
    endLiveSession()
    vi.stubGlobal('indexedDB', factory)
    startLiveSession(server)
    await signIn()
  }

  let factory: IDBFactory

  async function start(): Promise<void> {
    factory = globalThis.indexedDB
    await signIn()
  }

  function keptKey(): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const request = factory.open('sesame-mail-open-key', 1)
      request.onupgradeneeded = () => request.result.createObjectStore('keys')
      request.onerror = () => reject(request.error)
      request.onsuccess = () => {
        const read = request.result.transaction('keys').objectStore('keys').get('current')
        read.onsuccess = () => {
          request.result.close()
          resolve(read.result)
        }
      }
    })
  }

  async function openNote(id = 'm-secret'): Promise<void> {
    await waitFor(() => expect(document.querySelector(`[data-message-id="${id}"]`)).toBeTruthy())
    await fireEvent.click(document.querySelector(`[data-message-id="${id}"]`) as HTMLElement)
  }

  async function choose(name: string, text: string): Promise<void> {
    const file = new File([text], name)
    file.text = async () => text
    await fireEvent.change(screen.getByLabelText('Key file'), { target: { files: [file] } })
  }

  async function unlocked(): Promise<void> {
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await pasteKey(ARMOR_A, PASS)
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
    await waitFor(() => expect(Object.keys(window.localStorage).some((name) => name.startsWith('sesame-mail:device-key:'))).toBe(true))
  }

  it('opens the message in place from a chosen key file, then opens mail by itself after a reload', async () => {
    await start()
    await openNote()
    expect(await screen.findByText('Unlock your mail to read this')).toBeTruthy()
    await choose('my-key.asc', ARMOR_A)
    await screen.findByText('my-key.asc')
    await enterPassphrase(PASS)
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
    await reload()
    await openNote()
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
    expect(screen.queryByText('Unlock your mail to read this')).toBeNull()
  })

  it('takes a dropped key file and refuses other files with a reason', async () => {
    await start()
    await openNote()
    const form = (await screen.findByLabelText('Key file')).closest('form') as HTMLFormElement
    const drop = async (name: string, text: string): Promise<void> => {
      const file = new File([text], name)
      file.text = async () => text
      await fireEvent.drop(form, { dataTransfer: { files: [file] } })
    }
    await drop('notes.txt', 'shopping list')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("That isn't a private key."))
    expect((screen.getByRole('button', { name: 'Unlock' }) as HTMLButtonElement).disabled).toBe(true)
    await drop('key.asc', ARMOR_A)
    await screen.findByText('key.asc')
    expect(screen.queryByRole('alert')).toBeNull()
    expect(document.body.textContent).not.toContain('fictional key a')
  })

  it.each([
    ['Lock mail', async () => { await openEncryption(); await fireEvent.click(screen.getByRole('button', { name: 'Lock mail' })) }],
    ['Lock mail in the account menu', async () => { await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0]); await fireEvent.click(screen.getByRole('menuitem', { name: 'Lock mail' })) }],
  ])('asks for the passphrase after a reload once %s was used', async (_name, act) => {
    await start()
    await unlocked()
    await waitFor(async () => expect(await keptKey()).toBeTruthy())
    await act()
    await waitFor(async () => expect(await keptKey()).toBeUndefined())
    await reload()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await settle()
    expect(document.body.textContent).not.toContain('secret body 9901')
    expect(screen.queryByText('Drop your key file here')).toBeNull()
    await enterPassphrase(PASS)
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
  })

  it('needs the key file again after sign out', async () => {
    await start()
    await unlocked()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    expect(document.body.textContent).not.toContain('secret body 9901')
    await reload()
    await openNote()
    expect(await screen.findByText('Drop your key file here')).toBeTruthy()
    await settle()
    expect(document.body.textContent).not.toContain('secret body 9901')
  })

  it('does not reopen a key that was replaced on another device', async () => {
    await start()
    await unlocked()
    published = FP_B
    await reload()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await settle()
    expect(document.body.textContent).not.toContain('secret body 9901')
  })

  it('keeps the close lock another tab turned on when this tab saves another setting', async () => {
    await start()
    const stored = () => JSON.parse(window.localStorage.getItem('sesame-mail.preferences') ?? '{}') as { lockOnClose?: boolean; sidebarCollapsed?: boolean }
    window.localStorage.setItem('sesame-mail.preferences', JSON.stringify({ ...stored(), lockOnClose: true }))
    const before = stored().sidebarCollapsed ?? false
    await fireEvent.click(screen.getByRole('button', { name: /sidebar/i }))
    await waitFor(() => expect(stored().sidebarCollapsed).toBe(!before))
    expect(stored().lockOnClose).toBe(true)
    await openEncryption()
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Lock when I close Mail' }).getAttribute('aria-checked')).toBe('true'))
    window.localStorage.setItem('sesame-mail.preferences', JSON.stringify({ ...stored(), lockOnClose: false }))
    await openSettings()
    await fireEvent.click(screen.getByRole('button', { name: /^Appearance|^General/ }))
    await fireEvent.click(screen.getByRole('radio', { name: 'Dark' }))
    expect(stored().lockOnClose).toBe(false)
    window.localStorage.setItem('sesame-mail.preferences', JSON.stringify({ ...stored(), lockOnClose: true }))
    await fireEvent.click(screen.getByRole('radio', { name: 'Light' }))
    expect(stored().lockOnClose).toBe(true)
    await openEncryption()
    expect(screen.getByRole('switch', { name: 'Lock when I close Mail' }).getAttribute('aria-checked')).toBe('true')
    await fireEvent.click(screen.getByRole('switch', { name: 'Lock when I close Mail' }))
    expect(stored().lockOnClose).toBe(false)
  })

  it('keeps the close lock on when the browser refuses to save settings', async () => {
    await start()
    await openEncryption()
    const refuse = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('full', 'QuotaExceededError') })
    try {
      await fireEvent.click(screen.getByRole('switch', { name: 'Lock when I close Mail' }))
      await fireEvent.click(screen.getByRole('button', { name: /sidebar/i }))
      expect(screen.getByRole('switch', { name: 'Lock when I close Mail' }).getAttribute('aria-checked')).toBe('true')
    } finally {
      refuse.mockRestore()
    }
  })

  it('says in the message when the account could not be checked for a key', async () => {
    const path = `GET ${ACCOUNT_API}/v1/mail/key-backup`
    server.route(path, () => json({ error: { code: 'unavailable' } }, 503))
    await start()
    await openNote()
    expect(await screen.findByText("We couldn't check your account for your key.")).toBeTruthy()
    server.overrides.delete(path)
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(screen.queryByText("We couldn't check your account for your key.")).toBeNull())
    expect(await screen.findByText('Drop your key file here')).toBeTruthy()
  })

  it('does not keep a new key that was locked while its account copy was still saving', async () => {
    let release!: () => void
    keys.sealGate = new Promise<void>((resolve) => { release = resolve })
    published = null
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      return json(profile())
    })
    await start()
    await openEncryption()
    await newPassphrase('fictional lantern copper tide', 'Create key')
    await waitFor(() => expect(keys.seals).toBe(1))
    await fireEvent.click(await screen.findByRole('button', { name: 'Lock mail' }))
    await screen.findByText('Locked')
    release()
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('Your key is ready.'))
    await settle()
    expect(await keptKey()).toBeUndefined()
  })

  it('erases the kept key before it leaves for the sign out page', async () => {
    await start()
    await unlocked()
    await waitFor(async () => expect(await keptKey()).toBeTruthy())
    const blocked = await new Promise<IDBDatabase>((resolve) => {
      const request = factory.open('sesame-mail-open-key', 1)
      request.onsuccess = () => resolve(request.result)
    })
    const store = blocked.transaction('keys', 'readwrite').objectStore('keys')
    let hold = true
    const spin = (): void => { store.get('current').onsuccess = () => { if (hold) spin() } }
    spin()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    await settle()
    expect(keys.left).toEqual([])
    hold = false
    await waitFor(() => expect(keys.left).toHaveLength(1))
    expect(await keptKey()).toBeUndefined()
    blocked.close()
  })

  it('leaves no locked copy when sign out happens while it was being saved', async () => {
    let release!: () => void
    keys.deviceGate = new Promise<void>((resolve) => { release = resolve })
    await start()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await pasteKey(ARMOR_A, PASS)
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    release()
    await settle()
    expect(Object.keys(window.localStorage).filter((name) => name.startsWith('sesame-mail:device-key:'))).toEqual([])
  })

  it('still opens mail for this visit when the browser refuses to keep the key', async () => {
    vi.stubGlobal('indexedDB', { open: () => { throw new Error('blocked') } })
    await start()
    await unlocked()
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('drops text that finishes decrypting after another message was opened or the key was locked', async () => {
    let release!: () => void
    keys.decryptGate = new Promise<void>((resolve) => { release = resolve })
    await start()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await pasteKey(ARMOR_A, PASS)
    await screen.findByText('Opening your message...')
    await openNote('m-plain')
    await openEncryption()
    await fireEvent.click(await screen.findByRole('button', { name: 'Lock mail' }))
    release()
    await settle()
    await fireEvent.click(screen.getAllByRole('button', { name: /^Inbox/ })[0])
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    expect(document.body.textContent).not.toContain('secret body 9901')
  })

  it('waits for the saved sender keys before it opens a message by itself', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    server.route(`GET ${ACCOUNT_API}/v1/mail/key-pins`, async () => {
      await held
      return json({ version: 0, sealed: null })
    })
    await start()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await pasteKey(ARMOR_A, PASS)
    await screen.findByText('Opening your message...')
    await settle()
    expect(keys.decrypts).toBe(0)
    release()
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
    expect(keys.decrypts).toBe(1)
  })

  it('deletes the kept key when the key is replaced, even if the new one does not open', async () => {
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      mailboxFails = true
      return json(profile())
    })
    await start()
    await unlocked()
    await waitFor(async () => expect(await keptKey()).toBeTruthy())
    await openEncryption()
    await createKey()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("couldn't be unlocked here"))
    expect(await keptKey()).toBeUndefined()
  })

  it('refuses a key file that has no passphrase and stores nothing', async () => {
    await start()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await pasteKey(ARMOR_A.replace('fictional key a', 'no passphrase'), PASS)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('This key file has no passphrase'))
    expect(await keptKey()).toBeUndefined()
    expect(Object.keys(window.localStorage).filter((name) => name.startsWith('sesame-mail:device-key:'))).toEqual([])
  })

  const closesWithTab = (): void => window.localStorage.setItem('sesame-mail.preferences', JSON.stringify({ lockOnClose: true }))

  it.each([
    ['a reload', async (saved: string | null) => { if (saved) window.sessionStorage.setItem('sesame-mail.open-key', saved) }, true],
    ['closing the tab', async () => undefined, false],
    ['reopening a closed tab later', async (saved: string | null) => {
      const copy = JSON.parse(saved ?? '{}') as { seenAt: number }
      window.sessionStorage.setItem('sesame-mail.open-key', JSON.stringify({ ...copy, seenAt: copy.seenAt - TAB_RETURN_MS - 1 }))
    }, false],
  ])('with the close lock on, after %s mail is open: %s', async (_name, returned, open) => {
    closesWithTab()
    await start()
    await unlocked()
    await waitFor(() => expect(window.sessionStorage.getItem('sesame-mail.open-key')).toBeTruthy())
    expect(await keptKey()).toBeUndefined()
    window.dispatchEvent(new Event('pagehide'))
    const saved = window.sessionStorage.getItem('sesame-mail.open-key')
    expect(saved).toContain('seenAt')
    expect(saved).not.toContain('open:')
    await settle()
    cleanup()
    endLiveSession()
    vi.stubGlobal('indexedDB', factory)
    startLiveSession(server)
    await returned(saved)
    await signIn()
    await openNote()
    if (open) await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
    else {
      await screen.findByText('Unlock your mail to read this')
      await settle()
      expect(document.body.textContent).not.toContain('secret body 9901')
    }
  })

  it('moves the open key into the tab when the close lock is turned on, and back when it is turned off', async () => {
    const tabCopy = () => window.sessionStorage.getItem('sesame-mail.open-key')
    await start()
    await unlocked()
    await waitFor(async () => expect(await keptKey()).toBeTruthy())
    await openEncryption()
    await fireEvent.click(screen.getByRole('switch', { name: 'Lock when I close Mail' }))
    await waitFor(() => expect(tabCopy()).toBeTruthy())
    expect(await keptKey()).toBeUndefined()
    await fireEvent.click(screen.getByRole('switch', { name: 'Lock when I close Mail' }))
    await waitFor(async () => expect(await keptKey()).toBeTruthy())
    expect(tabCopy()).toBeNull()
  })

  it('keeps noting that Mail is still open, so a shutdown leaves only an old copy', async () => {
    closesWithTab()
    const repeat = vi.spyOn(globalThis, 'setInterval')
    let clock: { mockRestore: () => void } | undefined
    try {
      await start()
      await unlocked()
      await waitFor(() => expect(window.sessionStorage.getItem('sesame-mail.open-key')).toBeTruthy())
      const seenAt = () => (JSON.parse(window.sessionStorage.getItem('sesame-mail.open-key') ?? '{}') as { seenAt: number }).seenAt
      const later = Date.now() + TAB_RETURN_MS * 5
      clock = vi.spyOn(Date, 'now').mockReturnValue(later)
      const mark = repeat.mock.calls.filter(([, every]) => every === TAB_SEEN_EVERY_MS).map(([run]) => run as () => void)
      expect(mark.length).toBeGreaterThan(0)
      for (const run of mark) run()
      expect(seenAt()).toBe(later)
      clock.mockRestore()
      clock = vi.spyOn(Date, 'now').mockReturnValue(later + 5)
      window.dispatchEvent(new Event('pagehide'))
      expect(seenAt()).toBe(later + 5)
    } finally {
      clock?.mockRestore()
      repeat.mockRestore()
    }
  })

  it.each([
    ['locks', true, TAB_RETURN_MS + 1, false],
    ['stays open', true, TAB_RETURN_MS - 1, true],
    ['stays open', false, TAB_RETURN_MS + 1, true],
  ])('%s when the browser brings back a page it kept, close lock %s, after %i ms', async (_name, closeLock, away, open) => {
    if (closeLock) closesWithTab()
    await start()
    await unlocked()
    const left = Date.now()
    const clock = vi.spyOn(Date, 'now').mockReturnValue(left)
    try {
      window.dispatchEvent(new Event('pagehide'))
      clock.mockReturnValue(left + away)
      window.dispatchEvent(Object.assign(new Event('pageshow'), { persisted: true }))
    } finally {
      clock.mockRestore()
    }
    await settle()
    expect(document.body.textContent?.includes('secret body 9901')).toBe(open)
  })

  describe('with encrypted mail in the list', () => {
    const MIME = {
      ...OTHER, id: 'm-mime', subject: 'Second note', textBody: [], bodyValues: {},
      bodyStructure: { type: 'multipart/encrypted', subParts: [{ type: 'application/pgp-encrypted', blobId: 'blob-version' }, { type: 'application/octet-stream', blobId: 'blob-second', size: 80 }] },
    }
    const row = () => document.querySelector('[data-message-id="m-mime"]')?.textContent ?? ''

    beforeEach(() => {
      server.messages = [SEALED, MIME]
      server.route(`GET ${JMAP}/jmap/session`, () => json({
        apiUrl: `${JMAP}/jmap/api`, downloadUrl: `${JMAP}/jmap/download/{accountId}/{blobId}/{name}?type={type}`, username: ADDRESS,
        primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acct1' }, accounts: { acct1: { accountCapabilities: {} } },
      }))
      server.route(`GET ${JMAP}/jmap/download/acct1/blob-second/encrypted.asc`, () => new Response('-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake9903\n-----END PGP MESSAGE-----'))
    })

    it('shows a line of each message once mail is unlocked and takes it away on lock', async () => {
      await start()
      await waitFor(() => expect(row()).toContain('Second note'))
      expect(row()).not.toContain('secret body 9901')
      await unlocked()
      await waitFor(() => expect(row()).toContain('secret body 9901'))
      await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Lock mail' }))
      await waitFor(() => expect(row()).not.toContain('secret body 9901'))
      expect(row()).toContain('Second note')
    })

    it('forgets the hidden subject and the line of each message at sign out', async () => {
      keys.plaintext = 'Subject: Quince-5521 plan\r\nHP-Outer: Subject: [...]\r\nContent-Type: text/plain; charset=utf-8; hp="cipher"\r\n\r\nsecret body 9901'
      server.messages = [SEALED, { ...MIME, subject: '[...]' }]
      const wanted = vi.spyOn(OpenedPreviews.prototype, 'want')
      await start()
      await unlocked()
      await waitFor(() => expect(row()).toContain('Quince-5521 plan'))
      const previews = wanted.mock.contexts[0] as OpenedPreviews
      const message = wanted.mock.calls.flatMap(([messages]) => messages).find(({ id }) => id === 'm-mime')!
      wanted.mockRestore()
      expect(previews.lineOf(message)).toEqual({ subject: 'Quince-5521 plan', preview: 'secret body 9901' })
      await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
      await screen.findByRole('button', { name: 'Sign in' })
      expect(previews.lineOf(message)).toBe(message)
    })

    it('takes the line of each message away when the key is replaced', async () => {
      keys.readableBy = FP_A
      keys.generated.push(keyPair(FP_B))
      server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
        published = FP_B
        return json(profile())
      })
      await start()
      await unlocked()
      await waitFor(() => expect(row()).toContain('secret body 9901'))
      await openEncryption()
      await createKey()
      await screen.findAllByText(/Your key is ready\./)
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
      await fireEvent.click(screen.getAllByRole('button', { name: /^Inbox/ })[0])
      await waitFor(() => expect(row()).toContain('Second note'))
      await settle()
      expect(row()).not.toContain('secret body 9901')
    })

    it.each([
      ['fetches a line again after the server was busy', 503, 2],
      ['asks once for a message the server does not have', 404, 1],
      ['asks once for a message this key cannot open', 200, 1],
    ])('%s', async (_name, status, times) => {
      let asked = 0
      server.route(`GET ${JMAP}/jmap/download/acct1/blob-second/encrypted.asc`, () => {
        asked += 1
        if (status !== 200 && asked === 1) return new Response(null, { status })
        return new Response(`-----BEGIN PGP MESSAGE-----\n\n${status === 200 ? 'olderkey' : 'wcBMA0fake9903'}\n-----END PGP MESSAGE-----`)
      })
      await start()
      await unlocked()
      await waitFor(() => expect(asked).toBeGreaterThan(0))
      await settle()
      for (const id of ['m-new-1', 'm-new-2']) {
        server.messages = [...server.messages, { ...OTHER, id, subject: `Arrived ${id}` }]
        await fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
        await waitFor(() => expect(document.querySelector(`[data-message-id="${id}"]`)).toBeTruthy())
        await waitFor(() => expect(screen.getByRole('button', { name: 'Refresh' }).getAttribute('aria-busy')).toBe('false'))
      }
      expect(asked).toBe(times)
      expect(row().includes('secret body 9901')).toBe(times === 2)
    })

    it('shows nothing when mail is locked while a line was still being opened', async () => {
      let release!: () => void
      keys.decryptGate = new Promise<void>((resolve) => { release = resolve })
      await start()
      await openNote()
      await screen.findByText('Unlock your mail to read this')
      await pasteKey(ARMOR_A, PASS)
      await waitFor(() => expect(keys.decrypts).toBe(2))
      await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Lock mail' }))
      await waitFor(() => expect(document.body.textContent).toContain('Mail locked.'))
      release()
      await settle()
      expect(document.body.textContent).not.toContain('secret body 9901')
    })
  })

  it('reads the older 15 minute choice as the close lock', async () => {
    window.localStorage.setItem('sesame-mail.preferences', JSON.stringify({ lockWhenIdle: true }))
    await start()
    await openEncryption()
    expect(screen.getByRole('switch', { name: 'Lock when I close Mail' }).getAttribute('aria-checked')).toBe('true')
  })

  it.each([
    ['locked', 'Unlock your mail to read this'],
    ['signed-out', "You're signed out."],
  ])('follows another tab that said %s', async (news, shows) => {
    await start()
    await unlocked()
    const other = new BroadcastChannel('sesame-mail')
    try {
      other.postMessage('nonsense')
      await settle()
      expect(document.body.textContent).toContain('secret body 9901')
      other.postMessage(news)
      expect(await screen.findByText(shows)).toBeTruthy()
      expect(document.body.textContent).not.toContain('secret body 9901')
      await waitFor(async () => expect(await keptKey()).toBeUndefined())
      expect(keys.left).toEqual([])
    } finally {
      other.close()
    }
  })

  it('tells other tabs when mail is locked by hand', async () => {
    await start()
    await unlocked()
    const heard: unknown[] = []
    const other = new BroadcastChannel('sesame-mail')
    other.onmessage = (event: MessageEvent<unknown>) => heard.push(event.data)
    try {
      await openEncryption()
      await fireEvent.click(screen.getByRole('button', { name: 'Lock mail' }))
      await waitFor(() => expect(heard).toEqual(['locked']))
    } finally {
      other.close()
    }
  })

  it('tells other tabs when the person signs out', async () => {
    await start()
    await unlocked()
    const heard: unknown[] = []
    const other = new BroadcastChannel('sesame-mail')
    other.onmessage = (event: MessageEvent<unknown>) => heard.push(event.data)
    try {
      await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
      await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
      await waitFor(() => expect(heard).toEqual(['signed-out']))
    } finally {
      other.close()
    }
  })

  it('keeps the kept key when it could not be checked, and opens it on the next visit', async () => {
    await start()
    await unlocked()
    await waitFor(async () => expect(await keptKey()).toBeTruthy())
    let calls = 0
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () => (++calls === 2 ? json({ error: { code: 'unavailable' } }, 503) : json(profile())))
    await reload()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    expect(await keptKey()).toBeTruthy()
    await reload()
    await openNote()
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
  })

  it('says a changed message was not opened, instead of blaming the key', async () => {
    keys.decryptGate = Promise.reject(new Error('Error decrypting message: Modification detected.'))
    keys.decryptGate.catch(() => undefined)
    await start()
    await openNote()
    await screen.findByText('Unlock your mail to read this')
    await pasteKey(ARMOR_A, PASS)
    expect(await screen.findByText("This message was changed or damaged, so it wasn't opened.")).toBeTruthy()
  })

  it('explains in the message, not in a notice, when it was locked with another key', async () => {
    await start()
    await unlocked()
    keys.decryptGate = Promise.reject(new Error('Error decrypting message: Session key decryption failed.'))
    keys.decryptGate.catch(() => undefined)
    await reload()
    await openNote()
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe("This message was locked with a different key, so it can't open."))
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy()
    keys.decryptGate = Promise.resolve()
    await fireEvent.click(screen.getByRole('button', { name: 'Try again' }))
    await waitFor(() => expect(document.body.textContent).toContain('secret body 9901'))
  })

  it('says a message this person sent is stored encrypted but was not sent end-to-end encrypted', async () => {
    keys.plaintext = `X-Sesame-Draft: 1\r\nX-Sesame-Sent-Copy: 1\r\nFrom: <${ADDRESS}>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nsecret body 9901`
    server.messages = [{ ...SEALED, from: [{ name: 'Mira', email: ADDRESS }] }]
    await start()
    await unlocked()
    await fireEvent.click(screen.getByRole('button', { name: 'Encryption details' }))
    expect(await screen.findByText("Your copy is stored encrypted with your key. The message wasn't sent end-to-end encrypted.")).toBeTruthy()
  })

  it('says an unsigned message is stored encrypted, not that the sender encrypted it', async () => {
    await start()
    await unlocked()
    await fireEvent.click(screen.getByRole('button', { name: 'Encryption details' }))
    expect(await screen.findByText('The message text is stored encrypted with your key.')).toBeTruthy()
    expect(document.body.textContent).not.toContain('encrypted and signed')
  })
})

describe('a key backup in the account', () => {
  const PASS = 'fictional lantern copper tide'
  const BACKUP = `${ACCOUNT_API}/v1/mail/key-backup`
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
  const uploads = () => server.calls.filter((call) => call.method === 'PUT' && call.url === BACKUP)
  const seal = (over: Record<string, unknown> = {}, passphrase = PASS) =>
    btoa(JSON.stringify({ text: JSON.stringify({ v: 1, account: ADDRESS, fingerprint: FP_A, key: ARMOR_A, ...over }), passphrase }))

  async function newDevice(): Promise<void> {
    await settle()
    cleanup()
    endLiveSession()
    window.localStorage.clear()
    startLiveSession(server)
    await signIn()
    await openEncryption()
  }

  beforeEach(() => {
    published = FP_A
  })

  it('is saved when a key is made and opens mail elsewhere with the passphrase alone', async () => {
    published = null
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      return json(profile())
    })
    await signIn()
    await openEncryption()
    await newPassphrase('fictional tide', 'Create key')
    expect(screen.getByRole('alert').textContent).toContain('at least 16 characters')
    await newPassphrase('aaaabbbbaaaabbbbaaaa', 'Create key')
    expect(screen.getByRole('alert').textContent).toContain('too easy to guess')
    await newPassphrase(`${ADDRESS} 1234567890`, 'Create key')
    expect(screen.getByRole('alert').textContent).toContain('too easy to guess')
    expect(published).toBeNull()
    await newPassphrase(PASS, 'Create key')
    await waitFor(() => expect(server.keyBackup.fingerprint).toBe(FP_B))
    expect(JSON.stringify(uploads()[0].body)).not.toContain('PRIVATE KEY')
    await screen.findByText('On. Your passphrase opens your mail on a new device.')
    await newDevice()
    await screen.findByText('Locked')
    await screen.findByLabelText('Unlock passphrase')
    expect(screen.queryByText('Drop your key file here')).toBeNull()
    await enterPassphrase('fictional wrong copper tide')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Wrong passphrase.'))
    await enterPassphrase(PASS)
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
  })

  it('turns on for an existing key with a new strong passphrase and off again', async () => {
    await signIn()
    await openEncryption()
    await screen.findByText('Off. Unlock your mail to turn this on.')
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    expect(uploads()).toHaveLength(0)
    await fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    await newPassphrase('short words', 'Save')
    await newPassphrase(PASS, 'Save', `${PASS}s`)
    expect(uploads()).toHaveLength(0)
    await newPassphrase(PASS, 'Save')
    await waitFor(() => expect(server.keyBackup.version).toBe(1))
    await fireEvent.click(await screen.findByRole('button', { name: 'Lock mail' }))
    await screen.findByText('Locked')
    await enterPassphrase(PASS)
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    await fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    expect(server.keyBackup.sealed).toBeTruthy()
    expect(screen.getByText("You'll need your key file on a new device and after you sign out.")).toBeTruthy()
    await fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
    await waitFor(() => expect(server.keyBackup).toEqual({ version: 2, fingerprint: null, sealed: null }))
    await screen.findByRole('button', { name: 'Turn on' })
    await fireEvent.click(screen.getByRole('button', { name: 'Lock mail' }))
    await enterPassphrase(PASS)
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
  })

  it.each([
    ['another account', seal({ account: 'other@mail.example.test' }), FP_A],
    ['another key inside', seal({ fingerprint: FP_B }), FP_A],
    ['damaged content', 'not a sealed key', FP_A],
  ])('does not open a backup with %s, and the key file still works', async (_name, sealed, fingerprint) => {
    server.keyBackup = { version: 3, fingerprint, sealed }
    await signIn()
    await openEncryption()
    await screen.findByLabelText('Unlock passphrase')
    await enterPassphrase(PASS)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Wrong passphrase.'))
    await fireEvent.click(screen.getByRole('button', { name: 'Use a key file instead' }))
    await waitFor(() => expect(screen.getByText('Drop your key file here')).toBeTruthy())
    await unlockA()
    await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
  })

  it('asks for the key file when the backup is for a key that is no longer published', async () => {
    server.keyBackup = { version: 3, fingerprint: FP_B, sealed: seal() }
    await signIn()
    await openEncryption()
    expect(await screen.findByText('Drop your key file here')).toBeTruthy()
  })

  it('says so when a new key was not saved for other devices', async () => {
    published = null
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      return json(profile())
    })
    server.route(`PUT ${BACKUP}`, () => json({ error: { code: 'unavailable' } }, 503))
    await signIn()
    await openEncryption()
    await newPassphrase(PASS, 'Create key')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("it isn't saved for other devices yet"))
    expect(screen.getByText('Unlocked')).toBeTruthy()
    expect(screen.getByRole('button', { name: 'Turn on' })).toBeTruthy()
  })

  it('says both when a new key neither opened nor reached the account', async () => {
    published = null
    keys.generated.push(keyPair(FP_B))
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      mailboxFails = true
      return json(profile())
    })
    server.route(`PUT ${BACKUP}`, () => json({ error: { code: 'unavailable' } }, 503))
    await signIn()
    await openEncryption()
    await newPassphrase(PASS, 'Create key')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("couldn't be unlocked here"))
    expect(screen.getByRole('alert').textContent).toContain("isn't saved for other devices yet")
  })

  it('says so when a first key was not saved for other devices', async () => {
    let opened = false
    published = null
    keys.generated.push(keyPair(FP_B))
    server.route(`GET ${ACCOUNT_API}/v1/mail/mailbox`, () => (opened ? json(profile()) : json({ error: { code: 'mail_not_found', message: 'Not found.' } }, 404)))
    server.route(`POST ${ACCOUNT_API}/v1/mail/mailbox`, () => {
      opened = true
      return json(profile(), 201)
    })
    server.route(`PUT ${ACCOUNT_API}/v1/mail/pgp-key`, () => {
      published = FP_B
      return json(profile())
    })
    server.route(`PUT ${BACKUP}`, () => json({ error: { code: 'unavailable' } }, 503))
    render(App)
    await screen.findByRole('heading', { name: 'Open your mailbox' })
    await newPassphrase(PASS, 'Open mailbox')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("it isn't saved for other devices yet"))
    expect(uploads()).toHaveLength(1)
  })

  describe('after the key was replaced on another device', () => {
    const REPLACED = 'Your key was replaced on another device. Enter the passphrase you chose there.'
    const ARMOR_B = keyPair(FP_B).privateKeyArmored

    async function replacedElsewhere(passphrase: string): Promise<void> {
      await signIn()
      await openEncryption()
      await pasteKey(ARMOR_A, PASS)
      await waitFor(() => expect(Object.keys(window.localStorage).some((name) => name.startsWith('sesame-mail:device-key:'))).toBe(true))
      await settle()
      cleanup()
      endLiveSession()
      published = FP_B
      keys.byArmor.set(ARMOR_B, FP_B)
      server.keyBackup = { version: 2, fingerprint: FP_B, sealed: seal({ fingerprint: FP_B, key: ARMOR_B }, passphrase) }
      startLiveSession(server)
      await signIn()
      await openEncryption()
      await screen.findByText('On. Your passphrase opens your mail on a new device.')
    }

    it('opens the new key when it has the same passphrase, and keeps it here', async () => {
      await replacedElsewhere(PASS)
      await enterPassphrase(PASS)
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
      await settle()
      cleanup()
      endLiveSession()
      server.keyBackup = { version: 3, fingerprint: null, sealed: null }
      startLiveSession(server)
      await signIn()
      await openEncryption()
      await screen.findByText('Off. Unlock your mail to turn this on.')
      await screen.findByRole('button', { name: 'Use a key file instead' })
      await enterPassphrase(PASS)
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    })

    it('says the account was not checked when the new passphrase cannot be tried', async () => {
      await replacedElsewhere('another copper lantern tide')
      cleanup()
      endLiveSession()
      server.route(`GET ${BACKUP}`, () => json({ error: { code: 'unavailable' } }, 503))
      startLiveSession(server)
      await signIn()
      await openEncryption()
      await screen.findByText("Couldn't check this right now.")
      await screen.findByRole('button', { name: 'Use a key file instead' })
      await enterPassphrase('another copper lantern tide')
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("we couldn't check your account"))
    })

    it('asks for the new passphrase when the old one is typed', async () => {
      await replacedElsewhere('another copper lantern tide')
      await enterPassphrase(PASS)
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain(REPLACED))
      await enterPassphrase('another copper lantern tide')
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    })
  })

  describe('when the account holds the backup back until the person confirms', () => {
    const held = () => json({ ...server.keyBackup, sealed: null, needsConfirmation: true })
    const confirmed = () => json({ ...server.keyBackup, needsConfirmation: false })

    it('asks to confirm on a new device, then opens with the passphrase', async () => {
      server.keyBackup = { version: 1, fingerprint: FP_A, sealed: seal() }
      server.route(`GET ${BACKUP}`, held)
      await signIn()
      await openEncryption()
      const confirm = await screen.findByRole('button', { name: "Confirm it's you" })
      expect(screen.queryByLabelText('Unlock passphrase')).toBeNull()
      expect(screen.getByText('On. Your passphrase opens your mail on a new device.')).toBeTruthy()
      await fireEvent.click(confirm)
      await waitFor(() => expect(keys.left).toHaveLength(1))
      expect(new URL(keys.left[0]).searchParams.get('prompt')).toBe('login')

      cleanup()
      server.route(`GET ${BACKUP}`, confirmed)
      startLiveSession(server)
      render(App)
      await screen.findByLabelText('Unlock passphrase')
      expect(screen.getByText('Open on other devices')).toBeTruthy()
      await enterPassphrase(PASS)
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
    })

    it('goes back to the message and folder the person was reading', async () => {
      server.keyBackup = { version: 1, fingerprint: FP_A, sealed: seal() }
      server.route(`GET ${BACKUP}`, held)
      server.mailboxes = [
        { id: 'mb-in', name: 'Inbox', role: 'inbox' },
        { id: 'mb-trips', name: 'Trips', role: null },
      ]
      server.messages = [['m-inbox', 'mb-in'], ['m-first', 'mb-trips'], ['m-second', 'mb-trips']].map(([id, folder], index) => ({
        id, mailboxIds: { [folder]: true }, subject: `Sealed ${id}`, from: [{ name: 'Lena', email: 'lena@example.test' }], receivedAt: `2026-12-0${9 - index}T10:00:00Z`, keywords: { $seen: true },
        textBody: [{ partId: '1' }], bodyValues: { '1': { value: '-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake9902\n-----END PGP MESSAGE-----' } },
      }))
      const reading = () => document.querySelector('.message-row[aria-current="true"]')?.getAttribute('data-message-id')
      await signIn()
      await fireEvent.click(screen.getAllByRole('button', { name: /^Trips/ })[0])
      await waitFor(() => expect(document.querySelector('[data-message-id="m-second"]')).toBeTruthy())
      await fireEvent.click(document.querySelector('[data-message-id="m-second"]')!)
      await fireEvent.click(await screen.findByRole('button', { name: "Confirm it's you" }))
      await waitFor(() => expect(keys.left).toHaveLength(1))

      cleanup()
      server.route(`GET ${BACKUP}`, confirmed)
      startLiveSession(server)
      render(App)
      await waitFor(() => expect(reading()).toBe('m-second'))
      expect(document.querySelector('[data-message-id="m-inbox"]')).toBeNull()
      expect(await screen.findByLabelText('Unlock passphrase')).toBeTruthy()
    })

    it('keeps the key file way open', async () => {
      server.keyBackup = { version: 1, fingerprint: FP_A, sealed: seal() }
      server.route(`GET ${BACKUP}`, held)
      await signIn()
      await openEncryption()
      await fireEvent.click(await screen.findByRole('button', { name: 'Use a key file instead' }))
      await unlockA()
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
      expect(keys.left).toEqual([])
    })

    it('still saves, changes and turns off the backup', async () => {
      server.keyBackup = { version: 4, fingerprint: FP_B, sealed: seal() }
      server.route(`GET ${BACKUP}`, held)
      await signIn()
      await openEncryption()
      await unlockA()
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
      await fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
      await newPassphrase(PASS, 'Save')
      await waitFor(() => expect(server.keyBackup).toMatchObject({ version: 5, fingerprint: FP_A }))
      cleanup()
      startLiveSession(server)
      await signIn()
      await openEncryption()
      await fireEvent.click(await screen.findByRole('button', { name: 'Turn off' }))
      await fireEvent.click(screen.getByRole('button', { name: 'Turn off' }))
      await waitFor(() => expect(server.keyBackup).toEqual({ version: 6, fingerprint: null, sealed: null }))
    })

    it('opens with the copy in this browser without asking, and offers to confirm when that fails', async () => {
      await signIn()
      await openEncryption()
      await pasteKey(ARMOR_A, PASS)
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
      await settle()
      server.keyBackup = { version: 2, fingerprint: FP_A, sealed: seal() }
      server.route(`GET ${BACKUP}`, held)
      cleanup()
      startLiveSession(server)
      await signIn()
      await openEncryption()
      await screen.findByText('On. Your passphrase opens your mail on a new device.')
      await screen.findByLabelText('Unlock passphrase')
      expect(screen.queryByRole('button', { name: "Confirm it's you" })).toBeNull()
      await enterPassphrase('another copper lantern tide')
      await waitFor(() => expect(screen.getByRole('alert').textContent).toContain('Wrong passphrase.'))
      expect(screen.getByRole('button', { name: "Confirm it's you" })).toBeTruthy()
      await enterPassphrase(PASS)
      await waitFor(() => expect(screen.getByText('Unlocked')).toBeTruthy())
      expect(keys.left).toEqual([])
    })
  })

  it('keeps the key file way open when the backup cannot be checked', async () => {
    server.route(`GET ${BACKUP}`, () => json({ error: { code: 'unavailable' } }, 503))
    await signIn()
    await openEncryption()
    expect(await screen.findByText("Couldn't check this right now.")).toBeTruthy()
    expect(screen.getByText('Drop your key file here')).toBeTruthy()
    server.overrides.delete(`GET ${BACKUP}`)
    server.keyBackup = { version: 1, fingerprint: FP_A, sealed: seal() }
    await fireEvent.click(screen.getAllByRole('button', { name: 'Try again' })[0])
    await waitFor(() => expect(screen.queryByText('Drop your key file here')).toBeNull())
  })

  it('uploads nothing after sign out while the key was being locked', async () => {
    let release!: () => void
    keys.sealGate = new Promise<void>((resolve) => { release = resolve })
    await signIn()
    await openEncryption()
    await unlockA()
    await fireEvent.click(await screen.findByRole('button', { name: 'Turn on' }))
    await newPassphrase(PASS, 'Save')
    await settle()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    release()
    await settle()
    expect(uploads()).toHaveLength(0)
    expect(Object.keys(window.localStorage).filter((name) => name.startsWith('sesame-mail:device-key:'))).toEqual([])
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
  })

  it('opens nothing after sign out while the backup was still loading', async () => {
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    server.keyBackup = { version: 1, fingerprint: FP_A, sealed: seal() }
    server.route(`GET ${BACKUP}`, async () => {
      await held
      return json(server.keyBackup)
    })
    await signIn()
    await openEncryption()
    expect(await screen.findByText('Unlocking your mail...')).toBeTruthy()
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
    release()
    await settle()
    expect(screen.getByRole('button', { name: 'Sign in' })).toBeTruthy()
    expect(screen.queryByLabelText('Unlock passphrase')).toBeNull()
  })
})

describe('Encryption settings', () => {
  const PASS = 'fictional lantern copper tide'
  const BACKUP = `${ACCOUNT_API}/v1/mail/key-backup`
  const PINS = `${ACCOUNT_API}/v1/mail/key-pins`
  const PUBLISH = `PUT ${ACCOUNT_API}/v1/mail/pgp-key`
  const MARK = `sesame-mail:pin-seq:${ADDRESS}`
  const ON = 'On. Your passphrase opens your mail on a new device.'
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30))
  const sent = (method: string, url: string) => server.calls.filter((call) => call.method === method && call.url === url)
  const deviceKeys = () => Object.keys(window.localStorage).filter((name) => name.startsWith('sesame-mail:device-key:'))
  const press = async (name: string) => fireEvent.click(await screen.findByRole('button', { name }))

  function hold(): { wait: Promise<void>; release: () => void } {
    let release!: () => void
    const wait = new Promise<void>((resolve) => { release = resolve })
    return { wait, release }
  }

  async function signOut(): Promise<void> {
    await fireEvent.click(screen.getAllByRole('button', { name: /Account menu/ })[0])
    await fireEvent.click(screen.getByRole('menuitem', { name: 'Sign out' }))
  }

  async function openUnlocked(): Promise<void> {
    await signIn()
    await openEncryption()
    await unlockA()
    await screen.findByText('Unlocked')
  }

  beforeEach(() => {
    published = FP_A
  })

  it('asks before it goes back to the server copy of saved keys', async () => {
    window.localStorage.setItem(MARK, '5')
    await openUnlocked()
    await screen.findByText(/older than the last copy this browser saw/)
    await press('Use the server copy')
    expect(screen.getByText(/Keys saved after the server copy will be lost/)).toBeTruthy()
    await press('Cancel')
    expect(screen.getByText(/older than the last copy this browser saw/)).toBeTruthy()
    expect(window.localStorage.getItem(MARK)).toBe('5')
    await press('Use the server copy')
    await press('Use it')
    await waitFor(() => expect(screen.queryByText('Saved keys')).toBeNull())
    expect(window.localStorage.getItem(MARK)).toBe('0')
  })

  it('asks before it starts a new list of saved keys', async () => {
    server.route(`GET ${PINS}`, () => json({ version: 3, sealed: 'fictional unreadable list' }))
    server.route(`PUT ${PINS}`, () => json({ version: 4, sealed: 'fictional new list' }))
    await openUnlocked()
    await screen.findByText(/Saved keys can't be read with this key/)
    await press('Start a new list')
    expect(screen.getByText(/Your saved keys will be lost/)).toBeTruthy()
    await press('Cancel')
    expect(screen.getByText(/Saved keys can't be read with this key/)).toBeTruthy()
    await settle()
    expect(sent('PUT', PINS)).toHaveLength(0)
    await press('Start a new list')
    await press('Start over')
    await waitFor(() => expect(sent('PUT', PINS)).toHaveLength(1))
    await waitFor(() => expect(screen.queryByText('Saved keys')).toBeNull())
  })

  it('loads the saved keys again after they failed to load', async () => {
    server.route(`GET ${PINS}`, () => json({ error: { code: 'unavailable' } }, 503))
    await openUnlocked()
    await screen.findByText(/Saved keys could not be loaded/)
    await press('Try again')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("still couldn't be loaded"))
    server.route(`GET ${PINS}`, () => json({ version: 0, sealed: null }))
    await press('Try again')
    await waitFor(() => expect(screen.queryByText('Saved keys')).toBeNull())
  })

  it('refuses a key file for another key and keeps no copy of it', async () => {
    const other = keyPair(FP_B).privateKeyArmored
    keys.byArmor.set(other, FP_B)
    await signIn()
    await openEncryption()
    await pasteKey(other, PASS)
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("isn't the one published for your address"))
    expect(screen.queryByText('Unlocked')).toBeNull()
    expect(deviceKeys()).toEqual([])
  })

  it('downloads a new key before it is published', async () => {
    const order: string[] = []
    const saved = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) { order.push(this.download) })
    try {
      published = null
      keys.generated.push(keyPair(FP_B))
      server.route(PUBLISH, () => {
        order.push('published')
        published = FP_B
        return json(profile())
      })
      await signIn()
      await openEncryption()
      await createKey()
      await screen.findByText('Unlocked')
      expect(order).toEqual(['sesame-mail-private-key.asc', 'published'])
    } finally {
      saved.mockRestore()
    }
  })

  it('keeps nothing of a new key when sign out happens while it was being published', async () => {
    const { wait, release } = hold()
    published = null
    keys.generated.push(keyPair(FP_B))
    server.route(PUBLISH, async () => {
      await wait
      return json(profile())
    })
    await signIn()
    await openEncryption()
    await createKey()
    await waitFor(() => expect(sent('PUT', `${ACCOUNT_API}/v1/mail/pgp-key`)).toHaveLength(1))
    await signOut()
    release()
    await settle()
    expect(deviceKeys()).toEqual([])
    expect(sent('PUT', BACKUP)).toHaveLength(0)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('does not say a backup is on when saving it failed', async () => {
    server.route(`PUT ${BACKUP}`, () => json({ error: { code: 'unavailable' } }, 503))
    await openUnlocked()
    await press('Turn on')
    await newPassphrase(PASS, 'Save')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("That didn't save. Try again."))
    expect(screen.queryByText(ON)).toBeNull()
    expect(screen.getByLabelText('New key passphrase')).toBeTruthy()
    server.overrides.delete(`PUT ${BACKUP}`)
    await press('Save')
    await screen.findByText(ON)
  })

  it('checks the backup again when removing it failed, so the next try works', async () => {
    server.keyBackup = { version: 1, fingerprint: FP_A, sealed: 'fictional sealed key' }
    server.route(`DELETE ${BACKUP}`, () => {
      server.keyBackup = { ...server.keyBackup, version: 2 }
      return json({ error: { code: 'mail_key_backup_changed' } }, 409)
    })
    await signIn()
    await openEncryption()
    await press('Turn off')
    await press('Turn off')
    await waitFor(() => expect(screen.getByRole('alert').textContent).toContain("That didn't work. Try again."))
    server.overrides.delete(`DELETE ${BACKUP}`)
    await waitFor(() => expect((screen.getByRole('button', { name: 'Turn off' }) as HTMLButtonElement).disabled).toBe(false))
    await press('Turn off')
    await screen.findByText('Off. Unlock your mail to turn this on.')
    expect(server.keyBackup.sealed).toBeNull()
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
      await fireEvent.click(screen.getByRole('button', { name: 'Lock mail' }))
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
