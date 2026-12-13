import { describe, expect, it } from 'vitest'
import { calendarCard, MAX_CALENDAR_BYTES } from '../src/lib/calendarCard'
import { findCode } from '../src/lib/codes'
import { keepDecrypted, lockMessages, revealSubject } from '../src/lib/e2ee'
import { cleanLink, linkHost, linkMismatch } from '../src/lib/linkClean'
import { HEADER_PROPERTIES, authservId, isAutomated, isNewsletter, listName, readHeaderInfo, trustedSenderDomain, unsubscribeOptions, type HeaderInfo } from '../src/lib/mailHeaders'
import { HIDDEN_SUBJECT, buildProtectedInnerMime, parseMime } from '../src/lib/mime'
import { cleanLine } from '../src/lib/smartText'
import { structuredCard } from '../src/lib/structuredData'

const HOST = 'mx.kestrel.example.test'
const FROM = { name: 'Harbor Bank', email: 'alerts@harbor-bank.example.test' }
const MB = 1024 * 1024

function results(...values: string[]): HeaderInfo {
  return { authResults: values }
}

function seeded(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state * 1664525 + 1013904223) >>> 0
    return state / 2 ** 32
  }
}

const ALPHABET = 'aZ09 \t\r\n;:=<>"\'()[]{}\\/@.,-_+#?&%$\u20ac\u0000\u200f\u202e\u2028\ufeffK\u212a\u00a0<script type="application/ld+json">BEGIN:VEVENT'

function noise(random: () => number, length: number): string {
  let out = ''
  for (let i = 0; i < length; i += 1) out += ALPHABET[Math.floor(random() * ALPHABET.length)]
  return out
}

function timed(run: () => unknown): number {
  const start = performance.now()
  run()
  return performance.now() - start
}

describe('clean lines', () => {
  it('removes control, format and separator characters and caps the length', () => {
    expect(cleanLine('Pay\u202eKCAB\u0000 now\u2028later\ufeff', 100)).toBe('Pay KCAB now later')
    expect(cleanLine('x'.repeat(500), 10)).toBe('x'.repeat(10))
    expect(cleanLine(42, 10)).toBe('42')
    expect(cleanLine({ toString: () => 'object' }, 10)).toBe('')
  })
})

describe('codes', () => {
  it('finds a code next to a keyword in the subject or body', () => {
    expect(findCode('Your verification code', 'Use 482913 to continue.')).toEqual({ code: '482913', copy: '482913' })
    expect(findCode('Hello', 'Your sign-in code is 123 456')).toEqual({ code: '123 456', copy: '123456' })
    expect(findCode('Hello', 'Here is your one-time passcode:\n  K7PX92  \nIt expires soon.')).toEqual({ code: 'K7PX92', copy: 'K7PX92' })
  })

  it('ignores years, amounts, words and text without a keyword', () => {
    expect(findCode('Security notice for 2026', 'Nothing to enter.')).toBeNull()
    expect(findCode('Verification', 'Your total was $1234 and 1234.56 EUR, 75% off.')).toBeNull()
    expect(findCode('Login alert', 'SECURITY REVIEW REQUIRED')).toBeNull()
    expect(findCode('Order 552901 shipped', 'Track it online.')).toBeNull()
  })

  it('reads only the start of a long message', () => {
    expect(findCode('Hi', `${'filler line\n'.repeat(400)}Your code is 774411`)).toBeNull()
  })
})

describe('authserv-id', () => {
  it('reads tokens, quoted strings and comments like the engine', () => {
    expect(authservId(`${HOST}; dkim=pass`)).toBe(HOST)
    expect(authservId(` (relay) "${HOST.toUpperCase()}." ; spf=pass`)).toBe(HOST)
    expect(authservId(`(nested (comment)) ${HOST}(x); dmarc=pass`)).toBe(HOST)
    expect(authservId('"unterminated')).toBeNull()
    expect(authservId('   ')).toBeNull()
  })

  it('keeps look-alike hosts apart', () => {
    expect(authservId(`mx.\u212aestrel.example.test; dmarc=pass`)).not.toBe(HOST)
    expect(authservId(`"${HOST}\u00a0"; dmarc=pass`)).not.toBe(HOST)
    expect(authservId(`"\u00a0${HOST}"; dmarc=pass`)).not.toBe(HOST)
  })
})

