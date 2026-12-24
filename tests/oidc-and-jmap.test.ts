import { describe, expect, it } from 'vitest'
import { MailAccountApi } from '../src/lib/accountApi'
import { buildEmailCreate, JmapClient, validateOutgoing, type OutgoingMessage } from '../src/lib/jmap'
import {
  assertSafeEndpoint,
  buildAuthorizationRequest,
  completeAuthorizationCallback,
  discoverOidcEndpoints,
  MAIL_OIDC_SCOPE,
  sha256Base64Url,
} from '../src/lib/oidc'
import { readRuntimeConfig } from '../src/lib/runtimeConfig'

class MemoryStorage implements Storage {
  private map = new Map<string, string>()
  get length(): number {
    return this.map.size
  }
  clear(): void {
    this.map.clear()
  }
  getItem(key: string): string | null {
    return this.map.get(key) ?? null
  }
  key(index: number): string | null {
    return [...this.map.keys()][index] ?? null
  }
  removeItem(key: string): void {
    this.map.delete(key)
  }
  setItem(key: string, value: string): void {
    this.map.set(key, value)
  }
}

describe('Sesame account sign-in scope', () => {
  it('asks only for scopes the Sesame account server issues and no product entitlements', () => {
    const issued = ['openid', 'email', 'profile', 'offline_access', 'sesame:products']
    const requested = MAIL_OIDC_SCOPE.split(' ')
    expect(requested.every((scope) => issued.includes(scope))).toBe(true)
    expect(requested).toEqual(['openid', 'email', 'profile', 'offline_access'])
  })
})

describe('Build settings', () => {
  it('uses the default client id and mail domain when a container build leaves them empty', () => {
    const config = readRuntimeConfig({
      VITE_SESAME_OIDC_ISSUER: ' https://account.example.test ',
      VITE_SESAME_OIDC_CLIENT_ID: '',
      VITE_SESAME_MAIL_DOMAIN: '   ',
    })
    expect(config.oidcIssuer).toBe('https://account.example.test')
    expect(config.oidcClientId).toBe('sesame-mail')
    expect(config.mailDomain).toBe('mail.sesame.test')
    expect(config.jmapUrl).toBe('')
  })

  it('keeps configured values', () => {
    const config = readRuntimeConfig({ VITE_SESAME_OIDC_CLIENT_ID: 'mail-web', VITE_SESAME_MAIL_DOMAIN: 'mail.example.test' })
    expect(config.oidcClientId).toBe('mail-web')
    expect(config.mailDomain).toBe('mail.example.test')
  })
})

