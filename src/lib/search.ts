import type { StoreChange } from './mailStore'
import { hasFiles } from './organise'
import type { MailMessage } from './types'

export const MAX_QUERY_CHARS = 500
export const MAX_TERMS = 32
export const MAX_WORDS = 64
export const DATE_ERROR = 'Use dates like 2026-12-31.'

export type SearchField = 'text' | 'from' | 'to' | 'subject'

export interface SearchTerm {
  field: SearchField
  words: string[]
  phrase: boolean
  negate: boolean
}

export interface ParsedQuery {
  terms: SearchTerm[]
  folders: Array<{ value: string; negate: boolean }>
  hasAttachment: boolean | null
  before: number | null
  after: number | null
  error: string | null
  empty: boolean
  impossible: boolean
}

export interface SearchFolder {
  id: string
  name: string
  role?: string | null
}

const FIELD_OPERATORS: Record<string, SearchField> = { from: 'from', to: 'to', subject: 'subject' }
const ROLE_ALIASES: Record<string, string> = { spam: 'junk', bin: 'trash', deleted: 'trash' }
const WORD_SPLIT = /[^\p{L}\p{N}]+/u
const DATE_PATTERN = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})$/

export function fold(text: string): string {
  return text.normalize('NFKD').replace(/\p{M}+/gu, '').toLowerCase()
}

export function words(text: string): string[] {
  return fold(text)
    .split(WORD_SPLIT)
    .filter((word) => word.length > 0)
}

function readToken(query: string, start: number): { raw: string; quoted: boolean; end: number } {
  let index = start
  let raw = ''
  let quoted = false
  while (index < query.length && !/\s/.test(query[index])) {
    if (query[index] === '"') {
      quoted = true
      const close = query.indexOf('"', index + 1)
      const stop = close < 0 ? query.length : close
      raw += query.slice(index + 1, stop)
      index = close < 0 ? query.length : close + 1
      continue
    }
    raw += query[index]
    index += 1
  }
  return { raw, quoted, end: index }
}

function localDay(value: string): number | null {
  const match = DATE_PATTERN.exec(value)
  if (!match) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date.getTime()
}

export function parseQuery(input: string): ParsedQuery {
  const query = input.slice(0, MAX_QUERY_CHARS)
  const parsed: ParsedQuery = { terms: [], folders: [], hasAttachment: null, before: null, after: null, error: null, empty: true, impossible: false }
  let index = 0
  let count = 0
  while (index < query.length && count < MAX_TERMS) {
    if (/\s/.test(query[index])) {
      index += 1
      continue
    }
    let negate = false
    if (query[index] === '-' && index + 1 < query.length && !/\s/.test(query[index + 1])) {
      negate = true
      index += 1
    }
    let field: SearchField = 'text'
    let operator = ''
    const colon = query.slice(index).match(/^([A-Za-z]+):(?=\S)/)
    if (colon) {
      operator = colon[1].toLowerCase()
      index += colon[0].length
    }
    const token = readToken(query, index)
    index = token.end
    count += 1
    const value = token.raw
    const phrase = token.quoted
    if (operator in FIELD_OPERATORS) field = FIELD_OPERATORS[operator]
    else if (operator === 'has' && /^attachments?$/i.test(value)) {
      parsed.hasAttachment = !negate
      parsed.empty = false
      continue
    } else if (operator === 'in') {
      const folder = fold(value).trim()
      if (!folder) continue
      parsed.folders.push({ value: folder, negate })
      parsed.empty = false
      continue
    } else if (operator === 'before' || operator === 'after') {
      const day = localDay(value)
      if (day === null) {
        parsed.error = DATE_ERROR
        continue
      }
      if (operator === 'before') parsed.before = day
      else parsed.after = day
      parsed.empty = false
      continue
    } else if (operator) {
      const text = `${operator}:${value}`
      pushTerm(parsed, 'text', text, negate, phrase)
      continue
    }
    pushTerm(parsed, field, value, negate, phrase)
  }
  if (parsed.empty && !parsed.error && query.trim()) parsed.impossible = true
  return parsed
}

function pushTerm(parsed: ParsedQuery, field: SearchField, value: string, negate: boolean, phrase: boolean): void {
  const used = parsed.terms.reduce((total, term) => total + term.words.length, 0)
  const parts = words(value).slice(0, Math.max(0, MAX_WORDS - used))
  if (!parts.length) return
  parsed.terms.push({ field, words: parts, phrase: phrase && parts.length > 1, negate })
  parsed.empty = false
}

export function hasTextTerms(query: ParsedQuery): boolean {
  return query.terms.some((term) => !term.negate && (term.field === 'text' || term.field === 'subject'))
}

interface Entry {
  from: string
  to: string
  subject: string
  text: string
  tokens: string[]
  readableBody: boolean
}

function addressText(items: Array<{ name: string; email: string }> | undefined): string {
  return (items ?? []).map((item) => `${item.name} ${item.email}`).join(' ')
}

export function bodyIsReadable(message: MailMessage): boolean {
  return message.security.decrypted
}

function joined(text: string): string {
  return ` ${words(text).join(' ')} `
}

