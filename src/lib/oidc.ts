export const MAIL_OIDC_SCOPE = 'openid email profile offline_access'

const STATE_KEY = 'sesame-mail.oidc.state'
const VERIFIER_KEY = 'sesame-mail.oidc.verifier'
const NONCE_KEY = 'sesame-mail.oidc.nonce'

export interface OidcConfig {
  issuer: string
  clientId: string
  redirectUri: string
  scope: string
}

export interface OidcEndpoints {
  issuer: string
  authorizationEndpoint: string
  tokenEndpoint: string
  userinfoEndpoint: string
  endSessionEndpoint?: string
  issParameterSupported?: boolean
}

export interface AccessGrant {
  accessToken: string
  expiresAt: number
  refreshToken?: string
}

export interface OidcSession extends AccessGrant {
  subject: string
  email?: string
  username?: string
  idToken?: string
}

const USERNAME_PATTERN = /^[a-z0-9][a-z0-9._-]{0,62}[a-z0-9]$/
const MAX_ID_TOKEN_LENGTH = 8192
const ID_TOKEN_PATTERN = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/

export function cleanIdToken(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_ID_TOKEN_LENGTH || !ID_TOKEN_PATTERN.test(raw)) {
    return undefined
  }
  return raw
}

export function buildEndSessionUrl(
  endpoints: OidcEndpoints,
  input: { idToken?: string; clientId: string; postLogoutRedirectUri: string },
): string | null {
  const idToken = cleanIdToken(input.idToken)
  if (!endpoints.endSessionEndpoint || !idToken) return null
  const target = assertSafeEndpoint(endpoints.endSessionEndpoint)
  const issuer = assertSafeEndpoint(endpoints.issuer)
  if (target.origin !== issuer.origin) return null
  const returnTo = assertSafeEndpoint(input.postLogoutRedirectUri)
  target.search = ''
  target.hash = ''
  target.searchParams.set('id_token_hint', idToken)
  target.searchParams.set('client_id', input.clientId)
  target.searchParams.set('post_logout_redirect_uri', returnTo.toString())
  return target.toString()
}

export function assertSafeEndpoint(rawUrl: string): URL {
  const parsed = new URL(rawUrl)
  const isLoopback =
    parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost' || parsed.hostname === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error('Endpoint must use HTTPS.')
  }
  if (parsed.username || parsed.password) {
    throw new Error('Endpoint must not contain embedded credentials.')
  }
  return parsed
}

function joinIssuerPath(issuerUrl: URL, relativePath: string): URL {
  const basePath = issuerUrl.pathname.replace(/\/+$/, '')
  const suffix = relativePath.startsWith('/') ? relativePath : `/${relativePath}`
  const target = new URL(issuerUrl.origin)
  target.pathname = `${basePath}${suffix}`
  return target
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = ''
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i])
  }
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '')
}

function randomToken(byteLength: number): string {
  const bytes = new Uint8Array(byteLength)
  crypto.getRandomValues(bytes)
  return base64UrlEncode(bytes)
}

function constantTimeEquals(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false
  let diff = 0
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  }
  return diff === 0
}

export async function sha256Base64Url(input: string): Promise<string> {
  const data = new TextEncoder().encode(input)
  const digest = await crypto.subtle.digest('SHA-256', data)
  return base64UrlEncode(new Uint8Array(digest))
}

export function defaultOidcEndpoints(issuer: string): OidcEndpoints {
  const issuerUrl = assertSafeEndpoint(issuer)
  const normalizedIssuer = issuerUrl.toString().replace(/\/+$/, '')
  return {
    issuer: normalizedIssuer,
    authorizationEndpoint: joinIssuerPath(issuerUrl, '/oauth/authorize').toString(),
    tokenEndpoint: joinIssuerPath(issuerUrl, '/oauth/token').toString(),
    userinfoEndpoint: joinIssuerPath(issuerUrl, '/oauth/userinfo').toString(),
  }
}

