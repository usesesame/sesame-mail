import { assertSafeEndpoint } from './oidc'
import type { MailAlias, MailAppPassword, MailCustomDomain } from './types'

export interface MailboxProfileResponse {
  mailbox: {
    id: string
    primaryAddress: string
    mailShard: string
    status: string
    quotaBytes: number
  }
  aliases: MailAlias[]
  domains: MailCustomDomain[]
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
  private readonly accessToken: string
  private readonly fetchImpl: typeof fetch

  constructor(baseUrl: string, accessToken: string, fetchImpl: typeof fetch = fetch) {
    this.baseUrl = assertSafeEndpoint(baseUrl)
    this.accessToken = accessToken
    this.fetchImpl = fetchImpl
  }

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const url = new URL(path, this.baseUrl)
    if (url.origin !== this.baseUrl.origin || !url.pathname.startsWith('/v1/mail/')) {
      throw new Error('Account API path escapes /v1/mail/.')
    }
    const response = await this.fetchImpl(url.toString(), {
      method,
      headers: {
        Authorization: `Bearer ${this.accessToken}`,
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'omit',
      redirect: 'error',
    })
    if (!response.ok) {
      throw new Error(`Account API request failed with status ${response.status}.`)
    }
    if (response.status === 204) return undefined as T
    return (await response.json()) as T
  }

  getMailbox(): Promise<MailboxProfileResponse> {
    return this.request<MailboxProfileResponse>('GET', '/v1/mail/mailbox')
  }

  createAlias(localPart: string, domain?: string): Promise<MailAlias> {
    return this.request<MailAlias>('POST', '/v1/mail/aliases', {
      localPart: localPart.trim(),
      ...(domain ? { domain: domain.trim() } : {}),
    })
  }

  async disableAlias(aliasId: string): Promise<void> {
    return this.request<void>('DELETE', `/v1/mail/aliases/${assertSafePathSegment(aliasId)}`)
  }

  registerPublicKey(publicKey: string): Promise<{ fingerprint: string }> {
    return this.request<{ fingerprint: string }>('PUT', '/v1/mail/pgp-key', { publicKey })
  }

  claimDomain(domain: string): Promise<MailCustomDomain> {
    return this.request<MailCustomDomain>('POST', '/v1/mail/domains', { domain: domain.trim() })
  }

  async verifyDomain(domainId: string): Promise<MailCustomDomain> {
    return this.request<MailCustomDomain>('POST', `/v1/mail/domains/${assertSafePathSegment(domainId)}/verify`)
  }

  listAppPasswords(): Promise<{ passwords: MailAppPassword[] }> {
    return this.request<{ passwords: MailAppPassword[] }>('GET', '/v1/mail/app-passwords')
  }

  createAppPassword(label: string): Promise<{ password: MailAppPassword; secret: string }> {
    return this.request<{ password: MailAppPassword; secret: string }>('POST', '/v1/mail/app-passwords', {
      label: label.trim(),
    })
  }

  async revokeAppPassword(passwordId: string): Promise<void> {
    return this.request<void>('DELETE', `/v1/mail/app-passwords/${assertSafePathSegment(passwordId)}`)
  }
}
