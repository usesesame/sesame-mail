import { contentId } from './contentId'
import { cleanAttachmentName, cleanMimeType } from './jmap'

export interface MimeAttachment {
  name: string
  type: string
  bytes: Uint8Array
  contentId?: string
}

export interface MimeBody {
  text: string
  html: string
  attachments: MimeAttachment[]
  protectedSubject?: string
}

export const HIDDEN_SUBJECT = '[...]'
const REPEATED_HEADERS_HTML = /<div\s[^>]*class=["']?header-protection-legacy-display\b[^>]*>[\s\S]*?<\/div>/i

export interface OuterHeaders {
  from: { name: string; email: string }
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  messageId: string
  date: Date
  inReplyTo?: string[]
  references?: string[]
}

export interface DraftHeaders {
  from: string
  to: string[]
  cc: string[]
  bcc: string[]
  subject: string
  inReplyTo?: string[]
  references?: string[]
  quotesEncrypted: boolean
  sent?: boolean
}

export interface SealedDraft {
  headers: DraftHeaders
  body: MimeBody
}

const DRAFT_MARKER = 'X-Sesame-Draft'
const QUOTES_ENCRYPTED = 'X-Sesame-Quotes-Encrypted'
const SENT_MARKER = 'X-Sesame-Sent-Copy'
const MAX_HEAD_BYTES = 1024 * 1024

export const MAX_MIME_DEPTH = 8
export const MAX_MIME_PARTS = 120

const CRLF = '\r\n'
const MAX_PLAIN_HEADER_CHARS = 900
const encoder = new TextEncoder()

function randomHex(bytes: number): string {
  const data = new Uint8Array(bytes)
  crypto.getRandomValues(data)
  return Array.from(data, (b) => b.toString(16).padStart(2, '0')).join('')
}

export function newBoundary(): string {
  return `=_sesame_${randomHex(16)}`
}

export function newMessageId(fromEmail: string): string {
  const domain = fromEmail.split('@').pop() || 'sesame.invalid'
  return `${randomHex(16)}@${domain}`
}

function bytesToBinaryString(bytes: Uint8Array): string {
  let out = ''
  const chunk = 0x8000
  for (let i = 0; i < bytes.length; i += chunk) {
    out += String.fromCharCode(...bytes.subarray(i, i + chunk))
  }
  return out
}

function binaryStringToBytes(value: string): Uint8Array {
  const out = new Uint8Array(value.length)
  for (let i = 0; i < value.length; i += 1) out[i] = value.charCodeAt(i) & 0xff
  return out
}

export function base64Lines(bytes: Uint8Array): string {
  const lines: string[] = []
  const step = 57 * 64
  for (let i = 0; i < bytes.length; i += step) {
    const encoded = btoa(bytesToBinaryString(bytes.subarray(i, i + step)))
    for (let j = 0; j < encoded.length; j += 76) lines.push(encoded.slice(j, j + 76))
  }
  return lines.join(CRLF)
}

function isPlainAscii(value: string): boolean {
  return /^[\x20-\x7e]*$/.test(value)
}

export function encodeWords(value: string): string {
  if (isPlainAscii(value) && !/=\?/.test(value) && value.length <= MAX_PLAIN_HEADER_CHARS) return value
  const words: string[] = []
  let current = ''
  for (const ch of value) {
    if (encoder.encode(current + ch).length > 45) {
      words.push(current)
      current = ''
    }
    current += ch
  }
  if (current) words.push(current)
  return words.map((word) => `=?UTF-8?B?${btoa(bytesToBinaryString(encoder.encode(word)))}?=`).join(`${CRLF} `)
}

function displayName(name: string): string {
  if (!name) return ''
  if (isPlainAscii(name) && !/=\?/.test(name)) return `"${name.replace(/(["\\])/g, '\\$1')}"`
  return encodeWords(name)
}

function addressList(addresses: string[]): string {
  return addresses.join(`,${CRLF} `)
}

function idList(ids: string[]): string {
  return ids.map((id) => `<${id}>`).join(`${CRLF} `)
}

function quoteParam(value: string): string {
  return `"${value.replace(/(["\\])/g, '\\$1')}"`
}

function filenameParams(name: string): string {
  if (isPlainAscii(name)) return `filename=${quoteParam(name)}`
  const encoded = Array.from(encoder.encode(name), (b) =>
    /[A-Za-z0-9!#$&+.^_`|~-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `%${b.toString(16).toUpperCase().padStart(2, '0')}`,
  ).join('')
  return `filename*=utf-8''${encoded}`
}

function textPart(type: 'text/plain' | 'text/html', value: string): string {
  return [`Content-Type: ${type}; charset=utf-8`, 'Content-Transfer-Encoding: base64', '', base64Lines(encoder.encode(value))].join(CRLF)
}

function attachmentPart(att: MimeAttachment): string {
  const name = cleanAttachmentName(att.name)
  const type = cleanMimeType(att.type)
  return [
    `Content-Type: ${type}`,
    `Content-Disposition: attachment; ${filenameParams(name)}`,
    'Content-Transfer-Encoding: base64',
    '',
    base64Lines(att.bytes),
  ].join(CRLF)
}

function multipart(subtype: 'mixed' | 'alternative', parts: string[]): string {
  const boundary = newBoundary()
  const lines = [`Content-Type: multipart/${subtype}; boundary=${quoteParam(boundary)}`, '']
  for (const part of parts) lines.push(`--${boundary}`, part)
  lines.push(`--${boundary}--`, '')
  return lines.join(CRLF)
}

function innerEntity(body: MimeBody): string {
  const content = body.html
    ? multipart('alternative', [textPart('text/plain', body.text), textPart('text/html', body.html)])
    : textPart('text/plain', body.text)
  return body.attachments.length ? multipart('mixed', [content, ...body.attachments.map(attachmentPart)]) : content
}

export function buildInnerMime(body: MimeBody): Uint8Array {
  return encoder.encode(innerEntity(body))
}

export function buildProtectedInnerMime(headers: OuterHeaders, body: MimeBody): Uint8Array {
  const entity = innerEntity(body)
  const split = entity.indexOf(CRLF)
  const contentType = entity.slice(0, split)
  const plain = (lines: string[]) => lines.filter((line) => line !== 'MIME-Version: 1.0')
  const inner = plain(buildOuterHeaders(headers, { includeBcc: false }))
  const outer = plain(buildOuterHeaders({ ...headers, subject: HIDDEN_SUBJECT }, { includeBcc: false })).map((line) => `HP-Outer: ${line}`)
  return encoder.encode(`${[...inner, ...outer, `${contentType}; hp="cipher"`].join(CRLF)}${entity.slice(split)}`)
}

function draftHeaderLines(headers: DraftHeaders): string[] {
  const lines = [`${DRAFT_MARKER}: 1`, `From: <${headers.from}>`]
  if (headers.to.length) lines.push(`To: ${addressList(headers.to)}`)
  if (headers.cc.length) lines.push(`Cc: ${addressList(headers.cc)}`)
  if (headers.bcc.length) lines.push(`Bcc: ${addressList(headers.bcc)}`)
  lines.push(`Subject: ${encodeWords(headers.subject)}`)
  if (headers.inReplyTo?.length) lines.push(`In-Reply-To: ${idList(headers.inReplyTo)}`)
  if (headers.references?.length) lines.push(`References: ${idList(headers.references)}`)
  if (headers.quotesEncrypted) lines.push(`${QUOTES_ENCRYPTED}: yes`)
  if (headers.sent) lines.push(`${SENT_MARKER}: 1`)
  return lines
}

export function buildSealedDraftMime(headers: DraftHeaders, body: MimeBody): Uint8Array {
  return encoder.encode(`${draftHeaderLines(headers).join(CRLF)}${CRLF}${innerEntity(body)}`)
}

function headEnd(bytes: Uint8Array): { head: number; body: number } | null {
  const limit = Math.min(bytes.length, MAX_HEAD_BYTES)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] !== 0x0a) continue
    if (bytes[i + 1] === 0x0a) return { head: i, body: i + 2 }
    if (bytes[i + 1] === 0x0d && bytes[i + 2] === 0x0a) return { head: i, body: i + 3 }
  }
  return null
}