export async function discoverOidcEndpoints(
  issuer: string,
  fetchImpl: typeof fetch = fetch,
): Promise<OidcEndpoints> {
  const issuerUrl = assertSafeEndpoint(issuer)
  const normalizedIssuer = issuerUrl.toString().replace(/\/+$/, '')
  const discoveryUrl = joinIssuerPath(issuerUrl, '/.well-known/openid-configuration')
  const response = await fetchImpl(discoveryUrl.toString(), {
    method: 'GET',
    credentials: 'omit',
    redirect: 'error',
  })
  if (!response.ok) {
    throw new Error(`OIDC discovery failed with status ${response.status}.`)
  }
  const doc = (await response.json()) as {
    issuer?: unknown
    authorization_endpoint?: unknown
    token_endpoint?: unknown
    userinfo_endpoint?: unknown
    end_session_endpoint?: unknown
    authorization_response_iss_parameter_supported?: unknown
  }
  if (typeof doc.issuer !== 'string' || doc.issuer.replace(/\/+$/, '') !== normalizedIssuer) {
    throw new Error('OIDC discovery issuer mismatch.')
  }
  if (typeof doc.authorization_endpoint !== 'string' || typeof doc.token_endpoint !== 'string') {
    throw new Error('OIDC discovery is missing required endpoints.')
  }
  const authUrl = assertSafeEndpoint(doc.authorization_endpoint)
  const tokenUrl = assertSafeEndpoint(doc.token_endpoint)
  if (authUrl.origin !== issuerUrl.origin || tokenUrl.origin !== issuerUrl.origin) {
    throw new Error('OIDC endpoints must match issuer origin.')
  }
  let userinfoEndpoint = joinIssuerPath(issuerUrl, '/oauth/userinfo').toString()
  if (typeof doc.userinfo_endpoint === 'string' && doc.userinfo_endpoint.length > 0) {
    const uiUrl = assertSafeEndpoint(doc.userinfo_endpoint)
    if (uiUrl.origin !== issuerUrl.origin) {
      throw new Error('OIDC userinfo endpoint must match issuer origin.')
    }
    userinfoEndpoint = uiUrl.toString()
  }
  let endSessionEndpoint: string | undefined
  if (typeof doc.end_session_endpoint === 'string' && doc.end_session_endpoint.length > 0) {
    try {
      const endUrl = assertSafeEndpoint(doc.end_session_endpoint)
      if (endUrl.origin === issuerUrl.origin) endSessionEndpoint = endUrl.toString()
    } catch {
      endSessionEndpoint = undefined
    }
  }
  return {
    issuer: normalizedIssuer,
    authorizationEndpoint: authUrl.toString(),
    tokenEndpoint: tokenUrl.toString(),
    userinfoEndpoint,
    endSessionEndpoint,
    issParameterSupported: doc.authorization_response_iss_parameter_supported === true,
  }
}

export async function buildAuthorizationRequest(
  config: OidcConfig,
  storage: Storage = window.sessionStorage,
  endpoints?: OidcEndpoints,
  confirmPerson = false,
): Promise<{ url: string; state: string; nonce: string; codeVerifier: string }> {
  const resolved = endpoints ?? defaultOidcEndpoints(config.issuer)
  assertSafeEndpoint(resolved.authorizationEndpoint)
  assertSafeEndpoint(config.redirectUri)

  const state = randomToken(24)
  const nonce = randomToken(24)
  const codeVerifier = randomToken(48)
  const codeChallenge = await sha256Base64Url(codeVerifier)

  storage.setItem(STATE_KEY, state)
  storage.setItem(NONCE_KEY, nonce)
  storage.setItem(VERIFIER_KEY, codeVerifier)

  const authorize = new URL(resolved.authorizationEndpoint)
  authorize.searchParams.set('response_type', 'code')
  authorize.searchParams.set('client_id', config.clientId)
  authorize.searchParams.set('redirect_uri', config.redirectUri)
  authorize.searchParams.set('scope', config.scope)
  authorize.searchParams.set('state', state)
  authorize.searchParams.set('nonce', nonce)
  authorize.searchParams.set('code_challenge', codeChallenge)
  authorize.searchParams.set('code_challenge_method', 'S256')
  if (confirmPerson) authorize.searchParams.set('prompt', 'login')

  return { url: authorize.toString(), state, nonce, codeVerifier }
}

interface TokenPayload {
  access_token?: unknown
  token_type?: unknown
  expires_in?: unknown
  id_token?: unknown
  refresh_token?: unknown
}

const MAX_REFRESH_TOKEN_LENGTH = 512