describe('OIDC PKCE security', () => {
  const config = {
    issuer: 'https://account.example.test/auth',
    clientId: 'sesame-mail',
    redirectUri: 'https://mail.example.test/callback',
    scope: 'openid profile email',
  }

  it('rejects insecure non-loopback HTTP endpoints and embedded credentials', () => {
    expect(() => assertSafeEndpoint('http://account.example.test')).toThrow()
    expect(() => assertSafeEndpoint('https://user:pass@account.example.test')).toThrow()
    expect(assertSafeEndpoint('http://127.0.0.1:4177').origin).toBe('http://127.0.0.1:4177')
  })

  it('discovers OIDC endpoints while enforcing issuer equality and same-origin safety', async () => {
    const okFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          issuer: 'https://account.example.test/auth',
          authorization_endpoint: 'https://account.example.test/auth/oauth/authorize',
          token_endpoint: 'https://account.example.test/auth/oauth/token',
          userinfo_endpoint: 'https://account.example.test/auth/oauth/userinfo',
        }),
        { status: 200 },
      )
    const ep = await discoverOidcEndpoints(config.issuer, okFetch)
    expect(ep.authorizationEndpoint).toBe('https://account.example.test/auth/oauth/authorize')

    const evilFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          issuer: 'https://account.example.test/auth',
          authorization_endpoint: 'https://evil.invalid/oauth/authorize',
          token_endpoint: 'https://account.example.test/auth/oauth/token',
        }),
        { status: 200 },
      )
    await expect(discoverOidcEndpoints(config.issuer, evilFetch)).rejects.toThrow('must match issuer origin')
  })

  it('uses /oauth/authorize preserving path prefix, sets nonce + PKCE S256, rejects iss/state mismatch', async () => {
    const storage = new MemoryStorage()
    const req = await buildAuthorizationRequest(config, storage)
    const parsed = new URL(req.url)
    expect(parsed.pathname).toBe('/auth/oauth/authorize')
    expect(parsed.searchParams.get('code_challenge_method')).toBe('S256')
    expect(parsed.searchParams.get('code_challenge')).toBe(await sha256Base64Url(req.codeVerifier))
    expect(parsed.searchParams.get('nonce')).toBe(req.nonce)

    await expect(
      completeAuthorizationCallback(
        config,
        new URLSearchParams({ code: 'abc', state: req.state, iss: 'https://other.invalid' }),
        fetch,
        storage,
      ),
    ).rejects.toThrow('issuer verification failed')
    expect(storage.length).toBe(0)
  })

  it('enforces redirect:error, Bearer token_type, and fetches subject from userinfo', async () => {
    const storage = new MemoryStorage()
    const req = await buildAuthorizationRequest(config, storage)
    const redirects: Array<RequestRedirect | undefined> = []
    let capturedBody = ''

    const mockFetch: typeof fetch = async (input, init) => {
      redirects.push(init?.redirect)
      const url = String(input)
      if (url.endsWith('/oauth/token')) {
        capturedBody = String(init?.body ?? '')
        return new Response(
          JSON.stringify({ access_token: 'tok-123', token_type: 'Bearer', expires_in: 600 }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      if (url.endsWith('/oauth/userinfo')) {
        return new Response(
          JSON.stringify({ sub: 'sub-pairwise-1', email: 'mira@mail.example.test', preferred_username: 'mira' }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        )
      }
      return new Response(null, { status: 404 })
    }

    const session = await completeAuthorizationCallback(
      config,
      new URLSearchParams({ code: 'auth-code', state: req.state, iss: config.issuer }),
      mockFetch,
      storage,
    )
    expect(session.accessToken).toBe('tok-123')
    expect(session.subject).toBe('sub-pairwise-1')
    expect(session.email).toBe('mira@mail.example.test')
    expect(session.username).toBe('mira')
    expect(capturedBody).toContain(`code_verifier=${encodeURIComponent(req.codeVerifier)}`)
    expect(redirects).toEqual(['error', 'error'])
    expect(storage.length).toBe(0)

    const badTypeReq = await buildAuthorizationRequest(config, storage)
    const badTypeFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ access_token: 'tok-123', token_type: 'MAC', expires_in: 600 }), {
        status: 200,
      })
    await expect(
      completeAuthorizationCallback(
        config,
        new URLSearchParams({ code: 'c', state: badTypeReq.state }),
        badTypeFetch,
        storage,
      ),
    ).rejects.toThrow('Bearer token')
  })

  it('keeps a username only when it looks like a Sesame name', async () => {
    for (const [preferred, expected] of [
      ['ada.lovelace', 'ada.lovelace'],
      ['Ada', undefined],
      ['ada@example.test', undefined],
      ['a', undefined],
      ['ab', 'ab'],
      ['a'.repeat(64), 'a'.repeat(64)],
      ['a'.repeat(65), undefined],
      ['ada.', undefined],
      [42, undefined],
    ] as Array<[unknown, string | undefined]>) {
      const storage = new MemoryStorage()
      const req = await buildAuthorizationRequest(config, storage)
      const mockFetch: typeof fetch = async (input) => {
        const url = String(input)
        if (url.endsWith('/oauth/token')) {
          return new Response(JSON.stringify({ access_token: 'tok-1', token_type: 'Bearer', expires_in: 600 }), { status: 200 })
        }
        return new Response(JSON.stringify({ sub: 'sub-1', preferred_username: preferred }), { status: 200 })
      }
      const session = await completeAuthorizationCallback(
        config,
        new URLSearchParams({ code: 'auth-code', state: req.state, iss: config.issuer }),
        mockFetch,
        storage,
      )
      expect(session.username).toBe(expected)
    }
  })
})