export function wrapStoredMessage(headers: DraftHeaders, raw: Uint8Array): Uint8Array {
  const end = headEnd(raw)
  if (!end) throw new Error('The stored message could not be read.')
  const content = bytesToBinaryString(raw.subarray(0, end.head))
    .split(/\r?\n(?![ \t])/)
    .filter((field) => /^content-/i.test(field))
    .map((field) => `${field.trimEnd().replace(/\r?\n/g, CRLF)}${CRLF}`)
  if (!content.some((field) => /^content-type:/i.test(field))) content.push(`Content-Type: text/plain; charset=utf-8${CRLF}`)
  const head = new Uint8Array([
    ...encoder.encode(`${draftHeaderLines(headers).join(CRLF)}${CRLF}`),
    ...binaryStringToBytes(`${content.join('')}${CRLF}`),
  ])
  const out = new Uint8Array(head.length + raw.length - end.body)
  out.set(head)
  out.set(raw.subarray(end.body), head.length)
  return out
}

function formatDate(date: Date): string {
  return date.toUTCString().replace('GMT', '+0000')
}

export function buildOuterHeaders(headers: OuterHeaders, options: { includeBcc: boolean }): string[] {
  const lines = [`From: ${headers.from.name ? `${displayName(headers.from.name)} ` : ''}<${headers.from.email}>`]
  if (headers.to.length) lines.push(`To: ${addressList(headers.to)}`)
  if (headers.cc.length) lines.push(`Cc: ${addressList(headers.cc)}`)
  if (options.includeBcc && headers.bcc.length) lines.push(`Bcc: ${addressList(headers.bcc)}`)
  lines.push(`Subject: ${encodeWords(headers.subject)}`)
  lines.push(`Date: ${formatDate(headers.date)}`)
  lines.push(`Message-ID: <${headers.messageId}>`)
  if (headers.inReplyTo?.length) lines.push(`In-Reply-To: ${idList(headers.inReplyTo)}`)
  if (headers.references?.length) lines.push(`References: ${idList(headers.references)}`)
  lines.push('MIME-Version: 1.0')
  return lines
}