function readGrant(payload: TokenPayload): AccessGrant {
  if (typeof payload.access_token !== 'string' || payload.access_token.length === 0) {
    throw new Error('Token response is missing an access token.')
  }
  if (typeof payload.token_type !== 'string' || payload.token_type.toLowerCase() !== 'bearer') {
    throw new Error('Token response must be a Bearer token.')
  }
  const expiresIn =
    typeof payload.expires_in === 'number' && Number.isFinite(payload.expires_in) && payload.expires_in > 0
      ? Math.min(payload.expires_in, 86400)
      : 900
  const refreshToken = payload.refresh_token
  return {
    accessToken: payload.access_token,
    expiresAt: Date.now() + expiresIn * 1000,
    refreshToken: typeof refreshToken === 'string' && refreshToken && refreshToken.length <= MAX_REFRESH_TOKEN_LENGTH ? refreshToken : undefined,
  }
}

export async function renewAccess(
  config: OidcConfig,
  endpoints: OidcEndpoints,
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AccessGrant | null> {
  const response = await fetchImpl(assertSafeEndpoint(endpoints.tokenEndpoint).toString(), {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'refresh_token', client_id: config.clientId, refresh_token: refreshToken }).toString(),
    credentials: 'omit',
    redirect: 'error',
  })
  if (response.status === 400 || response.status === 401) return null
  if (!response.ok) throw new Error('Your sign-in could not be renewed.')
  return readGrant((await response.json()) as TokenPayload)
}

export async function completeAuthorizationCallback(
  config: OidcConfig,
  searchParams: URLSearchParams,
  fetchImpl: typeof fetch = fetch,
  storage: Storage = window.sessionStorage,
  endpoints?: OidcEndpoints,
): Promise<OidcSession> {
  const expectedState = storage.getItem(STATE_KEY) ?? ''
  const expectedNonce = storage.getItem(NONCE_KEY) ?? ''
  const codeVerifier = storage.getItem(VERIFIER_KEY) ?? ''
  storage.removeItem(STATE_KEY)
  storage.removeItem(NONCE_KEY)
  storage.removeItem(VERIFIER_KEY)

  const returnedError = searchParams.get('error')
  if (returnedError) {
    throw new Error('Sign-in was cancelled or refused.')
  }

  const resolved = endpoints ?? defaultOidcEndpoints(config.issuer)
  const returnedIss = searchParams.get('iss')
  if (resolved.issParameterSupported && returnedIss === null) {
    throw new Error('Sign-in callback is missing issuer parameter.')
  }
  if (returnedIss !== null && returnedIss.replace(/\/+$/, '') !== resolved.issuer) {
    throw new Error('Sign-in issuer verification failed.')
  }

  const returnedState = searchParams.get('state') ?? ''
  const code = searchParams.get('code') ?? ''
  if (!code || !constantTimeEquals(expectedState, returnedState) || !codeVerifier || !expectedNonce) {
    throw new Error('Sign-in state verification failed.')
  }

  assertSafeEndpoint(resolved.tokenEndpoint)
  assertSafeEndpoint(config.redirectUri)

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    client_id: config.clientId,
    redirect_uri: config.redirectUri,
    code,
    code_verifier: codeVerifier,
  })

  const response = await fetchImpl(resolved.tokenEndpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: body.toString(),
    credentials: 'omit',
    redirect: 'error',
  })

  if (!response.ok) {
    throw new Error('Token exchange failed.')
  }

  const payload = (await response.json()) as TokenPayload
  const grant = readGrant(payload)

  let subject = ''
  let email: string | undefined
  let username: string | undefined
  if (resolved.userinfoEndpoint) {
    assertSafeEndpoint(resolved.userinfoEndpoint)
    const userinfoRes = await fetchImpl(resolved.userinfoEndpoint, {
      method: 'GET',
      headers: { Authorization: `Bearer ${grant.accessToken}` },
      credentials: 'omit',
      redirect: 'error',
    })
    if (!userinfoRes.ok) {
      throw new Error('Userinfo lookup failed.')
    }
    const ui = (await userinfoRes.json()) as { sub?: unknown; email?: unknown; preferred_username?: unknown }
    if (typeof ui.sub !== 'string' || ui.sub.length === 0) {
      throw new Error('Userinfo response is missing subject.')
    }
    subject = ui.sub
    if (typeof ui.email === 'string' && ui.email.length > 0) {
      email = ui.email
    }
    if (typeof ui.preferred_username === 'string' && USERNAME_PATTERN.test(ui.preferred_username)) {
      username = ui.preferred_username
    }
  }

  return {
    ...grant,
    subject,
    email,
    username,
    idToken: cleanIdToken(payload.id_token),
  }
}
