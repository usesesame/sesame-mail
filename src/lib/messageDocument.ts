import { contentId } from './contentId'
import { cleanLink, linkHost } from './linkClean'
import { readStyle, safeStylesheet, setsColour } from './messageStyle'
import { sanitizeImageSrc, sanitizeLinkHref } from './sanitize'

const MAX_DEPTH = 256
const MAX_NODES = 25_000
const PICTURE_TEXT = 'img-text'
export const MAX_INLINE_IMAGES = 60
export const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024

const DROPPED = new Set([
  'script', 'style', 'iframe', 'frame', 'frameset', 'object', 'embed', 'applet', 'svg', 'math', 'input', 'button', 'select', 'textarea', 'meta', 'link', 'base', 'title', 'head', 'noscript', 'template',
  'audio', 'video', 'source', 'track', 'canvas', 'portal', 'map', 'area', 'dialog', 'slot',
])
const KEPT = new Set([
  'abbr', 'address', 'article', 'aside', 'b', 'bdi', 'bdo', 'blockquote', 'br', 'caption', 'center', 'cite', 'code', 'col', 'colgroup', 'dd', 'del', 'div', 'dl', 'dt', 'em', 'figcaption', 'figure', 'font', 'footer',
  'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'i', 'ins', 'kbd', 'li', 'main', 'mark', 'ol', 'p', 'pre', 'q', 's', 'samp', 'section', 'small', 'span', 'strike', 'strong', 'sub', 'sup',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'tt', 'u', 'ul', 'wbr',
])
const LENGTH = /^\d{1,4}(?:\.\d{1,3})?(?:px|%)?$/
const COUNT = /^\d{1,3}$/
const WORD = /^[a-z-]{1,20}$/i
const COLOUR = /^(?:#?[0-9a-f]{3,8}|[a-z]{3,30})$/i
const ATTRIBUTES: Record<string, RegExp> = {
  width: LENGTH, height: LENGTH, align: WORD, valign: WORD, bgcolor: COLOUR, color: COLOUR, cellpadding: COUNT, cellspacing: COUNT, border: COUNT, colspan: COUNT, rowspan: COUNT,
  size: /^[+-]?\d$/, face: /^[\w ,'"-]{1,200}$/, dir: /^(?:ltr|rtl|auto)$/i, lang: /^[a-z0-9-]{1,35}$/i, start: COUNT, type: /^(?:[1aAiI]|disc|circle|square)$/, role: /^(?:presentation|none)$/, nowrap: /^(?:nowrap)?$/i,
  class: /^[^\\]{1,2000}$/, id: /^[^\s\\]{1,200}$/,
}

export type ImageSource = { kind: 'remote'; url: string } | { kind: 'attached'; id: string } | { kind: 'data'; bytes: Uint8Array }

export interface MessageImage {
  holder: HTMLElement
  picture: HTMLImageElement
  source: ImageSource
}

export interface MessageDocument {
  page: HTMLElement
  css: string
  images: MessageImage[]
  remoteImages: number
  coloured: boolean
  shortened: boolean
}

function dataImage(raw: string): Uint8Array | null {
  const match = /^data:image\/[a-z0-9.+-]+(?:;[a-z0-9=-]+)*;base64,([a-z0-9+/=\s]+)$/i.exec(raw)
  if (!match || match[1].length > MAX_INLINE_IMAGE_BYTES * 1.4) return null
  try {
    return Uint8Array.from(atob(match[1].replace(/\s/g, '')), (char) => char.charCodeAt(0))
  } catch {
    return null
  }
}

function imageSource(raw: string | null): ImageSource | null {
  const src = (raw ?? '').trim()
  if (/^cid:/i.test(src)) {
    let id = src.slice(4)
    try {
      id = decodeURIComponent(id)
    } catch {
      return null
    }
    return contentId(id) ? { kind: 'attached', id: contentId(id) } : null
  }
  if (/^data:/i.test(src)) {
    const bytes = dataImage(src)
    return bytes ? { kind: 'data', bytes } : null
  }
  const url = sanitizeImageSrc(src)
  return url ? { kind: 'remote', url } : null
}

export function imageType(bytes: Uint8Array): string | null {
  const starts = (...expected: number[]) => expected.every((value, index) => bytes[index] === value)
  if (starts(0x89, 0x50, 0x4e, 0x47)) return 'image/png'
  if (starts(0xff, 0xd8, 0xff)) return 'image/jpeg'
  if (starts(0x47, 0x49, 0x46, 0x38)) return 'image/gif'
  if (starts(0x52, 0x49, 0x46, 0x46) && bytes[8] === 0x57 && bytes[9] === 0x45 && bytes[10] === 0x42 && bytes[11] === 0x50) return 'image/webp'
  return null
}

function hasContent(node: Node): boolean {
  if (node.textContent?.trim()) return true
  return node instanceof Element && (node.localName === 'img' || node.querySelector('img') !== null)
}

function isFolded(picture: HTMLImageElement): boolean {
  const { style } = picture
  const sizes = [picture.getAttribute('width'), picture.getAttribute('height'), style.width, style.height, style.maxWidth, style.maxHeight]
  return picture.hasAttribute('hidden') || style.display === 'none' || sizes.some((size) => Number.parseFloat(size ?? '') === 0)
}

function describePicture(picture: HTMLImageElement): HTMLElement {
  const holder = document.createElement(PICTURE_TEXT)
  holder.className = picture.className
  holder.textContent = isFolded(picture) ? '' : picture.alt
  return holder
}

export function buildMessage(html: string): MessageDocument {
  const source = new DOMParser().parseFromString(html, 'text/html')
  const styles = Array.from(source.querySelectorAll('style'), (style) => ({ text: style.textContent ?? '', media: style.getAttribute('media') ?? '' }))
  const sheet = safeStylesheet(styles)
  const page = document.createElement('html')
  const result: MessageDocument = { page, css: sheet.css, images: [], remoteImages: 0, coloured: sheet.colours, shortened: false }
  let count = 0

  function dress(from: Element, to: HTMLElement): void {
    if (from.hasAttribute('hidden')) to.hidden = true
    for (const [name, pattern] of Object.entries(ATTRIBUTES)) {
      const value = from.getAttribute(name)?.trim()
      if (value === undefined || !pattern.test(value)) continue
      to.setAttribute(name, value)
      if (name === 'bgcolor' || name === 'color') result.coloured = true
    }
    const style = from.getAttribute('style')
    if (style === null) return
    const declarations = readStyle(style)
    for (const { property, value, important } of declarations) to.style.setProperty(property, value, important ? 'important' : '')
    result.coloured ||= setsColour(declarations)
  }

  function picture(from: Element, parent: Node): void {
    const found = imageSource(from.getAttribute('src'))
    const alt = (from.getAttribute('alt') ?? '').slice(0, 200)
    if (!found && !alt) return
    const image = document.createElement('img')
    dress(from, image)
    if (from.hasAttribute('alt')) image.alt = alt
    image.setAttribute('referrerpolicy', 'no-referrer')
    const holder = describePicture(image)
    parent.appendChild(holder)
    if (!found) return
    if (found.kind === 'remote') result.remoteImages += 1
    else if (result.images.filter((image) => image.source.kind !== 'remote').length >= MAX_INLINE_IMAGES) {
      result.shortened = true
      return
    }
    result.images.push({ holder, picture: image, source: found })
  }

  function copy(from: Node, parent: Node, depth: number): void {
    if (count >= MAX_NODES || depth > MAX_DEPTH) {
      result.shortened ||= hasContent(from)
      return
    }
    count += 1
    if (from.nodeType === Node.TEXT_NODE) {
      parent.appendChild(document.createTextNode(from.textContent ?? ''))
      return
    }
    if (from.nodeType !== Node.ELEMENT_NODE) return
    const element = from as Element
    const tag = element.localName
    if (DROPPED.has(tag)) return
    if (tag === 'img') return picture(element, parent)
    let target: Node = parent
    if (tag === 'a') {
      const link = document.createElement('a')
      dress(element, link)
      const href = sanitizeLinkHref(element.getAttribute('href'), true)
      if (href) {
        link.href = cleanLink(href)
        const host = linkHost(link.href)
        if (host) link.title = host
        link.target = '_blank'
        link.rel = 'noopener noreferrer'
      }
      target = parent.appendChild(link)
    } else if (KEPT.has(tag)) {
      const kept = document.createElement(tag)
      dress(element, kept)
      target = parent.appendChild(kept)
    }
    for (const child of Array.from(element.childNodes)) copy(child, target, depth + 1)
  }

  const body = document.createElement('body')
  dress(source.documentElement, page)
  dress(source.body, body)
  page.appendChild(body)
  for (const child of Array.from(source.body.childNodes)) copy(child, body, 0)
  return result
}
