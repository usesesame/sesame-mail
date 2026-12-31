import { describe, expect, it } from 'vitest'
import { parseMime, shownSubject } from '../src/lib/mime'
import { previewText } from '../src/lib/previews'

const bytes = (text: string) => new TextEncoder().encode(text)
const stored = (type: string, body: string) => parseMime(bytes(`Subject: Trip plans\r\nHP-Outer: Subject: [...]\r\nContent-Type: ${type}; charset=utf-8; hp="cipher"; hp-legacy-display="1"\r\n\r\n${body}`))

describe('mail stored with a hidden subject', () => {
  it('shows the subject once, not again above the text', () => {
    const plain = stored('text/plain', 'Subject: Trip plans\r\n\r\nNote: bring boots.\r\n\r\nSee you there.\r\n')
    expect(plain.protectedSubject).toBe('Trip plans')
    expect(plain.text).toBe('Note: bring boots.\n\nSee you there.\n')
    const page = stored('text/html', '<html><body>\r\n<div class="header-protection-legacy-display">\r\n<pre>Subject: Trip plans</pre>\r\n</div>\r\n<p>See you there.</p></body></html>')
    expect(page.protectedSubject).toBe('Trip plans')
    expect(previewText(page)).toBe('See you there.')
    expect(page.html).toContain('<p>See you there.</p>')
  })

  it('keeps text that only looks like a repeated subject', () => {
    const unmarked = 'Content-Type: text/plain; charset=utf-8; hp="cipher"\r\n\r\nSubject: Trip plans\r\n\r\nSee you there.'
    expect(parseMime(bytes(unmarked)).text).toBe('Subject: Trip plans\n\nSee you there.')
    const outside = 'Content-Type: text/plain; charset=utf-8; hp-legacy-display="1"\r\n\r\nSubject: Trip plans\r\n\r\nSee you there.'
    expect(parseMime(bytes(outside)).text).toBe('Subject: Trip plans\n\nSee you there.')
    expect(stored('text/plain', 'See you there.').text).toBe('See you there.')
  })

  it('says that a message is encrypted instead of showing dots', () => {
    expect([shownSubject('[...]'), shownSubject(''), shownSubject('Trip plans')]).toEqual(['Encrypted message', 'No subject', 'Trip plans'])
  })
})