function entryFor(message: MailMessage): Entry {
  const from = joined(`${message.from.name} ${message.from.email}`)
  const to = joined([addressText(message.to), addressText(message.cc), addressText(message.bcc)].join(' '))
  const subject = joined(message.subject)
  const readableBody = bodyIsReadable(message)
  const attachments = (message.attachments ?? []).map((item) => item.name).join(' ')
  const body = readableBody ? `${message.preview} ${message.textBody}` : ''
  const text = `${from}${to}${subject}${joined(`${attachments} ${body}`)}`
  return { from, to, subject, text, tokens: [...new Set(text.split(' ').filter(Boolean))], readableBody }
}

export interface SearchOutcome {
  ids: Set<string>
  unreadableBodies: number
}

export class MailSearchIndex {
  private entries = new Map<string, Entry>()
  private postings = new Map<string, Set<string>>()
  private pending = new Set<string>()
  private lookup: ((id: string) => MailMessage | undefined) | null = null

  get size(): number {
    this.flush()
    return this.entries.size
  }

  update(message: MailMessage): void {
    this.remove(message.id)
    const entry = entryFor(message)
    this.entries.set(message.id, entry)
    for (const token of entry.tokens) {
      let ids = this.postings.get(token)
      if (!ids) {
        ids = new Set()
        this.postings.set(token, ids)
      }
      ids.add(message.id)
    }
  }

  remove(id: string): void {
    const entry = this.entries.get(id)
    if (!entry) return
    this.entries.delete(id)
    for (const token of entry.tokens) {
      const ids = this.postings.get(token)
      if (!ids) continue
      ids.delete(id)
      if (!ids.size) this.postings.delete(token)
    }
  }

  apply(change: StoreChange, lookup: (id: string) => MailMessage | undefined): void {
    this.lookup = lookup
    for (const id of change.removed) {
      this.remove(id)
      this.pending.delete(id)
    }
    for (const id of change.upserted) {
      this.remove(id)
      this.pending.add(id)
    }
  }

  private flush(): void {
    if (!this.pending.size) return
    const lookup = this.lookup
    for (const id of this.pending) {
      const message = lookup?.(id)
      if (message) this.update(message)
      else this.remove(id)
    }
    this.pending.clear()
  }

  private candidates(term: SearchTerm): Set<string> | null {
    let result: Set<string> | null = null
    for (const word of term.words) {
      const found = new Set<string>()
      for (const [token, ids] of this.postings) {
        if (!token.includes(word)) continue
        for (const id of ids) if (!result || result.has(id)) found.add(id)
      }
      result = found
      if (!result.size) break
    }
    return result
  }

  private matches(entry: Entry, term: SearchTerm): boolean {
    const haystack = term.field === 'text' ? entry.text : entry[term.field]
    if (term.phrase) return haystack.includes(term.words.join(' '))
    return term.words.every((word) => haystack.includes(word))
  }

  search(query: ParsedQuery, accept: (id: string) => boolean): SearchOutcome {
    if (query.impossible) return { ids: new Set(), unreadableBodies: 0 }
    this.flush()
    const positive = query.terms.filter((term) => !term.negate)
    let pool: Iterable<string> = this.entries.keys()
    if (positive.length) {
      const ordered = positive.map((term) => ({ term, ids: this.candidates(term) ?? new Set<string>() })).sort((a, b) => a.ids.size - b.ids.size)
      pool = ordered[0].ids
    }
    const ids = new Set<string>()
    let unreadableBodies = 0
    for (const id of pool) {
      const entry = this.entries.get(id)
      if (!entry || !accept(id)) continue
      if (!query.terms.every((term) => this.matches(entry, term) !== term.negate)) continue
      ids.add(id)
    }
    if (hasTextTerms(query)) {
      for (const [id, entry] of this.entries) if (!entry.readableBody && accept(id)) unreadableBodies += 1
    }
    return { ids, unreadableBodies }
  }
}

export function folderMatcher(query: ParsedQuery, folders: readonly SearchFolder[], hidden: readonly string[]): (message: MailMessage) => boolean {
  const resolve = (value: string): string[] | 'any' => {
    if (value === 'anywhere' || value === 'all') return 'any'
    const role = ROLE_ALIASES[value] ?? value
    const byRole = folders.filter((folder) => folder.role === role)
    if (byRole.length) return byRole.map((folder) => folder.id)
    const exact = folders.filter((folder) => fold(folder.name) === value)
    if (exact.length) return exact.map((folder) => folder.id)
    return folders.filter((folder) => fold(folder.name).startsWith(value)).map((folder) => folder.id)
  }
  const include: Array<string[] | 'any'> = []
  const exclude: string[] = []
  for (const folder of query.folders) {
    const ids = resolve(folder.value)
    if (folder.negate) {
      if (ids !== 'any') exclude.push(...ids)
    } else include.push(ids)
  }
  const anywhere = include.includes('any')
  const wanted = include.filter((ids): ids is string[] => ids !== 'any')
  const hiddenSet = new Set(hidden.filter(Boolean))
  const hideFolders = !anywhere && !wanted.length
  return (message) => {
    const boxes = message.mailboxIds ?? []
    if (boxes.some((box) => exclude.includes(box))) return false
    if (!wanted.every((ids) => boxes.some((box) => ids.includes(box)))) return false
    if (hideFolders && boxes.some((box) => hiddenSet.has(box))) return false
    return true
  }
}

export function messageMatches(query: ParsedQuery, message: MailMessage): boolean {
  if (query.hasAttachment !== null && hasFiles(message) !== query.hasAttachment) return false
  const time = Date.parse(message.receivedAt)
  if (query.before !== null && !(time < query.before)) return false
  if (query.after !== null && !(time >= query.after)) return false
  return true
}