describe('trusted sender', () => {
  it('trusts an aligned DMARC or DKIM pass from this server only', () => {
    expect(trustedSenderDomain(results(`${HOST}; dmarc=pass header.from=harbor-bank.example.test`), HOST, FROM)).toBe('harbor-bank.example.test')
    expect(trustedSenderDomain(results(`${HOST}; dkim=pass header.d=harbor-bank.example.test`), HOST, { ...FROM, email: 'a@mail.harbor-bank.example.test' })).toBe('harbor-bank.example.test')
    expect(trustedSenderDomain(results(`${HOST}; dkim=pass header.i=@harbor-bank.example.test`), HOST, FROM)).toBe('harbor-bank.example.test')
    expect(trustedSenderDomain(results(`${HOST}; dmarc=pass header.from=harbor-bank.example.test`), HOST.toUpperCase(), FROM)).toBe('harbor-bank.example.test')
  })

  it('refuses results from another server, unaligned passes and passes inside comments', () => {
    expect(trustedSenderDomain(results(`mx.other.example.test; dmarc=pass header.from=harbor-bank.example.test`), HOST, FROM)).toBeNull()
    expect(trustedSenderDomain(results(`${HOST}; dmarc=pass header.from=other.example.test`), HOST, FROM)).toBeNull()
    expect(trustedSenderDomain(results(`${HOST}; dkim=pass header.d=example.test.evil.test`), HOST, FROM)).toBeNull()
    expect(trustedSenderDomain(results(`${HOST}; dkim=pass header.d=bank.example.test`), HOST, FROM)).toBeNull()
    expect(trustedSenderDomain(results(`${HOST}; dmarc=fail (dmarc=pass header.from=harbor-bank.example.test) header.from=harbor-bank.example.test`), HOST, FROM)).toBeNull()
    expect(trustedSenderDomain(results(`${HOST}; dkim=fail header.d=harbor-bank.example.test`), HOST, FROM)).toBeNull()
    expect(trustedSenderDomain(results(`${HOST}; dmarc=fail (relay; dmarc=pass header.from=harbor-bank.example.test ) header.from=harbor-bank.example.test`), HOST, FROM)).toBeNull()
    expect(trustedSenderDomain(results(`${HOST}; dmarc=pass header.from=harbor-bank.example.test`), '', FROM)).toBeNull()
    expect(trustedSenderDomain(undefined, HOST, FROM)).toBeNull()
  })

  it('uses only the first result that names this server', () => {
    const info = results(`${HOST}; dmarc=fail header.from=harbor-bank.example.test`, `${HOST}; dmarc=pass header.from=harbor-bank.example.test`)
    expect(trustedSenderDomain(info, HOST, FROM)).toBeNull()
  })

  it('judges the address, not the display name', () => {
    const spoof = { name: 'harbor-bank.example.test', email: 'support@evil.example.test' }
    expect(trustedSenderDomain(results(`${HOST}; dmarc=pass header.from=evil.example.test`), HOST, spoof)).toBe('evil.example.test')
    expect(trustedSenderDomain(results(`${HOST}; dmarc=pass header.from=harbor-bank.example.test`), HOST, spoof)).toBeNull()
  })

  it('ignores look-alike server names in a forged result', () => {
    for (const id of [`mx.\u212aestrel.example.test`, `"${HOST}\u00a0"`, `${HOST}.evil.test`, `evil.${HOST}`]) {
      expect(trustedSenderDomain(results(`${id}; dmarc=pass header.from=harbor-bank.example.test`), HOST, FROM)).toBeNull()
    }
  })
})

