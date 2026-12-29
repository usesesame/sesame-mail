import type { SanitizedEmailBody, SanitizedNode } from './types'

const MAX_DEPTH = 32
const MAX_NODES = 4000
const MAX_VISITED = 20000

const DROP_SUBTREE_TAGS = new Set([
  'script',
  'style',
  'iframe',
  'object',
  'embed',
  'applet',
  'svg',
  'math',
  'form',
  'input',
  'button',
  'select',
  'textarea',
  'meta',
  'link',
  'base',
  'title',
  'head',
  'noscript',
  'template',
  'audio',
  'video',
  'source',
  'canvas',
  'portal',
])

const ALLOWED_ELEMENT_TAGS = new Set([
  'p',
  'div',
  'span',
  'strong',
  'b',
  'em',
  'i',
  'u',
  's',
  'del',
  'code',
  'pre',
  'blockquote',
  'ul',
  'ol',
  'li',
  'h1',
  'h2',
  'h3',
  'table',
  'tbody',
  'tr',
  'th',
  'td',
])

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function sanitizeLinkHref(raw: string | null, plainHttp = false): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || hasControlChars(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' || (plainHttp && parsed.protocol === 'http:')) {
      if (parsed.username || parsed.password) return null
      return parsed.toString()
    }
    if (parsed.protocol === 'mailto:') {
      return parsed.toString()
    }
    return null
  } catch {
    return null
  }
}

export function sanitizeImageSrc(raw: string | null): string | null {
  if (!raw) return null
  const trimmed = raw.trim()
  if (!trimmed || hasControlChars(trimmed)) return null
  try {
    const parsed = new URL(trimmed)
    if (parsed.protocol === 'https:' && !parsed.username && !parsed.password) {
      return parsed.toString()
    }
    return null
  } catch {
    return null
  }
}

function normalizeTag(tag: string):
  | 'p'
  | 'div'
  | 'span'
  | 'strong'
  | 'em'
  | 'u'
  | 's'
  | 'code'
  | 'pre'
  | 'blockquote'
  | 'ul'
  | 'ol'
  | 'li'
  | 'h1'
  | 'h2'
  | 'h3'
  | 'table'
  | 'tbody'
  | 'tr'
  | 'th'
  | 'td' {
  if (tag === 'b') return 'strong'
  if (tag === 'i') return 'em'
  if (tag === 'del') return 's'
  return tag as
    | 'p'
    | 'div'
    | 'span'
    | 'strong'
    | 'em'
    | 'u'
    | 's'
    | 'code'
    | 'pre'
    | 'blockquote'
    | 'ul'
    | 'ol'
    | 'li'
    | 'h1'
    | 'h2'
    | 'h3'
    | 'table'
    | 'tbody'
    | 'tr'
    | 'th'
    | 'td'
}

export function sanitizeEmailHtml(html: string): SanitizedEmailBody {
  const parser = new DOMParser()
  const doc = parser.parseFromString(html, 'text/html')
  return sanitizeDomChildren(doc.body)
}

export function sanitizeDomChildren(root: Node | null): SanitizedEmailBody {
  let count = 0
  let visited = 0
  let blockedImageCount = 0

  function walk(node: Node, depth: number): SanitizedNode[] {
    if (depth > MAX_DEPTH || count >= MAX_NODES || visited >= MAX_VISITED) return []
    visited += 1

    if (node.nodeType === Node.TEXT_NODE) {
      const text = node.textContent ?? ''
      if (!text) return []
      count += 1
      return [{ kind: 'text', text }]
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return []

    const el = node as Element
    const tag = el.tagName.toLowerCase()
    if (DROP_SUBTREE_TAGS.has(tag)) return []

    if (tag === 'br') {
      count += 1
      return [{ kind: 'br' }]
    }
    if (tag === 'hr') {
      count += 1
      return [{ kind: 'hr' }]
    }
    if (tag === 'img') {
      const safeSrc = sanitizeImageSrc(el.getAttribute('src'))
      if (!safeSrc) return []
      count += 1
      blockedImageCount += 1
      return [{ kind: 'img', src: safeSrc, alt: (el.getAttribute('alt') ?? '').slice(0, 120) }]
    }

    const children: SanitizedNode[] = []
    for (const child of Array.from(el.childNodes)) {
      if (count >= MAX_NODES || visited >= MAX_VISITED) break
      children.push(...walk(child, depth + 1))
    }

    if (tag === 'a') {
      const href = sanitizeLinkHref(el.getAttribute('href'))
      if (!href) return children
      count += 1
      return [{ kind: 'a', href, children }]
    }

    if (ALLOWED_ELEMENT_TAGS.has(tag)) {
      count += 1
      return [{ kind: 'element', tag: normalizeTag(tag), children }]
    }

    return children
  }

  const nodes: SanitizedNode[] = []
  if (root) {
    for (const child of Array.from(root.childNodes)) {
      if (count >= MAX_NODES || visited >= MAX_VISITED) break
      nodes.push(...walk(child, 0))
    }
  }

  return { nodes, blockedImageCount }
}
