<script lang="ts">
  import { untrack } from 'svelte'
  import { MAX_INLINE_IMAGE_BYTES, imageType, type MessageDocument, type MessageImage } from '../messageDocument'

  interface Props {
    message: MessageDocument
    dark: boolean
    showImages: boolean
    attached: (id: string) => Promise<Uint8Array | null>
  }

  const { message, dark, showImages, attached }: Props = $props()
  const SMALLEST = 0.5

  const BASE = `
    :host { display: block; container-type: inline-size; overflow-x: auto; contain: content; overflow-wrap: break-word; }
    html { display: block; }
    body { display: block; margin: 0; }
    img { max-width: 100%; object-fit: contain; }
    img-text { width: auto !important; height: auto !important; max-width: none !important; max-height: none !important; overflow: visible !important; font-size: 14px !important; line-height: 1.4 !important; }
    pre { white-space: pre-wrap; }
    a { color: var(--accent-link); text-underline-offset: 2px; }
    p { margin: 0 0 1em; }
    p:last-child { margin-bottom: 0; }
    blockquote { margin: 1em 0; padding-left: 1em; border-left: 2px solid var(--mail-line); }
    a:focus-visible { outline: var(--focus-outline); outline-offset: var(--focus-offset); }
  `
  const DESIGNED = `
    html { font-family: sans-serif; font-size: 16px; line-height: normal; }
    p { margin: 1em 0; }
    p:last-child { margin-bottom: 1em; }
  `
  const PAPER = `
    html { background: #ffffff; color: #1f2320; color-scheme: light; }
    body { padding: 16px; }
    a { color: #1a5fb4; }
  `

  function draw(host: HTMLElement) {
    const shadow = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
    const { page, css, coloured, images } = message
    const reading = new Map<string, Promise<string | null>>()
    const shown: MessageImage[] = []
    const addresses: string[] = []
    let gone = false
    let waiting = 0

    const paper = dark && coloured
    host.classList.toggle('paper', paper)
    shadow.adoptedStyleSheets = [BASE, ...(coloured ? [DESIGNED] : []), ...(paper ? [PAPER] : []), css].map((text) => {
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(text)
      return sheet
    })

    function fitSoon() {
      waiting ||= requestAnimationFrame(() => {
        waiting = 0
        fit()
      })
    }

    function fit() {
      page.style.removeProperty('zoom')
      const room = host.clientWidth
      let size = 1
      for (let tries = 0; tries < 6 && room > 0 && host.scrollWidth > room + 1 && size > SMALLEST; tries += 1) {
        size = Math.max(SMALLEST, size * room / host.scrollWidth)
        page.style.setProperty('zoom', String(size))
      }
    }

    function show(image: MessageImage, src: string) {
      const { holder, picture } = image
      picture.onload = fitSoon
      picture.onerror = () => {
        picture.replaceWith(holder)
        fitSoon()
      }
      picture.src = src
      holder.replaceWith(picture)
      shown.push(image)
    }

    function takeBack({ holder, picture }: MessageImage) {
      picture.onload = picture.onerror = null
      picture.removeAttribute('src')
      picture.replaceWith(holder)
    }

    async function store(loading: Promise<Uint8Array | null>): Promise<string | null> {
      const bytes = await loading.catch(() => null)
      const type = bytes && bytes.byteLength <= MAX_INLINE_IMAGE_BYTES ? imageType(bytes) : null
      if (gone || !bytes || !type) return null
      const address = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type }))
      addresses.push(address)
      return address
    }

    function attachedPicture(id: string): Promise<string | null> {
      const found = reading.get(id) ?? store(untrack(() => attached(id)))
      reading.set(id, found)
      return found
    }

    async function showStored(image: MessageImage, loading: Promise<string | null>) {
      const address = await loading
      if (address && !gone) show(image, address)
    }

    shadow.replaceChildren(page)
    fit()
    for (const image of images) {
      const { source } = image
      if (source.kind === 'remote') {
        if (showImages) show(image, source.url)
      } else void showStored(image, source.kind === 'data' ? store(Promise.resolve(source.bytes)) : attachedPicture(source.id))
    }
    let width = host.clientWidth
    const watcher = typeof ResizeObserver === 'function' ? new ResizeObserver(() => {
      if (host.clientWidth === width) return
      width = host.clientWidth
      fit()
    }) : null
    watcher?.observe(host)

    return () => {
      gone = true
      cancelAnimationFrame(waiting)
      watcher?.disconnect()
      shown.forEach(takeBack)
      for (const address of addresses) URL.revokeObjectURL(address)
    }
  }
</script>

<div class="message-body" class:designed={message.coloured} {@attach draw}></div>
