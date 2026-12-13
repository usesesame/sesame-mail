// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { DATE_ERROR, MAX_QUERY_CHARS, MAX_TERMS, MAX_WORDS, MailSearchIndex, folderMatcher, fold, messageMatches, parseQuery, type ParsedQuery } from '../src/lib/search'
import type { MailMessage } from '../src/lib/types'

function message(id: string, overrides: Partial<MailMessage> = {}): MailMessage {
  return {
    id,
    mailbox: 'inbox',
    mailboxIds: ['in'],
    unread: false,
    from: { name: 'Lena Fictional', email: 'lena@example.test' },
    to: [{ name: 'Ada', email: 'ada@mail.example.test' }],
    receivedAt: new Date(2026, 11, 10, 12).toISOString(),
    subject: 'Weekly plan',
    preview: 'Notes for the week',
    textBody: '',
    security: { encrypted: false, decrypted: true, signed: false, verified: false },
    ...overrides,
  }
}

const folders = [
  { id: 'in', name: 'Inbox', role: 'inbox' },
  { id: 'se', name: 'Sent Items', role: 'sent' },
  { id: 'tr', name: 'Deleted Items', role: 'trash' },
  { id: 'ju', name: 'Junk Mail', role: 'junk' },
  { id: 'pr', name: 'Projects', role: null },
  { id: 'rc', name: 'Receipts 2026', role: null },
]

function run(messages: MailMessage[], raw: string): string[] {
  const index = new MailSearchIndex()
  for (const item of messages) index.update(item)
  const query = parseQuery(raw)
  const byId = new Map(messages.map((item) => [item.id, item]))
  const inFolder = folderMatcher(query, folders, ['tr', 'ju'])
  return [...index.search(query, (id) => inFolder(byId.get(id)!) && messageMatches(query, byId.get(id)!)).ids].sort()
}

describe('search operators', () => {
  const mail = [
    message('a', { from: { name: 'Kai Example', email: 'kai@example.test' }, subject: 'Invoice ready', preview: 'Pay by Friday', hasAttachment: true }),
    message('b', { subject: 'Lunch on Friday?', preview: 'Kai says hello', to: [{ name: 'Kai Example', email: 'kai@example.test' }], mailboxIds: ['se'] }),
    message('c', { subject: 'Trip plans', preview: 'the ferry leaves at noon', receivedAt: new Date(2026, 10, 2, 9).toISOString(), mailboxIds: ['pr'] }),
    message('d', { subject: 'Old invoice', preview: 'archived copy', mailboxIds: ['tr'] }),
    message('e', { subject: 'Win a prize', preview: 'click here', mailboxIds: ['ju'] }),
    message('f', { subject: 'Receipt for order', preview: 'leaves at noon tomorrow', mailboxIds: ['rc'] }),
  ]

  it('filters by sender, recipient, subject, attachment, folder and date', () => {
    expect(run(mail, 'from:kai')).toEqual(['a'])
    expect(run(mail, 'to:kai')).toEqual(['b'])
    expect(run(mail, 'subject:invoice')).toEqual(['a'])
    expect(run(mail, 'has:attachment')).toEqual(['a'])
    expect(run(mail, '-has:attachment friday')).toEqual(['b'])
    expect(run(mail, 'in:sent')).toEqual(['b'])
    expect(run(mail, 'in:projects')).toEqual(['c'])
    expect(run(mail, 'in:"receipts 2026"')).toEqual(['f'])
    expect(run(mail, 'before:2026-11-30')).toEqual(['c'])
    expect(run(mail, 'after:2026-12-10')).toEqual(['a', 'b', 'f'])
    expect(run(mail, 'after:2026-12-11')).toEqual([])
  })

  it('leaves Trash and Junk out unless the query names them', () => {
    expect(run(mail, 'invoice')).toEqual(['a'])
    expect(run(mail, 'invoice in:trash')).toEqual(['d'])
    expect(run(mail, 'prize')).toEqual([])
    expect(run(mail, 'prize in:spam')).toEqual(['e'])
    expect(run(mail, 'invoice in:anywhere')).toEqual(['a', 'd'])
    expect(run(mail, 'friday -in:sent')).toEqual(['a'])
  })

  it('matches quoted phrases as written and excludes negated words', () => {
    expect(run(mail, '"leaves at noon"')).toEqual(['c', 'f'])
    expect(run(mail, '"noon leaves"')).toEqual([])
    expect(run(mail, 'leaves noon')).toEqual(['c', 'f'])
    expect(run(mail, '"leaves at noon" -tomorrow')).toEqual(['c'])
    expect(run(mail, 'subject:"trip plans"')).toEqual(['c'])
  })

  it('ends before: at the start of that day and starts after: at it', () => {
    const midnight = [message('m', { receivedAt: new Date(2026, 11, 1).toISOString() }), message('n', { receivedAt: new Date(2026, 10, 30, 23, 59).toISOString() })]
    expect(run(midnight, 'before:2026-12-01')).toEqual(['n'])
    expect(run(midnight, 'after:2026-12-01')).toEqual(['m'])
  })

  it('searches an unknown operator as text and reports a bad date', () => {
    const odd = [message('x', { preview: 'See label:urgent in the notes' }), message('w', { preview: 'Nothing to see' })]
    expect(run(odd, 'label:urgent')).toEqual(['x'])
    const parsed = parseQuery('friday before:2026-13-45')
    expect(parsed.error).toBe(DATE_ERROR)
    expect(parsed.before).toBeNull()
    expect(parsed.terms.map((term) => term.words)).toEqual([['friday']])
    expect(parseQuery('after:yesterday').error).toBe(DATE_ERROR)
    expect(parseQuery('after:2026-02-30').error).toBe(DATE_ERROR)
  })
})

