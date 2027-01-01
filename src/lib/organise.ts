import type { MailMessage } from './types'

export const WAKE_PREFIX = 'wake_'
export const MAX_RECIPIENTS = 50
export const MAX_FOLDER_NAME = 100
const WAKE_PATTERN = /^wake_(\d{9,11})$/
const CONTROL = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u
const RESERVED_NAMES = new Set(['inbox', 'sent', 'sent items', 'drafts', 'trash', 'deleted items', 'junk', 'junk mail', 'spam', 'archive', 'snoozed'])

export interface ConversationRow {
  key: string
  latest: MailMessage
  ids: string[]
  count: number
  unread: number
  flagged: boolean
  hasAttachment: boolean
}

export function wakeKeyword(at: Date): string {
  return `${WAKE_PREFIX}${Math.floor(at.getTime() / 1000)}`
}

export function wakeTime(keywords: readonly string[] | undefined): number | null {
  let earliest: number | null = null
  for (const keyword of keywords ?? []) {
    const match = WAKE_PATTERN.exec(keyword)
    if (!match) continue
    const seconds = Number(match[1])
    if (!Number.isSafeInteger(seconds)) continue
    const at = seconds * 1000
    if (earliest === null || at < earliest) earliest = at
  }
  return earliest
}

export function wakeKeywords(keywords: readonly string[] | undefined): string[] {
  return (keywords ?? []).filter((keyword) => keyword.startsWith(WAKE_PREFIX))
}

export function dueToWake(messages: Iterable<MailMessage>, snoozedId: string, now: number): MailMessage[] {
  if (!snoozedId) return []
  const due: MailMessage[] = []
  for (const message of messages) {
    if (!message.mailboxIds?.includes(snoozedId)) continue
    const at = wakeTime(message.keywords)
    if (at !== null && at <= now) due.push(message)
  }
  return due
}

export function nextWakeTime(messages: Iterable<MailMessage>, snoozedId: string): number | null {
  if (!snoozedId) return null
  let earliest: number | null = null
  for (const message of messages) {
    if (!message.mailboxIds?.includes(snoozedId)) continue
    const at = wakeTime(message.keywords)
    if (at !== null && (earliest === null || at < earliest)) earliest = at
  }
  return earliest
}

export function rangeIds(order: readonly string[], anchor: string, target: string): string[] {
  const from = order.indexOf(anchor)
  const to = order.indexOf(target)
  if (to < 0) return []
  if (from < 0) return [target]
  const [start, end] = from <= to ? [from, to] : [to, from]
  return order.slice(start, end + 1)
}

export function chunks<T>(items: readonly T[], size: number): T[][] {
  const step = Math.max(1, Math.floor(size))
  const out: T[][] = []
  for (let i = 0; i < items.length; i += step) out.push(items.slice(i, i + step))
  return out
}

export function folderNameProblem(raw: string, siblings: readonly string[], current?: string): string | null {
  const name = raw.trim()
  if (!name) return 'Enter a folder name.'
  if (name.length > MAX_FOLDER_NAME) return `Use ${MAX_FOLDER_NAME} characters or fewer.`
  if (CONTROL.test(name) || name.includes('/')) return 'Use letters, numbers and spaces.'
  const lower = name.toLowerCase()
  if (RESERVED_NAMES.has(lower)) return 'That name is used by a system folder.'
  if (siblings.some((sibling) => sibling.trim().toLowerCase() === lower && sibling !== current)) return 'A folder with that name already exists.'
  return null
}

export function junkChange(
  message: Pick<MailMessage, 'mailboxIds'>,
  toJunk: boolean,
  ids: { inbox: string; junk: string },
): { mailboxIds: string[]; add: string; remove: string } | null {
  const target = toJunk ? ids.junk : ids.inbox
  if (!target) return null
  return { mailboxIds: [target], add: toJunk ? '$junk' : '$notjunk', remove: toJunk ? '$notjunk' : '$junk' }
}

function normal(address: string): string {
  return address.trim().toLowerCase()
}

export function replyAllRecipients(
  message: Pick<MailMessage, 'from' | 'to' | 'cc'>,
  own: readonly string[],
): { to: string[]; cc: string[]; dropped: number } {
  const mine = new Set(own.map(normal))
  const seen = new Set<string>()
  const take = (address: string): string | null => {
    const key = normal(address)
    if (!key || mine.has(key) || seen.has(key)) return null
    seen.add(key)
    return address.trim()
  }
  const fromMe = mine.has(normal(message.from.email))
  const toSource = fromMe ? message.to.map((item) => item.email) : [message.from.email, ...message.to.map((item) => item.email)]
  const to = toSource.map(take).filter((item): item is string => Boolean(item))
  const cc = (message.cc ?? []).map((item) => take(item.email)).filter((item): item is string => Boolean(item))
  const total = to.length + cc.length
  if (total <= MAX_RECIPIENTS) return { to, cc, dropped: 0 }
  const keptTo = to.slice(0, MAX_RECIPIENTS)
  const keptCc = cc.slice(0, Math.max(0, MAX_RECIPIENTS - keptTo.length))
  return { to: keptTo, cc: keptCc, dropped: total - keptTo.length - keptCc.length }
}