export function buildEncryptedMessage(headers: OuterHeaders, armored: string, options: { includeBcc: boolean }): string {
  const boundary = newBoundary()
  return [
    ...buildOuterHeaders(headers, options),
    `Content-Type: multipart/encrypted; protocol="application/pgp-encrypted"; boundary=${quoteParam(boundary)}`,
    '',
    'This is an OpenPGP/MIME encrypted message.',
    `--${boundary}`,
    'Content-Type: application/pgp-encrypted',
    'Content-Description: PGP/MIME version identification',
    '',
    'Version: 1',
    '',
    `--${boundary}`,
    'Content-Type: application/octet-stream; name="encrypted.asc"',
    'Content-Description: OpenPGP encrypted message',
    'Content-Disposition: inline; filename="encrypted.asc"',
    '',
    armored.replace(/\r?\n/g, CRLF).trimEnd(),
    '',
    `--${boundary}--`,
    '',
  ].join(CRLF)
}

interface ParsedHeaders {
  hasType: boolean
  type: string
  params: Record<string, string>
  encoding: string
  disposition: string
  dispositionParams: Record<string, string>
  contentId: string
}

function decodeRfc2231(value: string): string {
  const match = /^([^']*)'[^']*'(.*)$/.exec(value)
  if (!match) return value
  const bytes: number[] = []
  const raw = match[2]
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '%' && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 1, i + 3))) {
      bytes.push(parseInt(raw.slice(i + 1, i + 3), 16))
      i += 2
    } else {
      bytes.push(raw.charCodeAt(i) & 0xff)
    }
  }
  return decodeText(new Uint8Array(bytes), match[1] || 'utf-8')
}

function decodeEncodedWords(value: string): string {
  return value.replace(/=\?([^?]+)\?([bBqQ])\?([^?]*)\?=/g, (_whole, charset: string, kind: string, text: string) => {
    try {
      const bytes =
        kind.toUpperCase() === 'B'
          ? binaryStringToBytes(atob(text))
          : binaryStringToBytes(text.replace(/_/g, ' ').replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16))))
      return decodeText(bytes, charset)
    } catch {
      return text
    }
  })
}

function parseParams(segments: string[]): Record<string, string> {
  const params: Record<string, string> = {}
  for (const segment of segments) {
    const eq = segment.indexOf('=')
    if (eq <= 0) continue
    const key = segment.slice(0, eq).trim().toLowerCase()
    let value = segment.slice(eq + 1).trim()
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) value = value.slice(1, -1).replace(/\\(.)/g, '$1')
    if (key.endsWith('*')) params[key.slice(0, -1)] = decodeRfc2231(value)
    else if (!(key in params)) params[key] = decodeEncodedWords(value)
  }
  return params
}