describe('header records', () => {
  it('asks the engine for raw headers so decoding cannot change them', () => {
    expect(HEADER_PROPERTIES.every((property) => property.includes(':asRaw'))).toBe(true)
  })

  it('caps each value and the number of results', () => {
    const info = readHeaderInfo({
      'header:List-Id:asRaw': 'x'.repeat(10_000),
      'header:List-Unsubscribe:asRaw': 42,
      'header:Precedence:asRaw': '   ',
      'header:Authentication-Results:asRaw:all': [...Array.from({ length: 20 }, (_, i) => `host${i}; none`), 7],
    })
    expect(info?.listId).toHaveLength(2048)
    expect(info?.listUnsubscribe).toBeUndefined()
    expect(info?.precedence).toBeUndefined()
    expect(info?.authResults).toHaveLength(8)
    expect(readHeaderInfo({})).toBeUndefined()
    expect(readHeaderInfo({ 'header:Authentication-Results:asRaw:all': 'not a list' })).toBeUndefined()
  })
})

describe('unsubscribe', () => {
  const post = 'List-Unsubscribe=One-Click'

  it('offers one click only with the exact post header and a public https link', () => {
    expect(unsubscribeOptions({ listUnsubscribe: ' <https://news.example.test/u/1>', listUnsubscribePost: post })).toEqual({ oneClick: 'https://news.example.test/u/1', page: null, mailto: null })
    expect(unsubscribeOptions({ listUnsubscribe: '<https://news.example.test/u/1>', listUnsubscribePost: 'List-Unsubscribe=One-Click; extra' })?.oneClick).toBeNull()
    expect(unsubscribeOptions({ listUnsubscribe: '<https://news.example.test/u/1>' })).toEqual({ oneClick: null, page: 'https://news.example.test/u/1', mailto: null })
  })

  it('refuses http, odd ports, addresses, user info and script links', () => {
    for (const link of ['http://news.example.test/u', 'https://news.example.test:8443/u', 'https://192.0.2.7/u', 'https://192.0.2.77/u', 'https://1.2.3.4567/u', 'https://[2001:db8::1]/u', 'https://user:pw@news.example.test/u', 'javascript:alert(1)', 'https://localhost/u', 'https://news.example.test/u x']) {
      expect(unsubscribeOptions({ listUnsubscribe: `<${link}>`, listUnsubscribePost: post })).toBeNull()
    }
  })

  it('reads a mailto link with its subject and body', () => {
    expect(unsubscribeOptions({ listUnsubscribe: '<mailto:leave@news.example.test?subject=Remove%20me&body=Please%0Astop>' })?.mailto).toEqual({ to: 'leave@news.example.test', subject: 'Remove me', body: 'Please stop' })
    expect(unsubscribeOptions({ listUnsubscribe: '<mailto:not-an-address>' })).toBeNull()
    expect(unsubscribeOptions({ listUnsubscribe: '<mailto:%E0%A4%A>' })).toBeNull()
    expect(unsubscribeOptions({})).toBeNull()
  })

  it('names the list, newsletters and automated senders', () => {
    expect(listName({ listId: '"Weekly \u202eNews" <weekly.news.example.test>' }, FROM)).toBe('Weekly News')
    expect(listName(undefined, { name: '', email: 'a@news.example.test' })).toBe('news.example.test')
    expect(isNewsletter({ listId: '<x.example.test>' })).toBe(true)
    expect(isNewsletter({ precedence: 'bulk' })).toBe(true)
    expect(isNewsletter(undefined)).toBe(false)
    expect(isAutomated(undefined, { name: '', email: 'no-reply@shop.example.test' })).toBe(true)
    expect(isAutomated({ autoSubmitted: 'auto-generated' }, { name: '', email: 'lena@example.test' })).toBe(true)
    expect(isAutomated({ autoSubmitted: 'no' }, { name: '', email: 'lena@example.test' })).toBe(false)
  })
})

function ld(value: unknown): string {
  return `<script type="application/ld+json">${JSON.stringify(value)}</script>`
}