describe('punctuation and symbols', () => {
  it('ignores tokens with no letters or digits next to real words', () => {
    const mail = [message('a', { subject: 'Tom & Jerry invoice weekly' }), message('b', { subject: 'Other' })]
    expect(run(mail, 'tom & jerry')).toEqual(['a'])
    expect(run(mail, '"tom & jerry"')).toEqual(['a'])
    expect(run(mail, 'invoice - weekly')).toEqual(['a'])
    expect(run(mail, 'invoice 🎉')).toEqual(['a'])
    expect(run(mail, '& 🎉 -')).toEqual([])
    expect(parseQuery('& 🎉').impossible).toBe(true)
    expect(run(mail, 'in:"" tom')).toEqual(['a'])
    expect(parseQuery('in:""').folders).toEqual([])
  })

  it('caps the words in a long phrase', () => {
    const phrase = `"${Array.from({ length: 240 }, (_, i) => String.fromCharCode(97 + (i % 26))).join(' ')}"`
    const parsed = parseQuery(phrase)
    expect(parsed.terms.reduce((total, term) => total + term.words.length, 0)).toBe(MAX_WORDS)
  })
})

describe('text folding', () => {
  it('finds accented and full-width text with plain letters and the other way round', () => {
    const mail = [message('z', { subject: 'Žalia šviesa', preview: 'ＡＢＣ ｄｅｆ' }), message('y', { subject: 'Café menu' })]
    expect(run(mail, 'zalia')).toEqual(['z'])
    expect(run(mail, 'ŽALIA')).toEqual(['z'])
    expect(run(mail, 'abc def')).toEqual(['z'])
    expect(run(mail, 'ａｂｃ')).toEqual(['z'])
    expect(run(mail, 'cafe')).toEqual(['y'])
    expect(fold('Ｚalią')).toBe('zalia')
  })
})

describe('hostile queries', () => {
  it('caps the query and the number of terms and treats regex characters as text', () => {
    const long = 'a'.repeat(MAX_QUERY_CHARS * 4)
    const parsed = parseQuery(long)
    expect(parsed.terms[0].words[0]).toHaveLength(MAX_QUERY_CHARS)
    expect(parseQuery(Array.from({ length: 500 }, (_, i) => `w${i}`).join(' ')).terms).toHaveLength(MAX_TERMS)
    const mail = [message('r', { subject: 'Price (USD) [final]', preview: 'a.*b' })]
    expect(run(mail, '(usd)')).toEqual(['r'])
    expect(run(mail, '.*')).toEqual([])
    expect(run(mail, '"[final"')).toEqual(['r'])
  })

  it('stays fast on a long query of many quotes, dashes and colons', () => {
    const mail = Array.from({ length: 2000 }, (_, i) => message(`m${i}`, { subject: `Subject ${i}` }))
    const hostile = ('-"a:b:" -:-:"' + '"'.repeat(20) + 'x:'.repeat(30)).repeat(20)
    const started = performance.now()
    run(mail, hostile)
    expect(performance.now() - started).toBeLessThan(500)
  })
})

