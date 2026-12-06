import type { MailMessage } from './types'

function sanitizeHeaderValue(value: string): string {
  let out = ''
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) {
      out += ' '
    } else {
      out += value[i]
    }
  }
  return out.replace(/\s+/g, ' ').trim()
}

function sanitizeAddressEmail(email: string): string {
  return sanitizeHeaderValue(email).replace(/[\s<>,"\\();]/g, '')
}

function sanitizeMessageId(id: string): string {
  const clean = id.replace(/[^a-zA-Z0-9._-]/g, '')
  return clean || 'message'
}

function formatAddress(name: string, email: string): string {
  const cleanEmail = sanitizeAddressEmail(email) || 'unknown@invalid'
  const cleanName = sanitizeHeaderValue(name).replace(/["\\]/g, '')
  return cleanName ? `"${cleanName}" <${cleanEmail}>` : `<${cleanEmail}>`
}

function formatRfc5322Date(raw: string): string {
  const parsed = new Date(raw)
  return Number.isNaN(parsed.getTime()) ? new Date(0).toUTCString() : parsed.toUTCString()
}

function formatMboxCtime(raw: string): string {
  const parsed = new Date(raw)
  const d = Number.isNaN(parsed.getTime()) ? new Date(0) : parsed
  const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
  const pad2 = (n: number): string => String(n).padStart(2, '0')
  const dom = String(d.getUTCDate()).padStart(2, ' ')
  return `${days[d.getUTCDay()]} ${months[d.getUTCMonth()]} ${dom} ${pad2(d.getUTCHours())}:${pad2(d.getUTCMinutes())}:${pad2(d.getUTCSeconds())} ${d.getUTCFullYear()}`
}

export function exportMessageToEml(msg: MailMessage): string {
  const toHeader = msg.to.map((r) => formatAddress(r.name, r.email)).join(', ')
  const body = (msg.pgpArmor ?? msg.textBody).replace(/\r\n|\r|\n/g, '\r\n')
  const headers = [
    `From: ${formatAddress(msg.from.name, msg.from.email)}`,
    `To: ${toHeader}`,
    `Subject: ${sanitizeHeaderValue(msg.subject)}`,
    `Date: ${formatRfc5322Date(msg.receivedAt)}`,
    `Message-ID: <${sanitizeMessageId(msg.id)}@sesame-mail.invalid>`,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
  ]
  return `${headers.join('\r\n')}\r\n\r\n${body}\r\n`
}

export function exportMessagesToMbox(messages: MailMessage[]): string {
  const chunks: string[] = []
  for (const msg of messages) {
    const sender = sanitizeAddressEmail(msg.from.email) || 'MAILER-DAEMON'
    const raw = exportMessageToEml(msg)
    const escaped = raw
      .split(/\r\n|\r|\n/)
      .map((line) => (/^>*From /.test(line) ? `>${line}` : line))
      .join('\n')
    chunks.push(`From ${sender} ${formatMboxCtime(msg.receivedAt)}\n${escaped}\n`)
  }
  return chunks.join('\n')
}

export function safeExportFilename(subject: string, ext: 'eml' | 'mbox'): string {
  const slug = subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return `${slug || 'message'}.${ext}`
}
