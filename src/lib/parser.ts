import type { LocalParseResult, ParserField } from './types'

const MAX_SCAN_CHARS = 32768

const CARRIER_PATTERN =
  /\b(Nordic Post|DHL Express|DHL|UPS|FedEx|PostNord|USPS|Royal Mail|DPD|GLS)\b/i
const TRACKING_PATTERN = /\b(?:tracking(?:\s+(?:number|code|id|#))?[:\s#]+)([A-Z0-9-]{6,24})\b/i
const WINDOW_PATTERN = /\b(\d{1,2}:\d{2}\s*(?:to|until)\s*\d{1,2}:\d{2})\b/i
const DELIVERY_HINT_PATTERN = /\b(out for delivery|shipment|parcel|dispatched|arriving today|tracking)\b/i

const AMOUNT_PATTERN = /(?:total|amount|charged|paid)[^0-9€$£]{0,16}((?:€|\$|£)\s?\d{1,6}(?:[.,]\d{2})?|\d{1,6}(?:[.,]\d{2})?\s?(?:EUR|USD|GBP))/i
const ORDER_PATTERN = /\b(?:order(?:\s+(?:number|id|#))?[:\s#]+)([A-Z0-9-]{4,20})\b/i
const RECEIPT_HINT_PATTERN = /\b(receipt|invoice|payment confirmation|order confirmation)\b/i

const EVENT_HINT_PATTERN = /\b(calendar invitation|invited you to|meeting|appointment)\b/i
const EVENT_TIME_PATTERN = /\b((?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*,?\s+[A-Z][a-z]+\s+\d{1,2}(?:\s+at\s+\d{1,2}:\d{2})?|\d{4}-\d{2}-\d{2}\s+\d{1,2}:\d{2})\b/
const LOCATION_PATTERN = /\b(?:location|where)[:\s]+([^\n]{3,60})/i

export function parseMessageLocally(
  senderName: string,
  subject: string,
  plainText: string,
): LocalParseResult | null {
  const haystack = `${subject}\n${plainText}`.slice(0, MAX_SCAN_CHARS)

  if (DELIVERY_HINT_PATTERN.test(haystack)) {
    const carrier = CARRIER_PATTERN.exec(haystack)?.[1]
    const tracking = TRACKING_PATTERN.exec(haystack)?.[1]
    const windowText = WINDOW_PATTERN.exec(haystack)?.[1]
    if (carrier || tracking) {
      const fields: ParserField[] = []
      if (carrier) fields.push({ label: 'Carrier', value: carrier })
      if (windowText) fields.push({ label: 'Window', value: windowText })
      if (tracking) fields.push({ label: 'Tracking', value: tracking, mono: true })
      const title = /arriving today|out for delivery/i.test(haystack)
        ? 'Shipment arriving today'
        : 'Shipment update'
      return { kind: 'shipment', title, fields }
    }
  }

  if (RECEIPT_HINT_PATTERN.test(haystack)) {
    const amount = AMOUNT_PATTERN.exec(haystack)?.[1]?.trim()
    const order = ORDER_PATTERN.exec(haystack)?.[1]?.trim()
    if (amount) {
      const fields: ParserField[] = [{ label: 'Merchant', value: senderName || 'Merchant' }, { label: 'Total', value: amount }]
      if (order) fields.push({ label: 'Order', value: order, mono: true })
      return { kind: 'receipt', title: 'Receipt summary', fields }
    }
  }

  if (EVENT_HINT_PATTERN.test(haystack)) {
    const when = EVENT_TIME_PATTERN.exec(haystack)?.[1]?.trim()
    const location = LOCATION_PATTERN.exec(haystack)?.[1]?.trim()
    if (when) {
      const fields = [{ label: 'When', value: when }]
      if (location) fields.push({ label: 'Location', value: location })
      return { kind: 'event', title: 'Event details', fields }
    }
  }

  return null
}
