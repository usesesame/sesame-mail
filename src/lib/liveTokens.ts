import type { AccessGrant } from './oidc'

export interface Credentials {
  send(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response>
}

export const RENEW_EARLY_MS = 60_000

function withBearer(init: RequestInit, token: string): RequestInit {
  return { ...init, headers: { ...(init.headers as Record<string, string> | undefined), Authorization: `Bearer ${token}` } }
}

export function fixedToken(token: string): Credentials {
  return { send: (fetcher, url, init) => fetcher(url, withBearer(init, token)) }
}

export class LiveTokens implements Credentials {
  private grant: AccessGrant
  private renewing: Promise<boolean> | null = null
  private closed = false
  private readonly renewGrant: (refreshToken: string) => Promise<AccessGrant | null>
  private readonly now: () => number

  constructor(grant: AccessGrant, renewGrant: (refreshToken: string) => Promise<AccessGrant | null>, now: () => number = () => Date.now()) {
    this.grant = grant
    this.renewGrant = renewGrant
    this.now = now
  }

  async send(fetcher: typeof fetch, url: string, init: RequestInit): Promise<Response> {
    if (this.grant.expiresAt - this.now() < RENEW_EARLY_MS) await this.renew()
    const used = this.grant.accessToken
    const response = await fetcher(url, withBearer(init, used))
    if (response.status !== 401 || init.signal?.aborted) return response
    if (this.grant.accessToken === used && !(await this.renew())) return response
    if (this.closed) return response
    return fetcher(url, withBearer(init, this.grant.accessToken))
  }

  close(): void {
    this.closed = true
    this.grant = { ...this.grant, refreshToken: undefined }
  }

  private renew(): Promise<boolean> {
    this.renewing ??= this.exchange().finally(() => {
      this.renewing = null
    })
    return this.renewing
  }

  private async exchange(): Promise<boolean> {
    const refreshToken = this.grant.refreshToken
    if (!refreshToken) return false
    let next: AccessGrant | null
    try {
      next = await this.renewGrant(refreshToken)
    } catch {
      return false
    }
    if (this.closed) return false
    this.grant = next ?? { ...this.grant, refreshToken: undefined }
    return next !== null
  }
}
