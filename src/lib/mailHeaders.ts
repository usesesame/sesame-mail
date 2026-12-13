import { cleanLine } from './smartText'
import type { MailAddress } from './types'

export const HEADER_PROPERTIES = [
  'header:List-Unsubscribe:asRaw',
  'header:List-Unsubscribe-Post:asRaw',
  'header:List-Id:asRaw',
  'header:Precedence:asRaw',
  'header:Auto-Submitted:asRaw',
  'header:Authentication-Results:asRaw:all',
] as const

export interface HeaderInfo {
  listUnsubscribe?: string
  listUnsubscribePost?: string
  listId?: string
  precedence?: string
  autoSubmitted?: string
  authResults?: string[]
}

export interface UnsubscribeOptions {
  oneClick: string | null
  page: string | null
  mailto: { to: string; subject: string; body: string } | null
}

const MAX_HEADER = 2048
const MAX_RESULTS = 8
const MAX_LINKS = 4
const MAX_URL = 2048
const EMAIL = /^[^\s@<>"(),;:\\[\]]{1,64}@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i
const DOMAIN = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{1,62}$/
const AUTOMATED_SENDER = /^(?:no-?reply|do-?not-?reply|mailer-daemon|postmaster|bounces?|notifications?|alerts?|news(?:letter)?|marketing|info|support|billing|accounts?)(?:[+._-]|$)/i

function rawValue(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const text = value.slice(0, MAX_HEADER)
  return text.trim() ? text : undefined
}

export function readHeaderInfo(record: Record<string, unknown>): HeaderInfo | undefined {
  const info: HeaderInfo = {}
  const set = (key: Exclude<keyof HeaderInfo, 'authResults'>, property: string) => {
    const value = rawValue(record[property])
    if (value) info[key] = value
  }
  set('listUnsubscribe', 'header:List-Unsubscribe:asRaw')
  set('listUnsubscribePost', 'header:List-Unsubscribe-Post:asRaw')
  set('listId', 'header:List-Id:asRaw')
  set('precedence', 'header:Precedence:asRaw')
  set('autoSubmitted', 'header:Auto-Submitted:asRaw')
  const results = record['header:Authentication-Results:asRaw:all']
  if (Array.isArray(results)) {
    const kept = results
      .slice(0, MAX_RESULTS)
      .map(rawValue)
      .filter((item): item is string => Boolean(item))
    if (kept.length) info.authResults = kept
  }
  return Object.keys(info).length ? info : undefined
}

function unfold(value: string): string {
  return value.replace(/\r?\n[ \t]/g, ' ').trim()
}

function skipComments(value: string, from: number): number {
  let depth = 0
  let pos = from
  while (pos < value.length) {
    const ch = value[pos]
    if (ch === '\\' && depth > 0) pos += 1
    else if (ch === '(') depth += 1
    else if (ch === ')' && depth > 0) depth -= 1
    else if (depth === 0 && ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') return pos
    pos += 1
  }
  return pos
}

function normalizeHost(value: string): string {
  return value
    .replace(/^[ \t\n\f\r]+|[ \t\n\f\r]+$/g, '')
    .replace(/\.+$/, '')
    .replace(/[A-Z]/g, (letter) => letter.toLowerCase())
}

export function authservId(raw: string): string | null {
  let pos = skipComments(raw, 0)
  if (raw[pos] === '"') {
    pos += 1
    let id = ''
    while (pos < raw.length) {
      const ch = raw[pos]
      if (ch === '"') return normalizeHost(id)
      if (ch === '\\' && pos + 1 < raw.length) {
        id += raw[pos + 1]
        pos += 2
        continue
      }
      if (ch !== '\r' && ch !== '\n') id += ch
      pos += 1
    }
    return null
  }
  let id = ''
  while (pos < raw.length) {
    const ch = raw[pos]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n' || ch === ';' || ch === '(') break
    id += ch
    pos += 1
  }
  return id ? normalizeHost(id) : null
}

function withoutComments(value: string): string {
  let out = ''
  let depth = 0
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '\\' && depth > 0) {
      i += 1
      continue
    }
    if (ch === '(') {
      depth += 1
      out += ' '
      continue
    }
    if (ch === ')' && depth > 0) {
      depth -= 1
      continue
    }
    if (depth === 0) out += ch
  }
  return out
}

function domainOf(address: string): string {
  const at = address.lastIndexOf('@')
  return at > 0 ? normalizeHost(address.slice(at + 1)) : ''
}

export function trustedSenderDomain(info: HeaderInfo | undefined, host: string, from: MailAddress): string | null {
  const engine = normalizeHost(host)
  const fromDomain = domainOf(from.email)
  if (!engine || !fromDomain || !info?.authResults?.length) return null
  const own = info.authResults.find((raw) => authservId(raw) === engine)
  if (!own) return null
  const statements = withoutComments(unfold(own)).split(';').slice(1, 32)
  let dkim: string | null = null
  for (const statement of statements) {
    const tokens = statement.trim().split(/\s+/).slice(0, 16)
    const [method, result] = (tokens[0] ?? '').toLowerCase().split('=')
    if (result !== 'pass') continue
    const props = new Map<string, string>()
    for (const token of tokens.slice(1)) {
      const eq = token.indexOf('=')
      if (eq > 0) props.set(token.slice(0, eq).toLowerCase(), normalizeHost(token.slice(eq + 1).replace(/^"|"$/g, '')))
    }
    if (method === 'dmarc' && props.get('header.from') === fromDomain && DOMAIN.test(fromDomain)) return fromDomain
    if (method === 'dkim' && !dkim) {
      const identity = props.get('header.i') ?? ''
      const signer = props.get('header.d') ?? normalizeHost(identity.slice(identity.lastIndexOf('@') + 1))
      if (signer && DOMAIN.test(signer) && (fromDomain === signer || fromDomain.endsWith(`.${signer}`))) dkim = signer
    }
  }
  return dkim
}

function httpsLink(raw: string): string | null {
  if (raw.length > MAX_URL || /[\s\p{Cc}]/u.test(raw)) return null
  try {
    const url = new URL(raw)
    if (url.protocol !== 'https:' || url.username || url.password) return null
    if (url.port && url.port !== '443') return null
    if (!DOMAIN.test(url.hostname)) return null
    return url.toString()
  } catch {
    return null
  }
}

function mailtoLink(raw: string): UnsubscribeOptions['mailto'] {
  if (raw.length > MAX_URL || !/^mailto:/i.test(raw)) return null
  const rest = raw.slice(7)
  const query = rest.indexOf('?')
  let to: string
  try {
    to = decodeURIComponent(query >= 0 ? rest.slice(0, query) : rest).trim()
  } catch {
    return null
  }
  if (!EMAIL.test(to)) return null
  const params = new URLSearchParams(query >= 0 ? rest.slice(query + 1) : '')
  return { to: to.toLowerCase(), subject: cleanLine(params.get('subject') ?? 'Unsubscribe', 200) || 'Unsubscribe', body: cleanLine(params.get('body') ?? '', 1000) }
}

export function unsubscribeOptions(info: HeaderInfo | undefined): UnsubscribeOptions | null {
  if (!info?.listUnsubscribe) return null
  const links = Array.from(unfold(info.listUnsubscribe).matchAll(/<([^<>]{1,2048})>/g), (match) => match[1].trim()).slice(0, MAX_LINKS)
  const https = links.map(httpsLink).find((link): link is string => Boolean(link)) ?? null
  const mailto = links.map(mailtoLink).find((link) => Boolean(link)) ?? null
  const oneClickAllowed = info.listUnsubscribePost !== undefined && unfold(info.listUnsubscribePost) === 'List-Unsubscribe=One-Click'
  const options: UnsubscribeOptions = {
    oneClick: oneClickAllowed ? https : null,
    page: oneClickAllowed ? null : https,
    mailto,
  }
  return options.oneClick || options.page || options.mailto ? options : null
}

export function listName(info: HeaderInfo | undefined, from: MailAddress): string {
  const id = info?.listId ? unfold(info.listId) : ''
  const label = cleanLine(id.replace(/<[^<>]*>/g, '').trim().replace(/^"|"$/g, ''), 60)
  return label || cleanLine(from.name, 60) || domainOf(from.email) || 'this sender'
}

export function isNewsletter(info: HeaderInfo | undefined): boolean {
  if (!info) return false
  if (info.listId || info.listUnsubscribe) return true
  return /^(?:bulk|list)$/i.test(unfold(info.precedence ?? ''))
}

export function isAutomated(info: HeaderInfo | undefined, from: MailAddress): boolean {
  const auto = unfold(info?.autoSubmitted ?? '').toLowerCase()
  if (auto && auto !== 'no') return true
  if (/^(?:bulk|list|junk)$/i.test(unfold(info?.precedence ?? ''))) return true
  const local = from.email.slice(0, Math.max(0, from.email.lastIndexOf('@')))
  return AUTOMATED_SENDER.test(local)
}
