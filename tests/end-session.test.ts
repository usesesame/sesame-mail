import { describe, expect, it } from 'vitest'
import { MailAccountApi, parseServerPreferences } from '../src/lib/accountApi'
import { buildEndSessionUrl, cleanIdToken, discoverOidcEndpoints, type OidcEndpoints } from '../src/lib/oidc'

const issuer = 'https://account.example.test'

function discoveryFetch(extra: Record<string, unknown>): typeof fetch {
  return (async () =>
    new Response(
      JSON.stringify({
        issuer,
        authorization_endpoint: `${issuer}/oauth/authorize`,
        token_endpoint: `${issuer}/oauth/token`,
        ...extra,
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    )) as unknown as typeof fetch
}

const endpoints: OidcEndpoints = {
  issuer,
  authorizationEndpoint: `${issuer}/oauth/authorize`,
  tokenEndpoint: `${issuer}/oauth/token`,
  userinfoEndpoint: `${issuer}/oauth/userinfo`,
  endSessionEndpoint: `${issuer}/oauth/end_session`,
}

describe('end session discovery', () => {
  it('keeps an end session address only on the issuer origin', async () => {
    expect((await discoverOidcEndpoints(issuer, discoveryFetch({ end_session_endpoint: `${issuer}/oauth/end_session` }))).endSessionEndpoint).toBe(
      `${issuer}/oauth/end_session`,
    )
    for (const bad of ['https://elsewhere.example.test/logout', 'http://account.example.test/oauth/end_session', 'javascript:alert(1)', 'not a url', 42]) {
      expect((await discoverOidcEndpoints(issuer, discoveryFetch({ end_session_endpoint: bad }))).endSessionEndpoint).toBeUndefined()
    }
  })
})

describe('ID token', () => {
  it('keeps only a compact token of sane size', () => {
    expect(cleanIdToken('aaa.bbb.ccc')).toBe('aaa.bbb.ccc')
    for (const bad of [undefined, null, 7, '', 'aaa.bbb', 'aaa.bbb.ccc.ddd', 'aa a.bbb.ccc', 'aaa.bbb.ccc&x=1', `a.b.${'c'.repeat(9000)}`]) {
      expect(cleanIdToken(bad)).toBeUndefined()
    }
  })

  it('builds the end session address with the hint, client and return address', () => {
    const url = new URL(
      buildEndSessionUrl(endpoints, {
        idToken: 'aaa.bbb.ccc',
        clientId: 'sesame-mail',
        postLogoutRedirectUri: 'https://mail.example.test/',
      }) ?? '',
    )
    expect(url.origin + url.pathname).toBe(`${issuer}/oauth/end_session`)
    expect([...url.searchParams.keys()].sort()).toEqual(['client_id', 'id_token_hint', 'post_logout_redirect_uri'])
    expect(url.searchParams.get('id_token_hint')).toBe('aaa.bbb.ccc')
    expect(url.searchParams.get('post_logout_redirect_uri')).toBe('https://mail.example.test/')
  })

  it('returns nothing without a usable token or endpoint, or with an endpoint off the issuer', () => {
    const input = { idToken: 'aaa.bbb.ccc', clientId: 'sesame-mail', postLogoutRedirectUri: 'https://mail.example.test/' }
    expect(buildEndSessionUrl({ ...endpoints, endSessionEndpoint: undefined }, input)).toBeNull()
    expect(buildEndSessionUrl(endpoints, { ...input, idToken: undefined })).toBeNull()
    expect(buildEndSessionUrl(endpoints, { ...input, idToken: 'bad' })).toBeNull()
    expect(buildEndSessionUrl({ ...endpoints, endSessionEndpoint: 'https://elsewhere.example.test/logout' }, input)).toBeNull()
  })
})

describe('server mail settings', () => {
  it('accepts only the known shape', () => {
    const good = { remoteImages: 'never', summaryCards: false, composeMode: 'expanded', undoSendSeconds: 20, version: 3 }
    expect(parseServerPreferences({ ...good, extra: 1 })).toEqual(good)
    for (const bad of [
      null,
      [],
      'never',
      { ...good, remoteImages: 'always' },
      { ...good, summaryCards: 'yes' },
      { ...good, version: -1 },
      { ...good, version: 1.5 },
      { ...good, version: '1' },
      { ...good, version: undefined },
      { ...good, composeMode: 'floating' },
      { ...good, composeMode: null },
      { ...good, undoSendSeconds: 7 },
      { ...good, undoSendSeconds: '10' },
      { ...good, undoSendSeconds: null },
    ]) {
      expect(() => parseServerPreferences(bad)).toThrow('could not be read')
    }
  })

  it('reads a server that has no compose settings yet', () => {
    expect(parseServerPreferences({ remoteImages: 'ask', summaryCards: true, version: 4 })).toEqual({ remoteImages: 'ask', summaryCards: true, version: 4 })
  })

  it('sends only the known fields and checks the reply', async () => {
    const sent: string[] = []
    const reply = { remoteImages: 'never', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version: 2 }
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      sent.push(String(init.body))
      return new Response(JSON.stringify(reply), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }) as unknown as typeof fetch
    const api = new MailAccountApi('https://api.example.test', 'tok', fetchImpl)
    const next = {
      remoteImages: 'never',
      summaryCards: true,
      composeMode: 'docked',
      undoSendSeconds: 10,
      version: 1,
      theme: 'dark',
    } as unknown as Parameters<MailAccountApi['updatePreferences']>[0]
    expect(await api.updatePreferences(next)).toEqual(reply)
    expect(JSON.parse(sent[0])).toEqual({ remoteImages: 'never', summaryCards: true, composeMode: 'docked', undoSendSeconds: 10, version: 1 })

    const broken = new MailAccountApi(
      'https://api.example.test',
      'tok',
      (async () => new Response('{"remoteImages":"sometimes"}', { status: 200 })) as unknown as typeof fetch,
    )
    await expect(broken.getPreferences()).rejects.toThrow('could not be read')
  })
})
