import { fixedToken, type Credentials } from './liveTokens'
import { assertSafeEndpoint } from './oidc'
import type { MailAlias, MailAppPassword, MailCustomDomain } from './types'

export class AccountApiError extends Error {
  readonly status: number
  readonly code: string

  constructor(message: string, status: number, code: string) {
    super(message)
    this.name = 'AccountApiError'
    this.status = status
    this.code = code
  }
}

export interface SealedKeyPins {
  version: number
  sealed: string | null
}

export interface SealedKeyBackup {
  version: number
  fingerprint: string | null
  sealed: string | null
  needsConfirmation: boolean
}

export function needsConfirmation(err: unknown): boolean {
  return err instanceof AccountApiError && err.code === 'confirmation_required'
}

export function parseSealedKeyBackup(raw: unknown): SealedKeyBackup {
  const value = raw as Partial<Record<keyof SealedKeyBackup, unknown>> | null
  const text = (item: unknown): item is string | null => item === null || typeof item === 'string'
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.version) || (value.version as number) < 0 || !text(value.fingerprint) || !text(value.sealed)) {
    throw new Error('The key backup reply is malformed.')
  }
  return { version: value.version as number, fingerprint: value.fingerprint, sealed: value.sealed, needsConfirmation: value.needsConfirmation === true }
}

export class KeyPinConflictError extends Error {
  constructor() {
    super('Saved keys changed on another device.')
    this.name = 'KeyPinConflictError'
  }
}

export function parseSealedKeyPins(raw: unknown): SealedKeyPins {
  const value = raw as { version?: unknown; sealed?: unknown } | null
  if (!value || typeof value !== 'object' || !Number.isSafeInteger(value.version) || (value.version as number) < 0) {
    throw new Error('The saved keys reply is malformed.')
  }
  if (value.sealed !== null && typeof value.sealed !== 'string') throw new Error('The saved keys reply is malformed.')
  return { version: value.version as number, sealed: value.sealed as string | null }
}

export interface MailboxProfileResponse {
  id: string
  primaryAddress: string
  mailShard: string
  planTier: string
  billing?: boolean
  emailVerified: boolean
  pgpFingerprint?: string
  quotaBytes: number
  usedBytes: number
  aliases: MailAlias[]
  customDomains: MailCustomDomain[]
}

export interface ServerMailPreferences {
  remoteImages: 'ask' | 'never'
  summaryCards: boolean
  composeMode?: 'docked' | 'expanded'
  undoSendSeconds?: number
  version: number
}

const SERVER_UNDO_SEND_CHOICES = [0, 5, 10, 20, 30]

export function parseServerPreferences(raw: unknown): ServerMailPreferences {
  const record = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null
  if (
    !record ||
    (record.remoteImages !== 'ask' && record.remoteImages !== 'never') ||
    typeof record.summaryCards !== 'boolean' ||
    (record.composeMode !== undefined && record.composeMode !== 'docked' && record.composeMode !== 'expanded') ||
    (record.undoSendSeconds !== undefined &&
      (typeof record.undoSendSeconds !== 'number' || !SERVER_UNDO_SEND_CHOICES.includes(record.undoSendSeconds))) ||
    typeof record.version !== 'number' ||
    !Number.isSafeInteger(record.version) ||
    record.version < 0
  ) {
    throw new Error('Mail settings from the server could not be read.')
  }
  return {
    remoteImages: record.remoteImages,
    summaryCards: record.summaryCards,
    ...(record.composeMode !== undefined ? { composeMode: record.composeMode } : {}),
    ...(record.undoSendSeconds !== undefined ? { undoSendSeconds: record.undoSendSeconds as number } : {}),
    version: record.version,
  }
}

export interface CreatedAppPasswordResponse extends MailAppPassword {
  secret: string
}

const SAFE_SEGMENT_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/

function assertSafePathSegment(id: string): string {
  if (!SAFE_SEGMENT_PATTERN.test(id)) {
    throw new Error('Resource identifier is invalid.')
  }
  return encodeURIComponent(id)
}

export class MailAccountApi {
  private readonly baseUrl: URL
  private readonly fetchImpl: typeof fetch

