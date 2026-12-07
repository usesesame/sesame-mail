import { assertSafeEndpoint } from './oidc'
import { MAX_WKD_KEY_BYTES } from './pgp'

export const WKD_TIMEOUT_MS = 8000

export type WkdResult = { status: 'found'; bytes: Uint8Array } | { status: 'none' } | { status: 'invalid' } | { status: 'failed' }

const Z_BASE_32 = 'ybndrfg8ejkmcpqxot1uwisza345h769'
const LOCAL_PART = /^[^\s@<>"]{1,64}$/
const DOMAIN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9-]{2,63}$/

export function zBase32(bytes: Uint8Array): string {
  let out = ''
  let buffer = 0
  let bits = 0
  for (const byte of bytes) {
    buffer = ((buffer << 8) | byte) & 0xffff
    bits += 8
    while (bits >= 5) {
      bits -= 5
      out += Z_BASE_32[(buffer >> bits) & 31]
    }
  }
  if (bits > 0) out += Z_BASE_32[(buffer << (5 - bits)) & 31]
  return out
}

export async function wkdHash(localPart: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-1', new TextEncoder().encode(localPart.trim().toLowerCase()))
  return zBase32(new Uint8Array(digest))
}

export function splitAddress(address: string): { local: string; domain: string } | null {
  const clean = address.trim()
  const at = clean.lastIndexOf('@')
  if (at <= 0) return null
  const local = clean.slice(0, at)
  const domain = clean.slice(at + 1).toLowerCase()
  if (!LOCAL_PART.test(local) || !DOMAIN.test(domain)) return null
  return { local, domain }
}

export async function wkdUrl(baseUrl: string, address: string): Promise<string | null> {
  const parts = splitAddress(address)
  if (!parts) return null
  const base = assertSafeEndpoint(baseUrl)
  const hash = await wkdHash(parts.local)
  const url = new URL(`/.well-known/openpgpkey/${encodeURIComponent(parts.domain)}/hu/${hash}`, base)
  return url.origin === base.origin ? url.toString() : null
}

async function readBounded(response: Response, limit: number): Promise<Uint8Array | null> {
  const declared = Number(response.headers.get('content-length') ?? '')
  if (Number.isFinite(declared) && declared > limit) return null
  if (!response.body) {
    const bytes = new Uint8Array(await response.arrayBuffer())
    return bytes.byteLength <= limit ? bytes : null
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > limit) {
      await reader.cancel().catch(() => undefined)
      return null
    }
    chunks.push(value)
  }
  const out = new Uint8Array(total)
  let offset = 0
  for (const chunk of chunks) {
    out.set(chunk, offset)
    offset += chunk.byteLength
  }
  return out
}

export async function lookupWkdKey(
  baseUrl: string,
  address: string,
  options: { fetchImpl?: typeof fetch; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<WkdResult> {
  let target: string | null
  try {
    target = await wkdUrl(baseUrl, address)
  } catch {
    return { status: 'failed' }
  }
  if (!target) return { status: 'none' }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? WKD_TIMEOUT_MS)
  const abort = (): void => controller.abort()
  options.signal?.addEventListener('abort', abort, { once: true })
  try {
    const fetcher = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init))
    const response = await fetcher(target, {
      method: 'GET',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: controller.signal,
    })
    if (response.status === 404) return { status: 'none' }
    if (!response.ok) return { status: 'failed' }
    const bytes = await readBounded(response, MAX_WKD_KEY_BYTES)
    if (!bytes || bytes.byteLength === 0) return { status: 'invalid' }
    return { status: 'found', bytes }
  } catch {
    return { status: 'failed' }
  } finally {
    clearTimeout(timer)
    options.signal?.removeEventListener('abort', abort)
  }
}