describe('JMAP and Account API clients', () => {
  it('rejects cross-origin JMAP apiUrl hijacking during discovery', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          apiUrl: 'https://evil.invalid/jmap',
          primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc-1' },
        }),
        { status: 200 },
      )

    const client = new JmapClient('https://mail.example.test', 'bearer-tok', mockFetch)
    await expect(client.discover()).rejects.toThrow('origin does not match')
  })

  it('drops sibling unencrypted htmlBody on PGP messages and never spoofs encrypted=true before decryption', async () => {
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/jmap/session')) {
        return new Response(null, { status: 404 })
      }
      if (url.endsWith('/.well-known/jmap')) {
        return new Response(
          JSON.stringify({
            apiUrl: '/jmap/',
            username: 'mira@mail.example.test',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc-1' },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          methodResponses: [
            ['Mailbox/get', { list: [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }] }, 'm0'],
            ['Email/query', { ids: ['e-spoof'] }, 'q0'],
            [
              'Email/get',
              {
                list: [
                  {
                    id: 'e-spoof',
                    mailboxIds: { 'mb-in': true },
                    keywords: {},
                    from: [{ name: 'Attacker', email: 'attacker@evil.invalid' }],
                    to: [{ email: 'mira@mail.example.test' }],
                    receivedAt: '2026-12-06T12:00:00Z',
                    subject: 'Spoof attempt',
                    textBody: [{ partId: 'p1' }],
                    htmlBody: [{ partId: 'p2' }],
                    bodyValues: {
                      p1: { value: '-----BEGIN PGP MESSAGE-----\nfake\n-----END PGP MESSAGE-----' },
                      p2: { value: '<p>Unencrypted phishing body</p>' },
                    },
                  },
                ],
              },
              'e0',
            ],
          ],
        }),
        { status: 200 },
      )
    }

    const client = new JmapClient('https://mail.example.test', 'bearer-tok', mockFetch)
    const { messages } = await client.fetchMessages()
    expect(messages[0].htmlBody).toBeUndefined()
    expect(messages[0].security.encrypted).toBe(false)
    expect(messages[0].security.decrypted).toBe(false)
    expect(messages[0].pgpArmor).toContain('BEGIN PGP MESSAGE')
  })

  it('throws on JMAP notCreated/error responses and rejects malformed recipients', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input)
      if (url.endsWith('/jmap/session')) {
        return new Response(
          JSON.stringify({
            apiUrl: '/jmap/',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc-1' },
          }),
          { status: 200 },
        )
      }
      const reqBody = typeof init?.body === 'string' ? init.body : ''
      if (reqBody.includes('Identity/get')) {
        return new Response(
          JSON.stringify({
            methodResponses: [
              ['Identity/get', { list: [{ id: 'id-1', email: 'mira@mail.example.test' }] }, 'i0'],
            ],
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          methodResponses: [
            ['Email/set', { notCreated: { d0: { type: 'forbidden' } } }, 's0'],
            ['EmailSubmission/set', { notCreated: { sub0: { type: 'forbidden' } } }, 'u0'],
          ],
        }),
        { status: 200 },
      )
    }

    const client = new JmapClient('https://mail.example.test', 'bearer-tok', mockFetch)
    const target = { draftsMailboxId: 'mb-drafts', sentMailboxId: 'mb-sent' }
    await expect(
      client.sendDraft({ ...target, message: outgoing({ to: ['bad@example.test\r\nBcc: evil@invalid'] }) }),
    ).rejects.toThrow('Email address is invalid')
    await expect(client.sendDraft({ ...target, message: outgoing() })).rejects.toThrow('The message was not sent.')
    await expect(client.sendDraft({ ...target, message: outgoing() })).rejects.not.toThrow('saved in Drafts')
  })

  it('rejects path-segment traversal IDs in MailAccountApi', async () => {
    let called = false
    const mockFetch: typeof fetch = async () => {
      called = true
      return new Response(null, { status: 204 })
    }

    const api = new MailAccountApi('https://account.example.test', 'tok-xyz', mockFetch)
    await expect(api.disableAlias('..')).rejects.toThrow('Resource identifier is invalid')
    await expect(api.disableAlias('.')).rejects.toThrow('Resource identifier is invalid')
    await expect(api.disableAlias('a/b')).rejects.toThrow('Resource identifier is invalid')
    expect(called).toBe(false)

    await api.disableAlias('alias_123')
    expect(called).toBe(true)
  })

  it('ignores dot-segment blobId traversal and oversized PGP attachments', async () => {
    const fetchedUrls: string[] = []
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      fetchedUrls.push(url)
      if (url.endsWith('/jmap/session')) {
        return new Response(
          JSON.stringify({
            apiUrl: '/jmap/',
            downloadUrl: '/jmap/download/{accountId}/{blobId}/{name}?type={type}',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc-1' },
          }),
          { status: 200 },
        )
      }
      return new Response(
        JSON.stringify({
          methodResponses: [
            ['Mailbox/get', { list: [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }] }, 'm0'],
            ['Email/query', { ids: ['e-traversal', 'e-oversized'] }, 'q0'],
            [
              'Email/get',
              {
                list: [
                  {
                    id: 'e-traversal',
                    mailboxIds: { 'mb-in': true },
                    subject: 'Traversal attempt',
                    attachments: [{ blobId: '..', name: 'encrypted.asc', size: 512 }],
                  },
                  {
                    id: 'e-oversized',
                    mailboxIds: { 'mb-in': true },
                    subject: 'Huge asc',
                    attachments: [{ blobId: 'blob-big', name: 'big.asc', size: 10 * 1024 * 1024 }],
                  },
                ],
              },
              'e0',
            ],
          ],
        }),
        { status: 200 },
      )
    }

    const client = new JmapClient('https://mail.example.test', 'bearer-tok', mockFetch)
    const { messages } = await client.fetchMessages()
    expect(messages).toHaveLength(2)
    expect(messages[0].pgpArmor).toBeUndefined()
    expect(messages[1].pgpArmor).toBeUndefined()
    expect(fetchedUrls.some((u) => u.includes('/jmap/download/'))).toBe(false)
  })

  it('treats a message as encrypted only for an encrypted part or an attachment that holds a PGP message', async () => {
    const armored = '-----BEGIN PGP MESSAGE-----\n\nwcBMA0fake4410\n-----END PGP MESSAGE-----'
    const blobs: Record<string, string> = { 'blob-sig': '-----BEGIN PGP SIGNATURE-----\nsig\n-----END PGP SIGNATURE-----', 'blob-key': '-----BEGIN PGP PUBLIC KEY BLOCK-----\nkey\n-----END PGP PUBLIC KEY BLOCK-----', 'blob-notes': 'plain notes 4412', 'blob-armored': armored }
    const downloads: string[] = []
    const plain = (id: string, text: string, attachments: unknown[], extra: Record<string, unknown> = {}) => ({
      id,
      mailboxIds: { 'mb-in': true },
      subject: id,
      textBody: [{ partId: '1' }],
      bodyValues: { '1': { value: text } },
      attachments,
      ...extra,
    })
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input)
      if (url.endsWith('/jmap/session')) {
        return new Response(
          JSON.stringify({
            apiUrl: '/jmap/',
            downloadUrl: '/jmap/download/{accountId}/{blobId}/{name}?type={type}',
            primaryAccounts: { 'urn:ietf:params:jmap:mail': 'acc-1' },
          }),
          { status: 200 },
        )
      }
      if (url.includes('/jmap/download/')) {
        const blobId = url.split('/jmap/download/acc-1/')[1].split('/')[0]
        downloads.push(blobId)
        return new Response(blobs[blobId] ?? '', { status: blobs[blobId] ? 200 : 404 })
      }
      return new Response(
        JSON.stringify({
          methodResponses: [
            ['Mailbox/get', { list: [{ id: 'mb-in', name: 'Inbox', role: 'inbox' }] }, 'm0'],
            ['Email/query', { ids: [] }, 'q0'],
            [
              'Email/get',
              {
                list: [
                  plain('signed', 'signed body 4401', [{ blobId: 'blob-sig', name: 'OpenPGP_signature.asc', type: 'application/pgp-signature', size: 80 }]),
                  plain('with-key', 'key body 4402', [{ blobId: 'blob-key', name: '0xABCD.asc', type: 'application/pgp-keys', size: 80 }]),
                  plain('notes', 'notes body 4403', [{ blobId: 'blob-notes', name: 'notes.asc', type: 'application/octet-stream', size: 80 }]),
                  plain('attached', 'see attachment', [{ blobId: 'blob-armored', name: 'encrypted.asc', type: 'application/octet-stream', size: 80 }]),
                  plain('draft', 'draft body 4405', [{ blobId: 'blob-armored', name: 'encrypted.asc', type: 'application/octet-stream', size: 80 }], { keywords: { $draft: true } }),
                  plain('mime', 'Version: 1', [], {
                    bodyStructure: {
                      type: 'multipart/encrypted',
                      subParts: [
                        { type: 'application/pgp-encrypted', blobId: 'blob-version' },
                        { type: 'application/octet-stream', blobId: 'blob-mime', size: 80 },
                      ],
                    },
                  }),
                ],
              },
              'e0',
            ],
          ],
        }),
        { status: 200 },
      )
    }
    const client = new JmapClient('https://mail.example.test', 'bearer-tok', mockFetch)
    const { messages } = await client.fetchMessages()
    const byId = new Map(messages.map((item) => [item.id, item]))
    for (const [id, body] of [['signed', 'signed body 4401'], ['with-key', 'key body 4402'], ['notes', 'notes body 4403'], ['draft', 'draft body 4405']]) {
      const item = byId.get(id)
      expect(item?.textBody, id).toBe(body)
      expect(item?.pgpArmor, id).toBeUndefined()
      expect(item?.pgpBlobId, id).toBeUndefined()
    }
    expect(byId.get('attached')?.pgpArmor).toBe(armored)
    expect(byId.get('attached')?.textBody).toBe('')
    expect(byId.get('mime')?.pgpBlobId).toBe('blob-mime')
    expect(byId.get('mime')?.textBody).toBe('')
    expect(downloads.sort()).toEqual(['blob-armored', 'blob-notes'])
  })
})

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