  constructor(baseUrl: string, credentials: string | Credentials, fetchImpl?: typeof fetch) {
    this.baseUrl = assertSafeEndpoint(baseUrl)
    const signed = typeof credentials === 'string' ? fixedToken(credentials) : credentials
    const plain: typeof fetch = fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    this.fetchImpl = (input, init) => signed.send(plain, String(input), init ?? {})
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = new URL(path, this.baseUrl)
    if (url.origin !== this.baseUrl.origin || !url.pathname.startsWith('/v1/mail/')) {
      throw new Error('Account API path escapes /v1/mail/.')
    }
    const fetcher = this.fetchImpl
    const response = await fetcher(url.toString(), {
      method,
      headers: body !== undefined ? { 'Content-Type': 'application/json' } : {},
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      redirect: 'error',
    })
    if (!response.ok) {
      const payload = (await response.json().catch(() => null)) as {
        error?: { code?: string; message?: string }
      } | null
      const code = typeof payload?.error?.code === 'string' ? payload.error.code : 'request_failed'
      const message =
        typeof payload?.error?.message === 'string' && payload.error.message.trim()
          ? payload.error.message
          : `Account API request failed with status ${response.status}.`
      throw new AccountApiError(message, response.status, code)
    }
    if (response.status === 204) return undefined as T
    return (await response.json()) as T
  }

  activateMailbox(): Promise<MailboxProfileResponse> {
    return this.request<MailboxProfileResponse>('POST', '/v1/mail/mailbox', {})
  }

  getMailbox(): Promise<MailboxProfileResponse> {
    return this.request<MailboxProfileResponse>('GET', '/v1/mail/mailbox')
  }

  async getPreferences(): Promise<ServerMailPreferences> {
    return parseServerPreferences(await this.request<unknown>('GET', '/v1/mail/preferences'))
  }

  async updatePreferences(next: ServerMailPreferences): Promise<ServerMailPreferences> {
    const body = parseServerPreferences(next)
    return parseServerPreferences(await this.request<unknown>('PUT', '/v1/mail/preferences', body))
  }

  createAlias(localPart: string, domain?: string): Promise<MailAlias> {
    return this.request<MailAlias>('POST', '/v1/mail/aliases', {
      localPart: localPart.trim(),
      ...(domain ? { domain: domain.trim() } : {}),
    })
  }

  async oneClickUnsubscribe(url: string): Promise<void> {
    return this.request<void>('POST', '/v1/mail/unsubscribe', { url })
  }

  async disableAlias(aliasId: string): Promise<void> {
    return this.request<void>('DELETE', `/v1/mail/aliases/${assertSafePathSegment(aliasId)}`)
  }

  async registerPublicKey(publicKey: string): Promise<MailboxProfileResponse> {
    const trimmed = publicKey.trim()
    if (
      !trimmed.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----') ||
      trimmed.includes('PRIVATE KEY')
    ) {
      throw new Error('Only armored OpenPGP public keys may be uploaded.')
    }
    return this.request<MailboxProfileResponse>('PUT', '/v1/mail/pgp-key', { publicKey: trimmed })
  }

  async getKeyPins(): Promise<SealedKeyPins> {
    return parseSealedKeyPins(await this.request<unknown>('GET', '/v1/mail/key-pins'))
  }

  async putKeyPins(version: number, sealed: string): Promise<SealedKeyPins> {
    if (!Number.isSafeInteger(version) || version < 0) throw new Error('The saved keys version is invalid.')
    try {
      return parseSealedKeyPins(await this.request<unknown>('PUT', '/v1/mail/key-pins', { version, sealed }))
    } catch (err) {
      if (err instanceof AccountApiError && err.status === 409) throw new KeyPinConflictError()
      throw err
    }
  }

  async getKeyBackup(): Promise<SealedKeyBackup> {
    return parseSealedKeyBackup(await this.request<unknown>('GET', '/v1/mail/key-backup'))
  }

  async putKeyBackup(version: number, fingerprint: string, sealed: string): Promise<SealedKeyBackup> {
    return parseSealedKeyBackup(await this.request<unknown>('PUT', '/v1/mail/key-backup', { version, fingerprint, sealed }))
  }

  async removeKeyBackup(version: number): Promise<SealedKeyBackup> {
    return parseSealedKeyBackup(await this.request<unknown>('DELETE', '/v1/mail/key-backup', { version }))
  }

  claimDomain(domain: string): Promise<MailCustomDomain> {
    return this.request<MailCustomDomain>('POST', '/v1/mail/domains', { domain: domain.trim() })
  }

  async verifyDomain(domainId: string): Promise<MailCustomDomain> {
    return this.request<MailCustomDomain>('POST', `/v1/mail/domains/${assertSafePathSegment(domainId)}/verify`)
  }

  listAppPasswords(): Promise<{ appPasswords: MailAppPassword[] }> {
    return this.request<{ appPasswords: MailAppPassword[] }>('GET', '/v1/mail/app-passwords')
  }

  createAppPassword(label: string): Promise<CreatedAppPasswordResponse> {
    return this.request<CreatedAppPasswordResponse>('POST', '/v1/mail/app-passwords', {
      label: label.trim(),
    })
  }

  async revokeAppPassword(passwordId: string): Promise<void> {
    return this.request<void>('DELETE', `/v1/mail/app-passwords/${assertSafePathSegment(passwordId)}`)
  }
}
