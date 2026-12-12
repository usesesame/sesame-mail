import { sanitizeDomChildren, sanitizeEmailHtml, sanitizeLinkHref } from './sanitize'
import type { MailMessage, SanitizedNode } from './types'

const BLOCK_TAGS = new Set(['p', 'div', 'blockquote', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'pre', 'table', 'tr'])

export function escapeHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function nodesToHtml(nodes: SanitizedNode[]): string {
  let out = ''
  for (const node of nodes) {
    if (node.kind === 'text') out += escapeHtml(node.text)
    else if (node.kind === 'br') out += '<br>'
    else if (node.kind === 'hr') out += '<hr>'
    else if (node.kind === 'img') continue
    else if (node.kind === 'a') {
      const href = sanitizeLinkHref(node.href)
      const inner = nodesToHtml(node.children)
      out += href ? `<a href="${escapeHtml(href)}">${inner}</a>` : inner
    } else {
      out += `<${node.tag}>${nodesToHtml(node.children)}</${node.tag}>`
    }
  }
  return out
}

function nodesToText(nodes: SanitizedNode[], listDepth = 0): string {
  let out = ''
  for (const node of nodes) {
    if (node.kind === 'text') out += node.text
    else if (node.kind === 'br') out += '\n'
    else if (node.kind === 'hr') out += '\n---\n'
    else if (node.kind === 'img') continue
    else if (node.kind === 'a') {
      const inner = nodesToText(node.children, listDepth)
      out += inner && inner !== node.href.replace(/^mailto:/, '') ? `${inner} <${node.href}>` : inner
    } else if (node.tag === 'li') {
      out += `\n${'  '.repeat(Math.max(0, listDepth - 1))}- ${nodesToText(node.children, listDepth).trim()}`
    } else if (node.tag === 'ul' || node.tag === 'ol') {
      out += `${nodesToText(node.children, listDepth + 1)}\n`
    } else if (node.tag === 'blockquote') {
      const inner = nodesToText(node.children, listDepth).trim()
      out += `\n${inner.split('\n').map((line) => `> ${line}`).join('\n')}\n`
    } else if (BLOCK_TAGS.has(node.tag)) {
      out += `\n${nodesToText(node.children, listDepth)}\n`
    } else {
      out += nodesToText(node.children, listDepth)
    }
  }
  return out
}

function tidyText(text: string): string {
  return text
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

export interface ComposedBody {
  html: string
  text: string
}

function serializeNodes(nodes: SanitizedNode[]): ComposedBody {
  return { html: nodesToHtml(nodes), text: tidyText(nodesToText(nodes)) }
}

export function serializeComposerHtml(rawHtml: string): ComposedBody {
  return serializeNodes(sanitizeEmailHtml(rawHtml).nodes)
}

export function serializeEditorContent(root: Node): ComposedBody {
  return serializeNodes(sanitizeDomChildren(root).nodes)
}

function appendNode(doc: Document, parent: Node, node: SanitizedNode): void {
  if (node.kind === 'text') parent.appendChild(doc.createTextNode(node.text))
  else if (node.kind === 'br' || node.kind === 'hr') parent.appendChild(doc.createElement(node.kind))
  else if (node.kind === 'img') return
  else if (node.kind === 'a') {
    const href = sanitizeLinkHref(node.href)
    const target = href ? doc.createElement('a') : parent
    if (href) (target as HTMLAnchorElement).setAttribute('href', href)
    for (const child of node.children) appendNode(doc, target, child)
    if (target !== parent) parent.appendChild(target)
  } else {
    const element = doc.createElement(node.tag)
    for (const child of node.children) appendNode(doc, element, child)
    parent.appendChild(element)
  }
}

export function sanitizedFragment(doc: Document, nodes: SanitizedNode[]): DocumentFragment {
  const fragment = doc.createDocumentFragment()
  for (const node of nodes) appendNode(doc, fragment, node)
  return fragment
}

export function fillEditor(editor: HTMLElement, rawHtml: string): void {
  editor.replaceChildren(sanitizedFragment(editor.ownerDocument, sanitizeEmailHtml(rawHtml).nodes))
}

export function insertIntoEditor(editor: HTMLElement, nodes: SanitizedNode[], range: Range | null): void {
  const fragment = sanitizedFragment(editor.ownerDocument, nodes)
  const last = fragment.lastChild
  if (!range || !editor.contains(range.commonAncestorContainer)) {
    editor.appendChild(fragment)
    return
  }
  range.deleteContents()
  range.insertNode(fragment)
  if (last) {
    const selection = editor.ownerDocument.getSelection()
    const after = editor.ownerDocument.createRange()
    after.setStartAfter(last)
    after.collapse(true)
    selection?.removeAllRanges()
    selection?.addRange(after)
  }
}

export function plainTextToHtml(text: string): string {
  return text
    .split(/\n{2,}/)
    .map((para) => `<p>${escapeHtml(para).replaceAll('\n', '<br>')}</p>`)
    .join('')
}

export function signatureHtml(signature: string): string {
  const clean = signature.trim()
  if (!clean) return ''
  return `<p data-signature>-- <br>${escapeHtml(clean).replaceAll('\n', '<br>')}</p>`
}

function quoteHeader(message: MailMessage): string {
  const when = new Date(message.receivedAt)
  const date = Number.isNaN(when.getTime()) ? message.receivedAt : when.toUTCString()
  return `On ${date}, ${message.from.name || message.from.email} wrote:`
}

export function buildReplyQuote(message: MailMessage): ComposedBody {
  const source = message.htmlBody && !message.pgpArmor && !message.pgpBlobId ? serializeComposerHtml(message.htmlBody) : null
  const originalText = source?.text ?? message.textBody.trim()
  const header = quoteHeader(message)
  const quotedHtml = source?.html ?? plainTextToHtml(originalText)
  return {
    html: `<p>${escapeHtml(header)}</p><blockquote>${quotedHtml}</blockquote>`,
    text: `${header}\n${originalText.split('\n').map((line) => `> ${line}`).join('\n')}`,
  }
}

export function buildForwardQuote(message: MailMessage): ComposedBody {
  const source = message.htmlBody && !message.pgpArmor && !message.pgpBlobId ? serializeComposerHtml(message.htmlBody) : null
  const originalText = source?.text ?? message.textBody.trim()
  const when = new Date(message.receivedAt)
  const date = Number.isNaN(when.getTime()) ? message.receivedAt : when.toUTCString()
  const sender = message.from.name ? `${message.from.name} <${message.from.email}>` : message.from.email
  const lines = [
    'Forwarded message',
    `From: ${sender}`,
    `Date: ${date}`,
    `Subject: ${message.subject}`,
    `To: ${message.to.map((item) => item.email).join(', ')}`,
  ]
  const quotedHtml = source?.html ?? plainTextToHtml(originalText)
  return {
    html: `<p>${lines.map((line) => escapeHtml(line)).join('<br>')}</p><blockquote>${quotedHtml}</blockquote>`,
    text: `${lines.join('\n')}\n\n${originalText}`,
  }
}

const ATTACHMENT_HINT = /\b(attached|attachment|attachments|attaching|enclosed)\b/i

export function mentionsAttachment(text: string): boolean {
  return ATTACHMENT_HINT.test(text)
}