describe('structured cards', () => {
  it('reads an order and a delivery from JSON-LD', () => {
    const order = ld({ '@context': 'https://schema.org', '@type': 'Order', orderNumber: 'BB-4471', seller: { name: 'Birch \u202eBooks' }, price: '24.00', priceCurrency: 'EUR', orderStatus: 'https://schema.org/OrderProcessing' })
    expect(structuredCard(`<html>${order}</html>`)).toEqual({
      kind: 'receipt',
      title: 'Order',
      fields: [
        { label: 'Merchant', value: 'Birch Books' },
        { label: 'Order', value: 'BB-4471', mono: true },
        { label: 'Total', value: '24.00 EUR' },
        { label: 'Status', value: 'Processing' },
      ],
    })
    const parcel = ld({ '@graph': [{ '@type': 'ParcelDelivery', trackingNumber: 'TRK123', carrier: { name: 'Fjord Post' } }] })
    expect(structuredCard(parcel)?.title).toBe('Delivery')
  })

  it('ignores other script types, unknown types and thin cards', () => {
    expect(structuredCard(`<script type="text/javascript">${JSON.stringify({ '@type': 'Order', orderNumber: '1', price: '2' })}</script>`)).toBeNull()
    expect(structuredCard(ld({ '@type': 'Person', name: 'x' }))).toBeNull()
    expect(structuredCard(ld({ '@type': 'Product', reservationFor: { name: 'X' }, reservationNumber: 'R1' }))).toBeNull()
    expect(structuredCard(ld({ '@type': ['Product', 'LodgingReservation'], reservationFor: { name: 'X' }, reservationNumber: 'R1' }))?.title).toBe('Stay')
    expect(structuredCard(ld({ '@type': 'Order', orderNumber: 'only' }))).toBeNull()
    expect(structuredCard('<script type="application/ld+json">{broken</script>')).toBeNull()
    expect(structuredCard(undefined)).toBeNull()
  })

  it('stops at its size, script and depth limits', () => {
    const order = { '@type': 'Order', orderNumber: 'BB-1', price: '1', priceCurrency: 'EUR' }
    expect(structuredCard(ld({ ...order, pad: 'x'.repeat(70 * 1024) }))).toBeNull()
    expect(structuredCard(`${ld({}).repeat(4)}${ld(order)}`)).toBeNull()
    expect(structuredCard(`${ld({}).repeat(3)}${ld(order)}`)).not.toBeNull()
    expect(structuredCard(`<p>${'x'.repeat(520 * 1024)}</p>${ld(order)}`)).toBeNull()
    let deep: unknown = order
    for (let i = 0; i < 9; i += 1) deep = { child: deep }
    expect(structuredCard(ld(deep))).toBeNull()
    let shallow: unknown = order
    for (let i = 0; i < 7; i += 1) shallow = { child: shallow }
    expect(structuredCard(ld(shallow))).not.toBeNull()
  })
})

