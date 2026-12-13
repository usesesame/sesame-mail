import { cleanLine } from './smartText'
import type { LocalParseResult, ParserField } from './types'

export const MAX_CALENDAR_BYTES = 64 * 1024
const MAX_LINES = 2000
const MAX_PROPS = 200

interface Property {
  name: string
  params: Map<string, string>
  value: string
}

function split(line: string): Property | null {
  let quoted = false
  let colon = -1
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]
    if (ch === '"') quoted = !quoted
    else if (ch === ':' && !quoted) {
      colon = i
      break
    }
  }
  if (colon <= 0) return null
  const [rawName, ...rawParams] = line.slice(0, colon).split(';').slice(0, 16)
  const params = new Map<string, string>()
  for (const param of rawParams) {
    const eq = param.indexOf('=')
    if (eq > 0) params.set(param.slice(0, eq).trim().toUpperCase(), param.slice(eq + 1).replace(/^"|"$/g, ''))
  }
  return { name: rawName.trim().toUpperCase(), params, value: line.slice(colon + 1) }
}

function unescape(value: string): string {
  return value.replace(/\\([nN,;\\])/g, (_whole, ch: string) => (ch === 'n' || ch === 'N' ? ' ' : ch))
}

function formatTime(property: Property | undefined): string {
  if (!property) return ''
  const value = property.value.trim()
  const date = /^(\d{4})(\d{2})(\d{2})$/.exec(value)
  if (date) {
    const parsed = new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]))
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleDateString(undefined, { dateStyle: 'medium' })
  }
  const stamp = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(value)
  if (!stamp) return cleanLine(value, 40)
  const [, y, mo, d, h, mi, s, zulu] = stamp
  if (zulu) {
    const parsed = new Date(Date.UTC(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s)))
    return Number.isNaN(parsed.getTime()) ? '' : parsed.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  }
  const local = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s))
  if (Number.isNaN(local.getTime())) return ''
  const zone = cleanLine(property.params.get('TZID') ?? '', 40)
  const shown = local.toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })
  return zone ? `${shown} ${zone}` : shown
}

export function calendarCard(source: string): LocalParseResult | null {
  if (source.length > MAX_CALENDAR_BYTES) return null
  const lines: string[] = []
  for (const raw of source.split(/\r?\n/, MAX_LINES + 1)) {
    if ((raw.startsWith(' ') || raw.startsWith('\t')) && lines.length) lines[lines.length - 1] += raw.slice(1)
    else lines.push(raw)
  }
  if (lines.length > MAX_LINES || !/^BEGIN:VCALENDAR$/i.test(lines[0]?.trim() ?? '')) return null
  let method = ''
  let inEvent = false
  let depth = 0
  const event = new Map<string, Property>()
  let props = 0
  for (const line of lines) {
    const property = split(line)
    if (!property) continue
    if (property.name === 'BEGIN') {
      const component = property.value.trim().toUpperCase()
      if (component === 'VEVENT' && !inEvent && event.size === 0) inEvent = true
      else if (inEvent) depth += 1
      continue
    }
    if (property.name === 'END') {
      if (inEvent && depth > 0) depth -= 1
      else if (inEvent && property.value.trim().toUpperCase() === 'VEVENT') break
      continue
    }
    if (!inEvent && property.name === 'METHOD') method = property.value.trim().toUpperCase()
    if (inEvent && depth === 0 && !event.has(property.name)) {
      event.set(property.name, property)
      props += 1
      if (props >= MAX_PROPS) break
    }
  }
  const summary = cleanLine(unescape(event.get('SUMMARY')?.value ?? ''), 120)
  const start = formatTime(event.get('DTSTART'))
  if (!summary && !start) return null
  const organizer = (event.get('ORGANIZER')?.value ?? '').replace(/^mailto:/i, '')
  const fields: ParserField[] = []
  if (summary) fields.push({ label: 'Event', value: summary })
  if (start) fields.push({ label: 'When', value: start })
  const end = formatTime(event.get('DTEND'))
  if (end) fields.push({ label: 'Ends', value: end })
  const location = cleanLine(unescape(event.get('LOCATION')?.value ?? ''), 120)
  if (location) fields.push({ label: 'Where', value: location })
  const organizerEmail = cleanLine(organizer, 120)
  if (/^[^\s@]+@[^\s@]+$/.test(organizerEmail)) fields.push({ label: 'Organizer', value: organizerEmail })
  const cancelled = method === 'CANCEL' || /^CANCELLED$/i.test(event.get('STATUS')?.value.trim() ?? '')
  return { kind: 'event', title: cancelled ? 'Event cancelled' : method === 'REQUEST' ? 'Invitation' : 'Event', fields }
}
