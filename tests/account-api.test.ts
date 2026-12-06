import { describe, expect, it } from 'vitest'
import { AccountApiError, MailAccountApi } from '../src/lib/accountApi'

describe('MailAccountApi', () => {
  it('activates a mailbox and parses flat profile payloads', async () => {
    const fetchMock: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input.toString()
      expect(url).toBe('http://localhost:8787/v1/mail/mailbox')
      expect(init?.method).toBe('POST')
      expect(init?.body).toBe(JSON.stringify({ localPart: 'mira' }))
      return new Response(
        JSON.stringify({
          id: 'mb-1',
          primaryAddress: 'mira@mail.sesame.test',
          mailShard: 'eu-1',
          planTier: 'free',
          emailVerified: true,
          quotaBytes: 1073741824,
          usedBytes: 0,
          aliases: [],
          customDomains: [],
        }),
        { status: 201, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const api = new MailAccountApi('http://localhost:8787', 'tok-1', fetchMock)
    const profile = await api.activateMailbox('  Mira  ')
    expect(profile.primaryAddress).toBe('mira@mail.sesame.test')
    expect(profile.customDomains).toEqual([])
  })

  it('surfaces typed AccountApiError on 404 mail_not_found', async () => {
    const fetchMock: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          error: { code: 'mail_not_found', message: 'The requested mail resource was not found.' },
        }),
        { status: 404, headers: { 'Content-Type': 'application/json' } },
      )

    const api = new MailAccountApi('http://localhost:8787', 'tok-1', fetchMock)
    await expect(api.getMailbox()).rejects.toMatchObject({
      name: 'AccountApiError',
      status: 404,
      code: 'mail_not_found',
    } satisfies Partial<AccountApiError>)
  })

  it('refuses private key blocks in registerPublicKey', async () => {
    const api = new MailAccountApi('http://localhost:8787', 'tok-1', fetch)
    await expect(
      api.registerPublicKey('-----BEGIN PGP PRIVATE KEY BLOCK-----\nsecret\n-----END PGP PRIVATE KEY BLOCK-----'),
    ).rejects.toThrow('public keys')
  })
})