const INVITE = [
  'BEGIN:VCALENDAR',
  'METHOD:REQUEST',
  'BEGIN:VEVENT',
  'SUMMARY:Planning\\, part one',
  ' and two',
  'DTSTART;TZID=Europe/Vilnius:20261215T100000',
  'DTEND;TZID=Europe/Vilnius:20261215T110000',
  'LOCATION:Room 4\\; north wing',
  'ORGANIZER;CN="Lena: lead":mailto:lena@example.test',
  'BEGIN:VALARM',
  'SUMMARY:Alarm text',
  'END:VALARM',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'SUMMARY:Second event',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n')

describe('calendar cards', () => {
  it('reads the first event of an invitation', () => {
    const card = calendarCard(INVITE)
    expect(card?.title).toBe('Invitation')
    expect(card?.fields.find((field) => field.label === 'Event')?.value).toBe('Planning, part oneand two')
    expect(card?.fields.find((field) => field.label === 'Where')?.value).toBe('Room 4; north wing')
    expect(card?.fields.find((field) => field.label === 'Organizer')?.value).toBe('lena@example.test')
    expect(card?.fields.find((field) => field.label === 'When')?.value).toContain('Europe/Vilnius')
  })

  it('marks cancellations and refuses large or foreign files', () => {
    expect(calendarCard(INVITE.replace('METHOD:REQUEST', 'METHOD:CANCEL'))?.title).toBe('Event cancelled')
    expect(calendarCard(INVITE.replace('METHOD:REQUEST', 'METHOD:PUBLISH'))?.title).toBe('Event')
    expect(calendarCard(INVITE.padEnd(MAX_CALENDAR_BYTES + 1, ' '))).toBeNull()
    expect(calendarCard(`BEGIN:VCALENDAR\r\n${'X-A:1\r\n'.repeat(2001)}BEGIN:VEVENT\r\nSUMMARY:Late\r\nEND:VEVENT`)).toBeNull()
    expect(calendarCard(`BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Early\r\nEND:VEVENT\r\n${'X-A:1\r\n'.repeat(2100)}`)).toBeNull()
    expect(calendarCard('BEGIN:VCARD\r\nFN:Lena\r\nEND:VCARD')).toBeNull()
    expect(calendarCard('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nBEGIN:VALARM\r\nSUMMARY:Alarm text\r\nEND:VALARM\r\nSUMMARY:Real event\r\nEND:VEVENT')?.fields[0]).toEqual({ label: 'Event', value: 'Real event' })
    expect(calendarCard('BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nEND:VEVENT\r\nEND:VCALENDAR')).toBeNull()
  })
})

describe('links', () => {
  it('drops tracking parameters and keeps the rest of the link', () => {
    expect(cleanLink('https://shop.example.test/item?id=7&utm_source=mail&fbclid=abc&UTM_Medium=x#top')).toBe('https://shop.example.test/item?id=7#top')
    expect(cleanLink('https://shop.example.test/?utm%5Fsource=mail')).toBe('https://shop.example.test/')
    expect(cleanLink('https://shop.example.test/?utm=keep&ref=me')).toBe('https://shop.example.test/?utm=keep&ref=me')
    expect(cleanLink('http://shop.example.test/?utm_source=mail')).toBe('http://shop.example.test/?utm_source=mail')
    expect(cleanLink('not a link')).toBe('not a link')
    expect(cleanLink('https://shop.example.test/?%E0=1&utm_x=2')).toBe('https://shop.example.test/?%E0=1')
  })

  it('never changes the host', () => {
    const random = seeded(7)
    for (let i = 0; i < 300; i += 1) {
      const href = `https://shop.example.test/${noise(random, 20)}?${noise(random, 40)}&utm_source=x`
      const cleaned = cleanLink(href)
      if (cleaned !== href) expect(new URL(cleaned).host).toBe(new URL(href).host)
    }
  })

  it('warns when the text shows one host and the link opens another', () => {
    expect(linkMismatch('https://harbor-bank.example.test/login', 'https://evil.example.test/x')).toEqual({ shown: 'harbor-bank.example.test', real: 'evil.example.test' })
    expect(linkMismatch('harbor-bank.example.test', 'https://harbor-bank.example.test.evil.test/')).not.toBeNull()
    expect(linkMismatch('www.harbor-bank.example.test', 'https://harbor-bank.example.test/')).toBeNull()
    expect(linkMismatch('harbor-bank.example.test', 'https://login.harbor-bank.example.test/')).toBeNull()
    expect(linkMismatch('Open your account', 'https://evil.example.test/')).toBeNull()
    expect(linkMismatch('lena@example.test', 'mailto:lena@example.test')).toBeNull()
    expect(linkHost('mailto:lena@example.test')).toBe('')
    expect(linkHost('::')).toBe('')
  })
})

describe('protected subject', () => {
  const headers = { from: { name: 'Mira', email: 'mira@mail.example.test' }, to: ['lena@mail.example.test'], cc: [], bcc: [], subject: 'Quarterly plan', messageId: 'm1@mail.example.test', date: new Date(Date.UTC(2026, 11, 13)) }

  it('puts the real subject inside the encrypted part and reads it back', () => {
    const inner = new TextDecoder().decode(buildProtectedInnerMime(headers, { text: 'Body 5521', html: '', attachments: [] }))
    expect(inner).toMatch(/^From: /)
    expect(inner).toContain('Subject: Quarterly plan\r\n')
    expect(inner).toContain(`HP-Outer: Subject: ${HIDDEN_SUBJECT}\r\n`)
    expect(inner).toMatch(/Content-Type: [^\r\n]*; hp="cipher"\r\n/)
    expect(inner).not.toMatch(/^MIME-Version/m)
    const parsed = parseMime(new TextEncoder().encode(inner))
    expect(parsed.protectedSubject).toBe('Quarterly plan')
    expect(parsed.text).toContain('Body 5521')
  })

  it('ignores a subject in a part that is not marked as protected', () => {
    const plain = 'Subject: Injected\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nhello'
    expect(parseMime(new TextEncoder().encode(plain)).protectedSubject).toBeUndefined()
  })

  it('shows the inner subject until the key is locked', () => {
    const base = { id: 'm1', subject: HIDDEN_SUBJECT, outerSubject: undefined as string | undefined, pgpArmor: 'armor', from: { name: '', email: 'lena@example.test' }, textBody: 'secret', preview: 'secret', security: { encrypted: true, decrypted: true } }
    const shown = revealSubject(base, 'Quarterly\u202e plan')
    expect(shown.subject).toBe('Quarterly plan')
    expect(shown.outerSubject).toBe(HIDDEN_SUBJECT)
    expect(revealSubject(shown, 'Second').outerSubject).toBe(HIDDEN_SUBJECT)
    expect(revealSubject(base, '  ')).toBe(base)
    expect(revealSubject(base, undefined)).toBe(base)
    expect(keepDecrypted(shown, { ...base, textBody: '', preview: 'Encrypted message' }).subject).toBe('Quarterly plan')
    const [locked] = lockMessages([shown])
    expect(locked.subject).toBe(HIDDEN_SUBJECT)
    expect(locked.outerSubject).toBeUndefined()
  })
})

describe('parsers under hostile input', () => {
  it('never throw on random input', () => {
    const random = seeded(20261213)
    for (let i = 0; i < 400; i += 1) {
      const text = noise(random, 1 + Math.floor(random() * 3000))
      expect(() => findCode(text.slice(0, 80), text)).not.toThrow()
      expect(() => structuredCard(text)).not.toThrow()
      expect(() => calendarCard(`BEGIN:VCALENDAR\n${text}`)).not.toThrow()
      expect(() => authservId(text)).not.toThrow()
      expect(() => trustedSenderDomain(results(text, `${HOST}; ${text}`), HOST, FROM)).not.toThrow()
      expect(() => unsubscribeOptions({ listUnsubscribe: text, listUnsubscribePost: text })).not.toThrow()
      expect(() => cleanLink(`https://a.example.test/?${text}`)).not.toThrow()
      expect(() => linkMismatch(text, `https://a.example.test/${text}`)).not.toThrow()
      expect(cleanLine(text, 50).length).toBeLessThanOrEqual(50)
    }
  })

  it('finish quickly on one megabyte of input', () => {
    const digits = '1'.repeat(MB)
    const spaced = 'code 1 '.repeat(MB / 7)
    const brackets = '<'.repeat(MB)
    const scripts = '<script type="application/ld+json">'.repeat(MB / 36)
    const labels = 'a.'.repeat(MB / 2)
    const comments = `${'('.repeat(MB / 2)}${')'.repeat(MB / 2)}`
    const quoted = `"${'\\a'.repeat(MB / 2)}`
    const runs = [
      () => findCode(digits, digits),
      () => findCode('code', spaced),
      () => structuredCard(brackets),
      () => structuredCard(scripts),
      () => calendarCard(`BEGIN:VCALENDAR\n${'X:"'.repeat((MAX_CALENDAR_BYTES - 20) / 3)}`),
      () => calendarCard(`BEGIN:VCALENDAR\n${'BEGIN:VEVENT\n'.repeat((MAX_CALENDAR_BYTES - 20) / 13)}`),
      () => authservId(comments),
      () => authservId(quoted),
      () => trustedSenderDomain(results(`${HOST}; ${'dkim=pass '.repeat(MB / 10)}`), HOST, FROM),
      () => unsubscribeOptions({ listUnsubscribe: brackets }),
      () => unsubscribeOptions({ listUnsubscribe: `<${'a'.repeat(MB)}>` }),
      () => cleanLink(`https://a.example.test/?${'utm_a=1&'.repeat(MB / 8)}`),
      () => linkMismatch(labels, 'https://b.example.test/'),
      () => linkMismatch(`${'a1-'.repeat(100)}!`, 'https://b.example.test/'),
      () => listName({ listId: brackets }, FROM),
    ]
    for (const run of runs) expect(timed(run)).toBeLessThan(1500)
  })
})