function splitHeaderValue(value: string): string[] {
  const out: string[] = []
  let current = ''
  let quoted = false
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i]
    if (ch === '\\' && quoted && i + 1 < value.length) {
      current += ch + value[i + 1]
      i += 1
      continue
    }
    if (ch === '"') quoted = !quoted
    if (ch === ';' && !quoted) {
      out.push(current)
      current = ''
      continue
    }
    current += ch
  }
  out.push(current)
  return out
}

function headerText(block: string): string {
  const bytes = binaryStringToBytes(block)
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  } catch {
    return block
  }
}

function headerFields(block: string): Map<string, string> {
  const unfolded = headerText(block).replace(/\r?\n[ \t]+/g, ' ')
  const fields = new Map<string, string>()
  for (const line of unfolded.split(/\r?\n/)) {
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const name = line.slice(0, colon).trim().toLowerCase()
    if (!fields.has(name)) fields.set(name, line.slice(colon + 1).trim())
  }
  return fields
}

function parseHeaderBlock(block: string): ParsedHeaders {
  const fields = headerFields(block)
  const [typeRaw, ...typeParams] = splitHeaderValue(fields.get('content-type') ?? 'text/plain')
  const [dispRaw, ...dispParams] = splitHeaderValue(fields.get('content-disposition') ?? '')
  return {
    hasType: fields.has('content-type'),
    type: typeRaw.trim().toLowerCase() || 'text/plain',
    params: parseParams(typeParams),
    encoding: (fields.get('content-transfer-encoding') ?? '7bit').trim().toLowerCase(),
    disposition: dispRaw.trim().toLowerCase(),
    dispositionParams: parseParams(dispParams),
    contentId: contentId(fields.get('content-id')),
  }
}

function decodeText(bytes: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset.trim().toLowerCase() || 'utf-8').decode(bytes)
  } catch {
    return new TextDecoder('utf-8').decode(bytes)
  }
}

