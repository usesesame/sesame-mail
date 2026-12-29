import { cleanup, render, waitFor } from '@testing-library/svelte'
import { flushSync } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MessageBody from '../src/lib/components/MessageBody.svelte'
import { contentId } from '../src/lib/contentId'
import { MAX_INLINE_IMAGES, buildMessage, imageType } from '../src/lib/messageDocument'
import { containerQuery, readStyle, safeStylesheet } from '../src/lib/messageStyle'
import { parseMime } from '../src/lib/mime'
import { messageRoot } from './support/ui'

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3])
const oneSheet = (text: string, media = '') => safeStylesheet([{ text, media }])
const made: Blob[] = []
const dropped: string[] = []

beforeEach(() => {
  made.length = 0
  dropped.length = 0
  vi.stubGlobal('URL', Object.assign(class extends URL {}, {
    createObjectURL: (blob: Blob) => `blob:mail/${made.push(blob)}`,
    revokeObjectURL: (address: string) => dropped.push(address),
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

function show(html: string, options: { dark?: boolean; showImages?: boolean; attached?: (id: string) => Promise<Uint8Array | null> } = {}) {
  const dark = options.dark ?? false
  const view = render(MessageBody, { message: buildMessage(html), dark, showImages: options.showImages ?? false, attached: options.attached ?? (async () => null) })
  return { ...view, root: messageRoot() as ShadowRoot }
}

const drawn = () => new Promise((resolve) => requestAnimationFrame(resolve))

function rules(root: ShadowRoot): string {
  return root.adoptedStyleSheets.flatMap((sheet) => Array.from(sheet.cssRules, (rule) => rule.cssText)).join('\n')
}

describe('the layout of a message', () => {
  it('keeps the design of the sender and hides what the sender hid', () => {
    const { root } = show('<style>.card{border-radius:18px}</style><body bgcolor="#f6f4ee"><div style="display:none">Preview line</div><table width="600" cellpadding="8"><tr><td class="card" align="center" style="background:#fffefa;padding:32px"><h1 style="font-size:26px;color:#273329">Hello</h1></td></tr></table></body>')
    expect(root.querySelector<HTMLElement>('body > div')?.style.display).toBe('none')
    expect(root.querySelector('body')?.getAttribute('bgcolor')).toBe('#f6f4ee')
    expect(root.querySelector('table')?.getAttribute('width')).toBe('600')
    const cell = root.querySelector('td') as HTMLElement
    expect([cell.className, cell.getAttribute('align'), cell.style.paddingTop, cell.style.backgroundColor]).toEqual(['card', 'center', '32px', 'rgb(255, 254, 250)'])
    expect(root.querySelector('h1')?.style.fontSize).toBe('26px')
    expect(rules(root)).toMatch(/\.card \{ border-[a-z-]*radius: 18px/)
  })

  it('shows a deeply nested message to the end, and says so when it goes too deep', () => {
    const deep = (levels: number) => buildMessage(`${'<table><tr><td>'.repeat(levels)}The last word${'</td></tr></table>'.repeat(levels)}`)
    expect(deep(40).page.textContent).toContain('The last word')
    expect(deep(40).shortened).toBe(false)
    expect(deep(120).page.textContent).not.toContain('The last word')
    expect(deep(120).shortened).toBe(true)
  })

  it('says so when a message is too long', () => {
    expect(buildMessage('<p>a</p>'.repeat(20_000)).shortened).toBe(true)
  })

  it('says so when a picture is left out', () => {
    const pass = (levels: number) => buildMessage(`${'<div>'.repeat(levels)}<img src="cid:pass@example.test">${'</div>'.repeat(levels)}`).shortened
    expect([pass(40), pass(256), pass(257), pass(300)]).toEqual([false, false, true, true])
    expect(buildMessage('<div>'.repeat(300)).shortened).toBe(false)
    const many = (count: number) => buildMessage('<img src="cid:a@example.test">'.repeat(count)).shortened
    expect([many(MAX_INLINE_IMAGES), many(MAX_INLINE_IMAGES + 1)]).toEqual([false, true])
  })

  it('puts a message with its own colours on white in the dark theme', () => {
    const paper = () => document.querySelector('.message-body')?.classList.contains('paper')
    const coloured = '<p style="color:#000">Hello</p>'
    const cases: [string, boolean, boolean][] = [
      ['<p>Hello</p>', true, false], [coloured, true, true], [coloured, false, false], ['<table bgcolor="#ffffff"><tr><td>a</td></tr></table>', true, true], ['<font color="black">a</font>', true, true],
      ['<style>p{background:#fff}</style><p>a</p>', true, true], ['<p style="color:inherit;background:transparent">a</p>', true, false], ['<style>@media (prefers-color-scheme: dark){p{color:#fff}}</style><p>a</p>', true, false], ['<style>@media (prefers-color-scheme: light){p{color:#111}}</style><p>a</p>', true, true],
    ]
    for (const [html, dark, expected] of cases) {
      const { root } = show(html, { dark })
      expect([html, paper()]).toEqual([html, expected])
      expect(rules(root).includes('255, 255, 255') || rules(root).includes('#ffffff')).toBe(expected || html.includes('background:#fff}'))
      cleanup()
    }
  })

  it('uses the light colours of the sender on white', () => {
    const { root } = show('<style>@media (prefers-color-scheme: dark){.a{color:#eee}} @media (prefers-color-scheme: light){.b{color:#123}}</style><p style="color:#111">Hello</p>', { dark: true })
    expect(rules(root)).toContain('.b')
    expect(rules(root)).not.toContain('.a')
  })

  it('leaves out styles for paper and keeps what the sender marked as hidden', () => {
    const { root } = show('<style media="print">.ticket{display:none}</style><style media="screen and (max-width: 600px)">.narrow{width:100%}</style><style>.all{padding:1px}</style><style media="}">.odd{padding:2px}</style><p class="ticket">Ticket 14</p><div hidden>Preview only</div><div style="display:none">Also hidden</div>')
    const css = rules(root)
    expect(css).not.toMatch(/ticket|odd/)
    expect(css).toMatch(/@container \(max-width: 600px\) \{\s*\.narrow/)
    expect(css).toContain('.all')
    expect(root.querySelector<HTMLElement>('div')?.hidden).toBe(true)
    expect(root.querySelector<HTMLElement>('p')?.hidden).toBe(false)
  })

  it('uses the light design and the width of the message, not those of the window', () => {
    const sheet = '@media (prefers-color-scheme: dark){.a{color:white}} @media (prefers-color-scheme: light){.b{color:black}} @media only screen and (max-width:600px){.c{width:100%!important}}'
    const light = oneSheet(sheet).css
    expect([light.includes('.a{'), light.includes('.b{')]).toEqual([false, true])
    expect(light).toContain('@container (max-width: 600px){.c{width:100%!important}')
    expect(containerQuery('screen and (min-width: 400px) and (max-width: 600px), (max-width: 20em)')).toEqual({ applies: true, condition: '((min-width: 400px) and (max-width: 600px)) or (max-width: 20em)' })
    expect(containerQuery('print').applies).toBe(false)
    expect(containerQuery('screen and (orientation: landscape)').applies).toBe(false)
    expect(containerQuery('all')).toEqual({ applies: true, condition: '' })
  })

  it('makes a message that is too wide smaller, but not unreadable', () => {
    const sizes = { room: 300, wide: 400 }
    vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockImplementation(() => sizes.room)
    vi.spyOn(HTMLElement.prototype, 'scrollWidth', 'get').mockImplementation(function (this: HTMLElement) {
      const zoom = Number(this.shadowRoot?.querySelector('html')?.style.getPropertyValue('zoom') || 1)
      return Math.max(sizes.room, sizes.wide * zoom)
    })
    const zoom = (root: ShadowRoot) => root.querySelector('html')?.style.getPropertyValue('zoom')
    expect(Number(zoom(show('<p>a</p>').root))).toBeCloseTo(0.75)
    cleanup()
    sizes.wide = 3000
    const smallest = show('<p>a</p>').root
    expect(zoom(smallest)).toBe('0.5')
    expect(rules(smallest)).toMatch(/:host \{[^}]*overflow-x: auto/)
    cleanup()
    sizes.wide = 200
    expect(zoom(show('<p>a</p>').root)).toBe('')
    vi.restoreAllMocks()
  })
})

describe('a hostile message', () => {
  it('runs nothing, sends nothing and keeps no form', () => {
    const { page } = buildMessage([
      '<p onclick="window.bad=1" style="color:red">Text</p><script>window.bad=1</script><svg onload="window.bad=1"></svg><math><mi>x</mi></math><iframe src="https://evil.example.test"></iframe>',
      '<form action="https://evil.example.test"><input name="p"><button>Send</button><textarea>q</textarea>Inside</form><object data="x"></object><embed src="x"><link rel="stylesheet" href="https://evil.example.test/a.css">',
      '<meta http-equiv="refresh" content="0;url=https://evil.example.test"><base href="https://evil.example.test"><video src="https://evil.example.test/v"></video><template><p>t</p></template>',
    ].join(''))
    expect(new Set(Array.from(page.querySelectorAll('*'), (element) => element.localName))).toEqual(new Set(['body', 'p']))
    expect(page.textContent).toBe('TextInside')
    expect(page.outerHTML).not.toMatch(/evil|onclick|onload/)
  })

  it('cannot load anything through a style', () => {
    const bad = ['background:url(https://evil.example.test/a)', 'background-image:URL("https://evil.example.test/a")', 'background-image:image-set("https://evil.example.test/a" 1x)', 'list-style:url(https://evil.example.test/a)', 'border-image:url(https://evil.example.test/a) 1', 'cursor:url(https://evil.example.test/a),auto', 'background:u\\72l(https://evil.example.test/a)', 'color:var(--accent)', 'content:"x"']
    for (const style of bad) {
      expect([style, JSON.stringify(readStyle(style))]).toEqual([style, expect.not.stringMatching(/evil|var\(|content/)])
      expect([style, oneSheet(`p{${style}}`).css]).toEqual([style, expect.not.stringMatching(/evil|var\(|content/)])
    }
    expect(oneSheet('@import url(https://evil.example.test/i.css); @font-face{font-family:x;src:url(https://evil.example.test/f)} @supports (color:red){p{color:red}} @keyframes a{from{opacity:0}}').css).toBe('')
    expect(readStyle('background-image:linear-gradient(red, blue)')).toHaveLength(1)
  })

  it('cannot cover the rest of Mail or style anything outside itself', () => {
    const { root } = show('<style>:host{display:none} :host-context(body){color:red} :root{color:red} ::slotted(p){color:red} .a{position:fixed;z-index:9;inset:0;transform:scale(9)} .b{padding:1px}</style><div class="a b" style="position:fixed;inset:0;z-index:99;margin-top:-400px;margin-left:4px;transform:scale(9);animation:a 1s">Hi</div>')
    const div = root.querySelector('div') as HTMLElement
    expect(Array.from(div.style)).toEqual(['margin-left'])
    const css = Array.from(root.adoptedStyleSheets.at(-1)?.cssRules ?? [], (rule) => rule.cssText).join('')
    expect(css).toContain('.b')
    expect(css).not.toMatch(/host|root|slotted|position|z-index|inset|transform/)
    expect(rules(root)).toMatch(/:host \{[^}]*contain: content/)
  })

  it('opens only web and mail addresses, and always names the real host', () => {
    const { page } = buildMessage('<a href="javascript:alert(1)">a</a><a href="data:text/html,x">b</a><a href="/account">c</a><a href="https://bank.example.test@evil.example.test">d</a><a href="http://plain.example.test/x?utm_source=y" title="bank.example.test" target="_self"><span title="bank.example.test">e</span></a><a href="mailto:lena@example.test">f</a>')
    const links = [...page.querySelectorAll('a')]
    expect(links.map((link) => link.getAttribute('href'))).toEqual([null, null, null, null, 'http://plain.example.test/x?utm_source=y', 'mailto:lena@example.test'])
    expect([links[4].title, links[4].target, links[4].rel, links[5].title]).toEqual(['plain.example.test', '_blank', 'noopener noreferrer', ''])
    expect(page.querySelector('span')?.hasAttribute('title')).toBe(false)
  })
})

describe('pictures in a message', () => {
  it('asks before it loads one from the web, and shows its description until then', async () => {
    const html = '<img src="https://images.example.test/a.png" srcset="https://images.example.test/b.png 2x" width="240" alt="A chart" style="border-radius:8px">'
    const { root, rerender } = show(html)
    expect(buildMessage(html).remoteImages).toBe(1)
    expect(root.querySelector('img')).toBeNull()
    expect(root.textContent).toContain('A chart')
    await rerender({ showImages: true })
    const image = root.querySelector('img') as HTMLImageElement
    expect([image.getAttribute('src'), image.getAttribute('width'), image.alt, image.getAttribute('referrerpolicy'), image.hasAttribute('srcset')]).toEqual(['https://images.example.test/a.png', '240', 'A chart', 'no-referrer', false])
    expect(image.style.borderTopLeftRadius).toBe('8px')
    await rerender({ showImages: false })
    expect(root.querySelector('img')).toBeNull()
    expect(root.textContent).toContain('A chart')
  })

  it('shows one that came with the message where it belongs, without asking', async () => {
    const attached = vi.fn(async (id: string) => id === 'mark@example.test' ? PNG : null)
    const { root, unmount } = show('<p>Before <img src="cid:mark%40example.test" width="28" alt=""> after</p><img src="cid:missing@example.test" alt="Missing">', { attached })
    await waitFor(() => expect(root.querySelector('p img')?.getAttribute('src')).toBe('blob:mail/1'))
    expect(made[0].type).toBe('image/png')
    expect(root.querySelectorAll('img')).toHaveLength(1)
    expect(root.textContent).toContain('Missing')
    expect(attached).toHaveBeenCalledTimes(2)
    unmount()
    expect(dropped).toEqual(['blob:mail/1'])
  })

  it('shows the description again when one cannot be loaded', async () => {
    const { root } = show('<p><img src="https://images.example.test/a.png" alt="Board by 16:30"></p>', { showImages: true })
    root.querySelector('img')!.dispatchEvent(new Event('error'))
    expect(root.querySelector('img')).toBeNull()
    expect(root.querySelector('p')?.textContent).toBe('Board by 16:30')
  })

  it('gives a description the plain look of Mail, with room for its text', () => {
    const { root } = show('<style>.logo{width:28px;height:28px;overflow:hidden;font-size:0px!important;line-height:0!important} img{display:none;color:#123456}</style><p style="font-size:0px;line-height:0"><img class="logo" src="https://images.example.test/a.png" alt="Service resumes on Monday" width="28" style="max-height:28px;color:#123456"></p>')
    const text = root.querySelector<HTMLElement>('img-text')!
    const { display, width, height, fontSize, lineHeight, color } = getComputedStyle(text)
    expect([text.textContent, text.getAttributeNames().length, display, width, height, fontSize, lineHeight]).toEqual(['Service resumes on Monday', 0, 'inline', 'auto', 'auto', '14px', '19.6px'])
    expect(color).not.toBe('rgb(18, 52, 86)')
  })

  it('keeps a description readable when a banner takes the size from everything inside it', () => {
    const { root, rerender } = show('<style>.banner,.banner *{font-size:0;line-height:0}</style><table><tr><td class="banner"><a href="https://rail.example.test/time"><img src="https://images.example.test/time.png" alt="Board by 16:30"></a></td></tr></table>')
    const size = () => {
      const { fontSize, lineHeight } = getComputedStyle(root.querySelector('a img-text')!)
      return [root.querySelector('a')!.textContent, fontSize, lineHeight]
    }
    expect(size()).toEqual(['Board by 16:30', '14px', '19.6px'])
    void rerender({ showImages: true })
    flushSync()
    root.querySelector('img')!.dispatchEvent(new Event('error'))
    expect(size()).toEqual(['Board by 16:30', '14px', '19.6px'])
  })

  it.each([
    ['the hidden mark', 'hidden'], ['no display', 'style="display:none"'], ['no width', 'width="0"'], ['no height', 'height="0px"'], ['a style without height', 'style="height:0"'], ['a style without room', 'style="max-height:0;overflow:hidden"'],
  ])('leaves out the description of a picture with %s', (_name, attributes) => {
    const { root } = show(`<img ${attributes} src="https://images.example.test/a.png" alt="Preview only">`)
    expect(root.querySelector('img-text')!.textContent).toBe('')
  })

  it.each(['load', 'error'])('leaves the next message alone when the %s of an old one comes late', async (type) => {
    const { root, rerender } = show('<style>.old{color:#111111}</style><img src="https://images.example.test/a.png">', { showImages: true })
    await drawn()
    const old = root.querySelector('img')!
    void rerender({ message: buildMessage('<style>.new{color:#222222}</style><p class="new">Next</p>') })
    flushSync()
    await drawn()
    old.dispatchEvent(new Event(type))
    expect(root.textContent).toBe('Next')
    expect(rules(root)).toContain('.new')
    expect(rules(root)).not.toContain('.old')
  })

  it('leaves out one that arrives after the message was closed', async () => {
    let give!: (picture: Uint8Array) => void
    const { unmount } = show('<img src="cid:a@example.test">', { attached: () => new Promise((resolve) => { give = resolve }) })
    unmount()
    give(PNG)
    await new Promise((resolve) => setTimeout(resolve))
    expect(made).toHaveLength(0)
  })

  it('goes by what the file is, not by what it says it is', async () => {
    const base64 = (text: string) => btoa(text)
    const { root } = show(`<img src="data:image/png;base64,${base64('<svg xmlns="http://www.w3.org/2000/svg"/>')}" alt="svg"><img src="data:image/svg+xml;base64,${base64(String.fromCharCode(...PNG))}" alt="png">`)
    await waitFor(() => expect(root.querySelectorAll('img')).toHaveLength(1))
    expect(made[0].type).toBe('image/png')
    expect(root.textContent).toBe('svg')
    expect(imageType(new TextEncoder().encode('<html>'))).toBeNull()
  })

  it.each([
    ['image/jpeg', [0xff, 0xd8, 0xff, 0xe0]],
    ['image/gif', [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]],
    ['image/webp', [0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x45, 0x42, 0x50]],
  ])('shows a picture that is %s', async (type, bytes) => {
    const { root } = show('<img src="cid:a@example.test">', { attached: async () => Uint8Array.from(bytes) })
    await waitFor(() => expect(root.querySelector('img')).toBeTruthy())
    expect(made.map((blob) => blob.type)).toEqual([type])
  })

  it('leaves out a file that only starts like a WebP picture', () => {
    expect(imageType(Uint8Array.from([0x52, 0x49, 0x46, 0x46, 4, 0, 0, 0, 0x57, 0x41, 0x56, 0x45]))).toBeNull()
  })

  it('reads the name a picture has inside the message', () => {
    const raw = ['Content-Type: multipart/related; boundary=b', '', '--b', 'Content-Type: text/html', '', '<img src="cid:mark@example.test">', '--b', 'Content-Type: image/png', 'Content-ID: <mark@example.test>', 'Content-Disposition: inline; filename="mark.png"', 'Content-Transfer-Encoding: base64', '', 'iVBORw0KGgo=', '--b--', ''].join('\r\n')
    expect(parseMime(new TextEncoder().encode(raw)).attachments[0]).toMatchObject({ name: 'mark.png', contentId: 'mark@example.test' })
    expect([contentId(' <a@b> '), contentId('a b'), contentId(null)]).toEqual(['a@b', '', ''])
  })
})
