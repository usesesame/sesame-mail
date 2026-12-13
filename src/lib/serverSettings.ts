export const MAX_VACATION_SUBJECT = 200
export const MAX_VACATION_TEXT = 4000
export const MAX_RULE_VALUE = 200
export const MAX_RULES = 100
export const MAX_BLOCKED_SENDERS = 1024
export const MANAGED_SCRIPT = 'managed'

const LINE_UNSAFE = /[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u
const TEXT_UNSAFE = /(?![\n\t])[\p{Cc}\p{Zl}\p{Zp}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u
const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/
const EMAIL_PATTERN = /^[a-z0-9.!#$%&*+/=?^_`{|}~-]+@([a-z0-9-]+\.)+[a-z0-9-]+$/
const DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/

export const DATE_FORMAT_ERROR = 'Use dates like 2026-12-31.'
export const BLOCK_ENTRY_ERROR = 'Enter an address like name@example.org or a domain like example.org.'

export interface VacationInput {
  enabled: boolean
  subject: string
  text: string
  from: string
  to: string
}

export interface VacationPatch {
  isEnabled: boolean
  subject: string | null
  textBody: string | null
  htmlBody: null
  fromDate: string | null
  toDate: string | null
}

export interface VacationState {
  isEnabled?: unknown
  subject?: unknown
  textBody?: unknown
  fromDate?: unknown
  toDate?: unknown
}

function localDay(value: string): Date | null {
  const match = DAY_PATTERN.exec(value)
  if (!match) return null
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])]
  const date = new Date(year, month - 1, day)
  if (date.getFullYear() !== year || date.getMonth() !== month - 1 || date.getDate() !== day) return null
  return date
}

function utcDate(date: Date): string {
  return date.toISOString().replace(/\.\d{3}Z$/, 'Z')
}

function dayText(date: Date): string {
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export function cleanVacation(input: VacationInput): VacationPatch {
  const subject = input.subject.trim()
  if (LINE_UNSAFE.test(subject)) throw new Error('The subject contains characters that cannot be sent.')
  if (subject.length > MAX_VACATION_SUBJECT) throw new Error(`Use up to ${MAX_VACATION_SUBJECT} characters for the subject.`)
  const text = input.text.replace(/\r\n?/g, '\n').replace(/\s+$/, '')
  if (TEXT_UNSAFE.test(text)) throw new Error('The reply contains characters that cannot be sent.')
  if (text.length > MAX_VACATION_TEXT) throw new Error(`Use up to ${MAX_VACATION_TEXT} characters for the reply.`)
  if (input.enabled && !text.trim()) throw new Error('Write the reply people get.')
  const from = input.from.trim() ? localDay(input.from.trim()) : null
  const to = input.to.trim() ? localDay(input.to.trim()) : null
  if ((input.from.trim() && !from) || (input.to.trim() && !to)) throw new Error(DATE_FORMAT_ERROR)
  if (from && to && to.getTime() < from.getTime()) throw new Error('The last day is before the first day.')
  const end = to ? new Date(to.getFullYear(), to.getMonth(), to.getDate() + 1) : null
  return {
    isEnabled: input.enabled,
    subject: subject || null,
    textBody: text || null,
    htmlBody: null,
    fromDate: from ? utcDate(from) : null,
    toDate: end ? utcDate(end) : null,
  }
}

export function vacationInput(state: VacationState | null): VacationInput {
  const time = (value: unknown, back: number): string => {
    if (typeof value !== 'string') return ''
    const parsed = Date.parse(value)
    return Number.isFinite(parsed) ? dayText(new Date(parsed - back)) : ''
  }
  return {
    enabled: state?.isEnabled === true,
    subject: typeof state?.subject === 'string' ? state.subject : '',
    text: typeof state?.textBody === 'string' ? state.textBody : '',
    from: time(state?.fromDate, 0),
    to: time(state?.toDate, 1),
  }
}

export type RuleField = 'from' | 'to' | 'subject'
export type RuleMatch = 'contains' | 'is'
export type RuleAction = { kind: 'move'; folderId: string } | { kind: 'read' } | { kind: 'star' }

export interface RuleInput {
  field: RuleField
  match: RuleMatch
  value: string
  action: RuleAction
}

export interface MailRuleJson {
  name: string
  isEnabled: boolean
  position: number
  conditions: { matchAll: Record<string, { '@type': string; operator: RuleMatch; values: Record<string, true> }> }
  actions: { moveTo?: Record<string, true>; addKeywords?: Record<string, true> }
}

export interface SimpleRule extends RuleInput {
  id: string
  enabled: boolean
}

export interface OtherRule {
  id: string
  enabled: boolean
  name: string
}

export type ServerRule = { simple: SimpleRule } | { other: OtherRule }

const FIELD_TYPES: Record<RuleField, string> = { from: 'From', to: 'To', subject: 'Subject' }
const FIELD_LABELS: Record<RuleField, string> = { from: 'From', to: 'To', subject: 'Subject' }
const KEYWORD_ACTIONS: Record<string, RuleAction['kind']> = { $seen: 'read', $flagged: 'star' }

export function ruleToServer(input: RuleInput, position: number, folderIds: readonly string[]): MailRuleJson {
  const value = input.value.trim()
  if (!value) throw new Error('Enter what to match.')
  if (LINE_UNSAFE.test(value)) throw new Error('The text to match contains characters that cannot be used.')
  if (value.length > MAX_RULE_VALUE) throw new Error(`Use up to ${MAX_RULE_VALUE} characters.`)
  if (!(input.field in FIELD_TYPES) || (input.match !== 'contains' && input.match !== 'is')) throw new Error('Choose what to match.')
  let actions: MailRuleJson['actions']
  if (input.action.kind === 'move') {
    if (!folderIds.includes(input.action.folderId)) throw new Error('Choose a folder.')
    actions = { moveTo: { [input.action.folderId]: true } }
  } else if (input.action.kind === 'read') {
    actions = { addKeywords: { $seen: true } }
  } else if (input.action.kind === 'star') {
    actions = { addKeywords: { $flagged: true } }
  } else {
    throw new Error('Choose what happens.')
  }
  return {
    name: `${FIELD_LABELS[input.field]} ${input.match} ${value}`.slice(0, 100),
    isEnabled: true,
    position,
    conditions: { matchAll: { '0': { '@type': FIELD_TYPES[input.field], operator: input.match, values: { [value]: true } } } },
    actions,
  }
}

function keys(value: unknown): string[] {
  return value && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value as object).filter((key) => (value as Record<string, unknown>)[key] === true) : []
}