function decodeTransfer(body: string, encoding: string): Uint8Array {
  if (encoding === 'base64') {
    const clean = body.replace(/[^A-Za-z0-9+/=]/g, '')
    try {
      return binaryStringToBytes(atob(clean.slice(0, clean.length - (clean.length % 4))))
    } catch {
      return binaryStringToBytes(body)
    }
  }
  if (encoding === 'quoted-printable') {
    const decoded = body
      .replace(/=\r?\n/g, '')
      .replace(/=([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    return binaryStringToBytes(decoded)
  }
  return binaryStringToBytes(body)
}

function splitEntity(raw: string): { head: string; body: string } {
  const match = /\r?\n\r?\n/.exec(raw)
  if (!match) return { head: raw, body: '' }
  return { head: raw.slice(0, match.index), body: raw.slice(match.index + match[0].length) }
}

function splitMultipart(body: string, boundary: string): string[] | null {
  const delimiter = `--${boundary}`
  const lines = body.split(/\r?\n/)
  const parts: string[] = []
  let current: string[] | null = null
  let closed = false
  for (const line of lines) {
    const trimmed = line.replace(/[ \t]+$/, '')
    if (trimmed === `${delimiter}--`) {
      if (current) parts.push(current.join(CRLF))
      closed = true
      current = null
      break
    }
    if (trimmed === delimiter) {
      if (current) parts.push(current.join(CRLF))
      current = []
      if (parts.length >= MAX_MIME_PARTS) return parts
      continue
    }
    if (current) current.push(line)
  }
  if (!closed && current) parts.push(current.join(CRLF))
  return parts.length ? parts : null
}

export function shownSubject(subject: string): string {
  return subject === HIDDEN_SUBJECT ? 'Encrypted message' : subject || 'No subject'
}

function withoutRepeatedHeaders(text: string): string {
  const end = /^(?:[A-Za-z-]+:.*\n(?:[ \t].*\n)*)+\n/.exec(text)
  return end ? text.slice(end[0].length) : text
}

function withoutRepeatedHeadersHtml(html: string): string {
  return html.replace(REPEATED_HEADERS_HTML, '')
}

export function parseMime(bytes: Uint8Array): MimeBody {
  const result: MimeBody = { text: '', html: '', attachments: [] }
  let parts = 0
  let parsedAny = false
  let headersInside = false

  const walk = (raw: string, depth: number): void => {
    if (depth > MAX_MIME_DEPTH || parts >= MAX_MIME_PARTS) return
    parts += 1
    const { head, body } = splitEntity(raw)
    const headers = parseHeaderBlock(head)
    if (depth === 0 && !headers.hasType) return
    if (depth === 0 && (headers.params.hp === 'cipher' || headers.params.hp === 'clear')) {
      headersInside = headers.params.hp === 'cipher'
      const subject = headerFields(head).get('subject')
      if (subject !== undefined) result.protectedSubject = decodeEncodedWords(subject.replace(/\?=\s+=\?/g, '?==?'))
    }
    if (headers.type.startsWith('multipart/')) {
      const boundary = headers.params.boundary
      const children = boundary ? splitMultipart(body, boundary) : null
      if (!children) return
      parsedAny = true
      for (const child of children) walk(child, depth + 1)
      return
    }
    parsedAny = true
    const data = decodeTransfer(body, headers.encoding)
    const filename = headers.dispositionParams.filename ?? headers.params.name
    const isAttachment = headers.disposition === 'attachment' || (!headers.type.startsWith('text/') && headers.type !== 'application/pgp-signature')
    if (headers.type === 'application/pgp-signature' || headers.type === 'application/pgp-keys') return
    const repeatsHeaders = headersInside && headers.params['hp-legacy-display'] === '1'
    if (!isAttachment && headers.type === 'text/plain' && !result.text) {
      const text = decodeText(data, headers.params.charset ?? 'utf-8').replace(/\r\n?/g, '\n')
      result.text = repeatsHeaders ? withoutRepeatedHeaders(text) : text
      return
    }
    if (!isAttachment && headers.type === 'text/html' && !result.html) {
      const html = decodeText(data, headers.params.charset ?? 'utf-8')
      result.html = repeatsHeaders ? withoutRepeatedHeadersHtml(html) : html
      return
    }
    if (result.attachments.length >= MAX_MIME_PARTS) return
    result.attachments.push({ name: cleanAttachmentName(filename ?? 'attachment'), type: cleanMimeType(headers.type), bytes: data, ...(headers.contentId ? { contentId: headers.contentId } : {}) })
  }

  const raw = bytesToBinaryString(bytes)
  try {
    walk(raw, 0)
  } catch {
    parsedAny = false
  }
  if (!parsedAny) return { text: decodeText(bytes, 'utf-8'), html: '', attachments: [] }
  return result
}

function addressesOf(value: string | undefined): string[] {
  return (value ?? '')
    .split(',')
    .map((item) => item.trim().replace(/^<(.*)>$/, '$1').trim())
    .filter(Boolean)
}

function idsOf(value: string | undefined): string[] | undefined {
  const ids = Array.from((value ?? '').matchAll(/<([^<>\s]+)>/g), (match) => match[1])
  return ids.length ? ids : undefined
}

export function parseDraftHeaders(bytes: Uint8Array): DraftHeaders | null {
  const end = headEnd(bytes)
  const fields = headerFields(bytesToBinaryString(bytes.subarray(0, end ? end.head : MAX_HEAD_BYTES)))
  const from = addressesOf(fields.get('from'))
  if (fields.get(DRAFT_MARKER.toLowerCase()) !== '1' || from.length !== 1) return null
  return {
    from: from[0],
    to: addressesOf(fields.get('to')),
    cc: addressesOf(fields.get('cc')),
    bcc: addressesOf(fields.get('bcc')),
    subject: decodeEncodedWords((fields.get('subject') ?? '').replace(/\?=\s+=\?/g, '?==?')),
    inReplyTo: idsOf(fields.get('in-reply-to')),
    references: idsOf(fields.get('references')),
    quotesEncrypted: fields.get(QUOTES_ENCRYPTED.toLowerCase()) === 'yes',
    sent: fields.get(SENT_MARKER.toLowerCase()) === '1',
  }
}

export function parseSealedDraft(bytes: Uint8Array): SealedDraft | null {
  const headers = parseDraftHeaders(bytes)
  return headers ? { headers, body: parseMime(bytes) } : null
}