describe('index upkeep', () => {
  it('reindexes only the messages a change names, when a search needs them, and drops removed ones', () => {
    const index = new MailSearchIndex()
    const all = new Map(Array.from({ length: 50 }, (_, i) => [`m${i}`, message(`m${i}`, { subject: `Subject ${i}` })]))
    for (const item of all.values()) index.update(item)
    const looked: string[] = []
    all.set('m3', message('m3', { subject: 'Changed ferry' }))
    all.delete('m4')
    index.apply({ upserted: ['m3'], removed: ['m4'], folders: false }, (id) => {
      looked.push(id)
      return all.get(id)
    })
    expect(looked).toEqual([])
    const query = parseQuery('ferry')
    expect([...index.search(query, () => true).ids]).toEqual(['m3'])
    expect(looked).toEqual(['m3'])
    expect(index.search(parseQuery('subject:"subject 4"'), () => true).ids.has('m4')).toBe(false)
    expect(index.search(parseQuery('subject:"subject 3"'), () => true).ids.has('m3')).toBe(false)
    expect(index.size).toBe(49)
  })

  it('drops decrypted words as soon as the store locks or removes a message', () => {
    const index = new MailSearchIndex()
    const opened = message('s', { textBody: 'zebrasecretword', security: { encrypted: true, decrypted: true, signed: false, verified: false } })
    const other = message('t', { textBody: 'quietotherword' })
    const all = new Map([['s', opened], ['t', other]])
    index.update(opened)
    index.update(other)
    const postings = (index as unknown as { postings: Map<string, Set<string>> }).postings
    expect(postings.has('zebrasecretword')).toBe(true)
    all.set('s', { ...opened, textBody: '', security: { encrypted: false, decrypted: false, signed: false, verified: false } })
    index.apply({ upserted: ['s'], removed: [], folders: false }, (id) => all.get(id))
    expect(postings.has('zebrasecretword')).toBe(false)
    all.delete('t')
    index.apply({ upserted: [], removed: ['t'], folders: false }, (id) => all.get(id))
    expect(postings.has('quietotherword')).toBe(false)
    expect([...index.search(parseQuery('weekly'), () => true).ids]).toEqual(['s'])
  })

  it('answers within the budget at 50,000 messages', () => {
    const index = new MailSearchIndex()
    const vocabulary = Array.from({ length: 8000 }, (_, i) => `w${i.toString(36)}x`)
    let seed = 7
    const pick = () => {
      seed = (seed * 1103515245 + 12345) % 2147483648
      return vocabulary[seed % vocabulary.length]
    }
    const sentence = (n: number) => Array.from({ length: n }, pick).join(' ')
    const started = performance.now()
    for (let i = 0; i < 50_000; i += 1) {
      index.update(message(`m${i}`, { subject: sentence(6), preview: sentence(30), textBody: i % 10 === 0 ? sentence(200) : '' }))
    }
    const built = performance.now() - started
    const timings: number[] = []
    for (const raw of [vocabulary[42], `${vocabulary[7]} ${vocabulary[99]}`, `"${vocabulary[1]} ${vocabulary[2]}"`, 'zzzz', `from:lena ${vocabulary[5]}`]) {
      const query: ParsedQuery = parseQuery(raw)
      const t = performance.now()
      index.search(query, () => true)
      timings.push(performance.now() - t)
    }
    expect(Math.max(...timings)).toBeLessThan(250)
    expect(built).toBeLessThan(30_000)
  }, 60_000)
})

describe('encrypted mail', () => {
  it('searches only the headers of mail it cannot read and counts it', () => {
    const locked = message('l', { subject: 'Board minutes', preview: 'secret ferry plans', textBody: 'secret ferry plans', security: { encrypted: true, decrypted: false, signed: false, verified: false } })
    const armored = message('p', { subject: 'Sealed', preview: 'ferry', pgpBlobId: 'blob-p', security: { encrypted: false, decrypted: false, signed: false, verified: false } })
    const opened = message('o', { subject: 'Budget', textBody: 'ferry costs', security: { encrypted: true, decrypted: true, signed: false, verified: false } })
    const index = new MailSearchIndex()
    index.update(locked)
    index.update(opened)
    index.update(armored)
    const outcome = index.search(parseQuery('ferry'), () => true)
    expect([...outcome.ids]).toEqual(['o'])
    expect(outcome.unreadableBodies).toBe(2)
    expect([...index.search(parseQuery('board'), () => true).ids]).toEqual(['l'])
    expect(index.search(parseQuery('from:lena'), () => true).unreadableBodies).toBe(0)
  })
})