function nonEmpty(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false
  if (typeof value === 'object') return Object.keys(value as object).length > 0
  return true
}

export function ruleFromServer(raw: unknown): ServerRule | null {
  if (!raw || typeof raw !== 'object') return null
  const record = raw as Record<string, unknown>
  if (typeof record.id !== 'string' || !record.id) return null
  const enabled = record.isEnabled !== false
  const name = typeof record.name === 'string' && !LINE_UNSAFE.test(record.name) ? record.name.slice(0, 100) : 'Rule'
  const other: ServerRule = { other: { id: record.id, enabled, name } }
  const conditions = (record.conditions ?? {}) as Record<string, unknown>
  const all = conditions.matchAll && typeof conditions.matchAll === 'object' ? Object.values(conditions.matchAll as object) : []
  if (all.length !== 1 || nonEmpty(conditions.matchAny) || nonEmpty(conditions.matchNone)) return other
  const condition = all[0] as Record<string, unknown>
  const field = (Object.keys(FIELD_TYPES) as RuleField[]).find((key) => FIELD_TYPES[key] === condition?.['@type'])
  const values = keys(condition?.values)
  if (!field || (condition.operator !== 'contains' && condition.operator !== 'is') || values.length !== 1) return other
  const actions = (record.actions ?? {}) as Record<string, unknown>
  const moves = keys(actions.moveTo)
  const added = keys(actions.addKeywords)
  const extra = ['removeKeywords', 'copyTo', 'redirect', 'reply', 'reject', 'setImportance', 'discard', 'clearKeywords', 'stopProcessing'].some((key) => nonEmpty(actions[key]))
  let action: RuleAction | null = null
  if (!extra && moves.length === 1 && !added.length) action = { kind: 'move', folderId: moves[0] }
  else if (!extra && !moves.length && added.length === 1 && KEYWORD_ACTIONS[added[0]]) action = { kind: KEYWORD_ACTIONS[added[0]] } as RuleAction
  if (!action) return other
  return { simple: { id: record.id, enabled, field, match: condition.operator, value: values[0], action } }
}

export function describeRule(rule: RuleInput, folderName: (id: string) => string): { when: string; then: string } {
  const when = `${FIELD_LABELS[rule.field]} ${rule.match === 'is' ? 'is' : 'contains'} ${rule.value}`
  const then = rule.action.kind === 'move' ? `Move to ${folderName(rule.action.folderId)}` : rule.action.kind === 'read' ? 'Mark as read' : 'Star'
  return { when, then }
}

export function cleanBlockEntry(raw: string): string {
  const value = raw.trim().replace(/^<|>$/g, '').toLowerCase()
  if (!value || LINE_UNSAFE.test(value)) throw new Error(BLOCK_ENTRY_ERROR)
  if (value.startsWith('@')) {
    const domain = value.slice(1)
    if (!DOMAIN_PATTERN.test(domain)) throw new Error(BLOCK_ENTRY_ERROR)
    return `@${domain}`
  }
  if (value.includes('@')) {
    if (value.length > 254 || !EMAIL_PATTERN.test(value) || !DOMAIN_PATTERN.test(value.slice(value.lastIndexOf('@') + 1))) throw new Error(BLOCK_ENTRY_ERROR)
    return value
  }
  if (!DOMAIN_PATTERN.test(value)) throw new Error(BLOCK_ENTRY_ERROR)
  return `@${value}`
}

export function blockedLabel(entry: string): string {
  return entry.startsWith('@') ? `Everyone at ${entry.slice(1)}` : entry
}

export function blockedNotice(entry: string): string {
  return `Mail from ${entry.startsWith('@') ? entry.slice(1) : entry} now goes to Junk.`
}

export function foreignActiveScript(scripts: readonly unknown[]): string | null {
  const active = scripts.find((item) => Boolean(item) && typeof item === 'object' && (item as Record<string, unknown>).isActive === true) as Record<string, unknown> | undefined
  if (!active || active.name === MANAGED_SCRIPT) return null
  return typeof active.name === 'string' && active.name.trim() && !LINE_UNSAFE.test(active.name) ? active.name.slice(0, 64) : 'another app'
}