function timeOf(message: MailMessage): number {
  const value = Date.parse(message.receivedAt)
  return Number.isFinite(value) ? value : 0
}

export function hasFiles(message: MailMessage): boolean {
  const files = [...(message.attachments ?? []), ...(message.decryptedAttachments ?? [])]
  return Boolean(message.hasAttachment) || files.some((file) => !file.contentId || (file.type && !file.type.startsWith('image/')))
}

export function messageRow(message: MailMessage): ConversationRow {
  return {
    key: `m:${message.id}`,
    latest: message,
    ids: [message.id],
    count: 1,
    unread: message.unread ? 1 : 0,
    flagged: message.keywords?.includes('$flagged') ?? false,
    hasAttachment: hasFiles(message),
  }
}

export function conversationRows(
  messages: readonly MailMessage[],
  folderId: string,
  hidden: { trash: string; junk: string },
): ConversationRow[] {
  const setsAside = (box: string): boolean => box === hidden.trash || box === hidden.junk
  const visible = (message: MailMessage): boolean => {
    const here = message.mailboxIds?.includes(folderId) ?? false
    if (here && setsAside(folderId)) return true
    return (here || message.mailbox !== 'drafts') && !message.mailboxIds?.some(setsAside)
  }
  const groups = new Map<string, MailMessage[]>()
  const inFolder = new Set<string>()
  for (const message of messages) {
    const key = message.threadId ? `t:${message.threadId}` : `m:${message.id}`
    if (message.mailboxIds?.includes(folderId)) inFolder.add(key)
    if (!visible(message)) continue
    const list = groups.get(key)
    if (list) list.push(message)
    else groups.set(key, [message])
  }
  const rows: ConversationRow[] = []
  for (const key of inFolder) {
    const list = (groups.get(key) ?? []).sort((a, b) => timeOf(b) - timeOf(a) || (a.id < b.id ? -1 : 1))
    const latest = list.find((message) => message.mailboxIds?.includes(folderId))
    if (!latest) continue
    rows.push({
      key,
      latest,
      ids: list.map((message) => message.id),
      count: list.length,
      unread: list.filter((message) => message.unread).length,
      flagged: list.some((message) => message.keywords?.includes('$flagged')),
      hasAttachment: list.some(hasFiles),
    })
  }
  return rows.sort((a, b) => timeOf(b.latest) - timeOf(a.latest) || (a.key < b.key ? -1 : 1))
}

export type MailFilter = 'all' | 'unread' | 'starred' | 'files'

export function passesFilter(row: ConversationRow, filter: MailFilter): boolean {
  if (filter === 'unread') return row.unread > 0
  if (filter === 'starred') return row.flagged
  if (filter === 'files') return row.hasAttachment
  return true
}

export function isTypingTarget(target: EventTarget | null): boolean {
  if (!target || typeof (target as Element).closest !== 'function') return false
  const element = target as HTMLElement
  if (element.isContentEditable) return true
  if (element.matches('input.row-check')) return false
  return Boolean(element.closest('input, textarea, select, [contenteditable=""], [contenteditable="true"], dialog, [role="dialog"], [role="alertdialog"], [role="menu"], [data-composer]'))
}

export type Shortcut =
  | 'next'
  | 'previous'
  | 'open'
  | 'archive'
  | 'delete'
  | 'reply'
  | 'replyAll'
  | 'forward'
  | 'star'
  | 'toggleRead'
  | 'spam'
  | 'select'
  | 'compose'
  | 'search'
  | 'help'

const KEYS: Record<string, Shortcut> = {
  j: 'next',
  k: 'previous',
  o: 'open',
  Enter: 'open',
  e: 'archive',
  '#': 'delete',
  Delete: 'delete',
  r: 'reply',
  a: 'replyAll',
  f: 'forward',
  s: 'star',
  u: 'toggleRead',
  '!': 'spam',
  x: 'select',
  c: 'compose',
  '/': 'search',
  '?': 'help',
}

export function shortcutFor(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'metaKey' | 'altKey' | 'target' | 'isComposing' | 'defaultPrevented'>, dialogOpen: boolean): Shortcut | null {
  if (event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.altKey) return null
  if (dialogOpen || isTypingTarget(event.target)) return null
  if (event.key === 'Enter' && event.target instanceof Element && event.target.closest('button, a[href], input, summary')) return null
  return KEYS[event.key] ?? null
}

export function snoozeChoices(now: Date): Array<{ label: string; at: Date }> {
  const later = new Date(now.getFullYear(), now.getMonth(), now.getDate(), now.getHours() + 3)
  const tomorrow = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1, 8)
  const nextWeek = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ((8 - now.getDay()) % 7 || 7), 8)
  const sameDay = later.getDate() === now.getDate() && later.getMonth() === now.getMonth()
  return [
    ...(sameDay ? [{ label: 'Later today', at: later }] : []),
    { label: 'Tomorrow', at: tomorrow },
    { label: 'Next week', at: nextWeek },
  ]
}

export function snoozeLabel(at: Date): string {
  return at.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
}
