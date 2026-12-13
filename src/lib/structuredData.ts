import { cleanLine } from './smartText'
import type { LocalParseResult, ParserField } from './types'

const MAX_HTML = 512 * 1024
const MAX_SCRIPTS = 4
const MAX_SCRIPT = 64 * 1024
const MAX_DEPTH = 8
const MAX_NODES = 2000
const MAX_FIELDS = 6
const ALLOWED = new Set(['Order', 'ParcelDelivery', 'EventReservation', 'FlightReservation', 'LodgingReservation'])

type Json = unknown

function jsonScripts(html: string): string[] {
  const source = html.slice(0, MAX_HTML)
  const lower = source.toLowerCase()
  const out: string[] = []
  let pos = 0
  while (out.length < MAX_SCRIPTS) {
    const open = lower.indexOf('<script', pos)
    if (open < 0) break
    const tagEnd = lower.indexOf('>', open)
    if (tagEnd < 0) break
    const close = lower.indexOf('</script', tagEnd)
    if (close < 0) break
    pos = close + 8
    if (!/\btype\s*=\s*["']?application\/ld\+json["'\s>]/.test(`${lower.slice(open, tagEnd)}>`)) continue
    const body = source.slice(tagEnd + 1, close)
    if (body.length <= MAX_SCRIPT) out.push(body)
  }
  return out
}

function typesOf(node: Record<string, Json>): string[] {
  const raw = node['@type']
  const list = Array.isArray(raw) ? raw : [raw]
  return list.filter((item): item is string => typeof item === 'string').map((item) => item.replace(/^https?:\/\/schema\.org\//, ''))
}

function collect(value: Json): Array<{ type: string; node: Record<string, Json> }> {
  const found: Array<{ type: string; node: Record<string, Json> }> = []
  let nodes = 0
  const walk = (current: Json, depth: number) => {
    if (depth > MAX_DEPTH || nodes >= MAX_NODES || found.length >= 4 || !current || typeof current !== 'object') return
    nodes += 1
    if (Array.isArray(current)) {
      for (const item of current.slice(0, 50)) walk(item, depth + 1)
      return
    }
    const node = current as Record<string, Json>
    const type = typesOf(node).find((item) => ALLOWED.has(item))
    if (type) {
      found.push({ type, node })
      return
    }
    for (const key of Object.keys(node).slice(0, 50)) walk(node[key], depth + 1)
  }
  walk(value, 0)
  return found
}

function at(node: Json, ...path: string[]): Json {
  let current = node
  for (const key of path) {
    if (Array.isArray(current)) current = current[0]
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, Json>)[key]
  }
  return Array.isArray(current) ? current[0] : current
}

function text(node: Json, ...path: string[]): string {
  return cleanLine(at(node, ...path), 120)
}

function when(node: Json, ...path: string[]): string {
  const raw = text(node, ...path)
  if (!/^\d{4}-\d{2}-\d{2}/.test(raw)) return raw
  const parsed = new Date(raw)
  if (Number.isNaN(parsed.getTime())) return raw
  const hasTime = /T\d{2}:\d{2}/.test(raw)
  return parsed.toLocaleString(undefined, hasTime ? { dateStyle: 'medium', timeStyle: 'short' } : { dateStyle: 'medium' })
}

function status(node: Json, key: string): string {
  const raw = text(node, key)
  const tail = raw.split('/').pop() ?? ''
  return cleanLine(tail.replace(/^(Order|Reservation|Delivery)/, '').replace(/([a-z])([A-Z])/g, '$1 $2'), 40)
}

function money(node: Json): string {
  const total = at(node, 'totalPaymentDue') ?? at(node, 'acceptedOffer')
  const price = text(node, 'price') || text(total, 'price') || text(total, 'value')
  const currency = text(node, 'priceCurrency') || text(total, 'priceCurrency') || text(total, 'currency')
  return price ? cleanLine(`${price} ${currency}`, 40) : ''
}

function fields(pairs: Array<[string, string, boolean?]>): ParserField[] {
  return pairs
    .filter(([, value]) => value)
    .slice(0, MAX_FIELDS)
    .map(([label, value, mono]) => (mono ? { label, value, mono: true } : { label, value }))
}

function card(type: string, node: Record<string, Json>): LocalParseResult | null {
  let result: LocalParseResult
  if (type === 'Order') {
    result = {
      kind: 'receipt',
      title: 'Order',
      fields: fields([
        ['Merchant', text(node, 'seller', 'name') || text(node, 'merchant', 'name')],
        ['Order', text(node, 'orderNumber'), true],
        ['Total', money(node)],
        ['Status', status(node, 'orderStatus')],
      ]),
    }
  } else if (type === 'ParcelDelivery') {
    result = {
      kind: 'shipment',
      title: 'Delivery',
      fields: fields([
        ['Carrier', text(node, 'carrier', 'name') || text(node, 'provider', 'name')],
        ['Tracking', text(node, 'trackingNumber'), true],
        ['Expected', when(node, 'expectedArrivalUntil') || when(node, 'expectedArrivalFrom')],
        ['Status', status(node, 'deliveryStatus')],
      ]),
    }
  } else if (type === 'EventReservation') {
    result = {
      kind: 'event',
      title: 'Event',
      fields: fields([
        ['Event', text(node, 'reservationFor', 'name')],
        ['When', when(node, 'reservationFor', 'startDate')],
        ['Where', text(node, 'reservationFor', 'location', 'name')],
        ['Booking', text(node, 'reservationNumber'), true],
      ]),
    }
  } else if (type === 'FlightReservation') {
    const flight = cleanLine(`${text(node, 'reservationFor', 'airline', 'iataCode')}${text(node, 'reservationFor', 'flightNumber')}`, 20)
    result = {
      kind: 'event',
      title: 'Flight',
      fields: fields([
        ['Flight', flight, true],
        ['From', text(node, 'reservationFor', 'departureAirport', 'iataCode') || text(node, 'reservationFor', 'departureAirport', 'name')],
        ['To', text(node, 'reservationFor', 'arrivalAirport', 'iataCode') || text(node, 'reservationFor', 'arrivalAirport', 'name')],
        ['Departs', when(node, 'reservationFor', 'departureTime')],
        ['Booking', text(node, 'reservationNumber'), true],
      ]),
    }
  } else {
    result = {
      kind: 'event',
      title: 'Stay',
      fields: fields([
        ['Place', text(node, 'reservationFor', 'name')],
        ['Check in', when(node, 'checkinTime') || when(node, 'checkinDate')],
        ['Check out', when(node, 'checkoutTime') || when(node, 'checkoutDate')],
        ['Booking', text(node, 'reservationNumber'), true],
      ]),
    }
  }
  return result.fields.length >= 2 ? result : null
}

export function structuredCard(html: string | undefined): LocalParseResult | null {
  if (!html) return null
  for (const script of jsonScripts(html)) {
    let parsed: Json
    try {
      parsed = JSON.parse(script)
    } catch {
      continue
    }
    for (const { type, node } of collect(parsed)) {
      const result = card(type, node)
      if (result) return result
    }
  }
  return null
}