it('omits empty sender names on drafts and replies without changing the address', () => {
  const email = 'studio@mail.example.test'
  for (const name of ['', '   ', ' Mira K ']) {
    for (const reply of [false, true]) {
      const message = outgoing({ from: { name, email }, inReplyTo: reply ? ['original@example.test'] : undefined })
      const clean = validateOutgoing(message, { requireRecipient: reply })
      const payload = buildEmailCreate(clean, 'drafts', { $draft: true })
      expect(payload.from).toStrictEqual([name.trim() ? { name: 'Mira K', email } : { email }])
      if (reply) expect(payload.inReplyTo).toEqual(['original@example.test'])
    }
  }
  expect(() => validateOutgoing(outgoing({ from: { email, name: 'Mira\r\nBcc: other@example.test' } }),
    { requireRecipient: true })).toThrow('characters that cannot be sent')
})

it('shares discovery within a session and retries after a failed first activation', async () => {
  let requests = 0
  const fetcher = async () => {
    requests++
    if (requests === 1) return new Response(null, { status: 500 })
    return Response.json({ apiUrl: '/jmap/', primaryAccounts: { 'urn:ietf:params:jmap:mail': `acct-${requests}` } })
  }
  const client = new JmapClient('https://mail.example.test', 'first', fetcher)
  const failed = await Promise.allSettled([client.discover(), client.discover()])
  expect(requests).toBe(1)
  expect(failed.map(result => result.status)).toEqual(['rejected', 'rejected'])
  expect(client.accountId).toBeNull()
  const other = new JmapClient('https://mail.example.test', 'second', fetcher)
  const sessions = await Promise.all([client.discover(), client.discover(), other.discover()])
  expect(sessions.map(session => session.accountId)).toEqual(['acct-2', 'acct-2', 'acct-3'])
  expect(requests).toBe(3)
})
