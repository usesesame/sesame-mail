import { describe, expect, it } from 'vitest'
import { PREVIEWS_AT_ONCE, PREVIEW_MAX_BYTES, PreviewReader, previewText, type OpenedPreview } from '../src/lib/previews'

const LOCKED = { encrypted: false, decrypted: false, signed: false, verified: false }

function message(id: string, extra: Record<string, unknown> = {}) {
  return { id, pgpBlobId: `blob-${id}`, sizeBytes: 1000, security: LOCKED, ...extra }
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0))

function reader() {
  const asked: string[] = []
  const answers = new Map<string, (value: { text: string; subject?: string } | null) => void>()
  const found = new Map<string, OpenedPreview>()
  const previews = new PreviewReader(
    (item: ReturnType<typeof message>) => new Promise<{ text: string; subject?: string } | null>((resolve) => { asked.push(item.id); answers.set(item.id, resolve) }),
    (id, preview) => found.set(id, preview),
  )
  return { previews, asked, answers, found }
}

describe('previews of locked mail', () => {
  it('opens only a few at a time and each message once', async () => {
    const { previews, asked, answers, found } = reader()
    const list = ['a', 'b', 'c', 'd', 'e'].map((id) => message(id))
    previews.want(list)
    expect(asked).toEqual(['a', 'b', 'c'])
    expect(asked).toHaveLength(PREVIEWS_AT_ONCE)
    previews.want(list)
    answers.get('a')?.({ text: 'Lunch on Friday' })
    await settle()
    expect(asked).toEqual(['a', 'b', 'c', 'd'])
    expect(found.get('a')).toEqual({ source: 'blob-a', text: 'Lunch on Friday' })
    previews.want(list)
    expect(asked).toEqual(['a', 'b', 'c', 'd'])
  })

  it('reads what is on screen now before what was scrolled past', async () => {
    const { previews, asked, answers } = reader()
    previews.want(['a', 'b', 'c', 'd'].map((id) => message(id)))
    previews.want([message('x')])
    answers.get('a')?.(null)
    await settle()
    expect(asked).toEqual(['a', 'b', 'c', 'x'])
  })

  it('leaves plain, opened and very large messages alone', () => {
    const { previews, asked } = reader()
    previews.want([
      message('plain', { pgpBlobId: undefined, security: { ...LOCKED, decrypted: true } }),
      message('opened', { security: { ...LOCKED, decrypted: true } }),
      message('large', { sizeBytes: PREVIEW_MAX_BYTES + 1 }),
    ])
    expect(asked).toEqual([])
  })

  it('drops a preview that arrives after mail was locked', async () => {
    const { previews, answers, found, asked } = reader()
    previews.want([message('a')])
    previews.clear()
    answers.get('a')?.({ text: 'secret' })
    await settle()
    expect(found.size).toBe(0)
    previews.want([message('a')])
    expect(asked).toEqual(['a', 'a'])
  })

  it('tries again later when a message could not be fetched', async () => {
    let calls = 0
    const found = new Map<string, OpenedPreview>()
    const previews = new PreviewReader<ReturnType<typeof message>>(async () => {
      calls += 1
      if (calls === 1) throw new Error('offline')
      return { text: 'Back again' }
    }, (id, preview) => found.set(id, preview))
    previews.want([message('a')])
    await settle()
    expect(calls).toBe(1)
    previews.want([message('a')])
    await settle()
    expect(found.get('a')?.text).toBe('Back again')
  })

  it('still opens only a few at once after a lock and a quick unlock', async () => {
    const { previews, asked, answers } = reader()
    const list = ['a', 'b', 'c', 'd'].map((id) => message(id))
    previews.want(list)
    previews.clear()
    previews.want(list)
    expect(asked).toEqual(['a', 'b', 'c'])
    answers.get('a')?.(null)
    await settle()
    expect(asked).toHaveLength(4)
  })

  it('takes one short line from plain or HTML mail', () => {
    expect(previewText({ text: '  First\n\n second ', html: '<p>other</p>' })).toBe('First second')
    expect(previewText({ text: '', html: '<head><title>T</title><style>p{color:red}</style></head><p>Your order</p><script>x()</script><p> shipped</p>' })).toBe('Your order shipped')
    expect(previewText({ text: '', html: '<h1>Hi Mira,</h1><p>Your <b>or</b>der shipped.</p><table><tr><td>Track it</td><td>Thanks<br>Tern</td></tr></table>' })).toBe('Hi Mira, Your order shipped. Track it Thanks Tern')
    expect(previewText({ text: 'a'.repeat(500), html: '' })).toHaveLength(120)
  })
})
