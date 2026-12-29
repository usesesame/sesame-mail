const MAX_STYLESHEET = 300_000
const MAX_RULES = 4000
const MAX_SELECTOR = 2000

const ALLOWED = new Set([
  'background-color', 'background-image', 'background-position', 'background-position-x', 'background-position-y', 'background-repeat', 'background-repeat-x', 'background-repeat-y', 'background-size',
  'box-shadow', 'box-sizing', 'caption-side', 'clear', 'color', 'direction', 'display', 'empty-cells', 'float', 'height', 'letter-spacing', 'line-height', 'list-style-position', 'list-style-type',
  'max-height', 'max-width', 'min-height', 'min-width', 'opacity', 'overflow-wrap', 'overflow-x', 'overflow-y', 'table-layout', 'text-align', 'text-indent', 'text-overflow', 'text-transform',
  'unicode-bidi', 'vertical-align', 'visibility', 'white-space', 'white-space-collapse', 'text-wrap-mode', 'width', 'word-break', 'word-spacing',
  'align-content', 'align-items', 'align-self', 'justify-content', 'order', 'row-gap', 'column-gap',
])
const ALLOWED_GROUPS = /^(?:border|margin|padding|font|flex|text-decoration)-/
const LOADS_OR_ESCAPES = /\\|(?:url|src|image|image-set|cross-fade|element|paint|var|env|attr|expression)\s*\(/i
const COLOURS = new Set(['color', 'background-color', 'background-image'])
const CLEAR = /^(?:transparent|initial|inherit|unset|none|currentcolor|rgba\(0, 0, 0, 0\))$/i
const OUTSIDE = /:host|::slotted|::part|:root/i

export interface Declaration {
  property: string
  value: string
  important: boolean
}

export function safeDeclarations(style: CSSStyleDeclaration): Declaration[] {
  return Array.from(style).flatMap((property) => {
    if (!ALLOWED.has(property) && !ALLOWED_GROUPS.test(property)) return []
    const value = style.getPropertyValue(property)
    if (!value || LOADS_OR_ESCAPES.test(value) || (property.startsWith('margin-') && value.includes('-'))) return []
    return [{ property, value, important: style.getPropertyPriority(property) === 'important' }]
  })
}

export function readStyle(raw: string): Declaration[] {
  const style = document.createElement('i').style
  style.cssText = raw
  return safeDeclarations(style)
}

export function setsColour(declarations: readonly Declaration[]): boolean {
  return declarations.some(({ property, value }) => COLOURS.has(property) && !CLEAR.test(value))
}

function oneQuery(query: string): string[] | null {
  const parts = query.trim().toLowerCase().split(/\s+and\s+/)
  const widths: string[] = []
  for (const part of parts) {
    if (/^(?:only\s+)?(?:screen|all)$/.test(part)) continue
    const scheme = /^\(\s*prefers-color-scheme\s*:\s*(dark|light)\s*\)$/.exec(part)
    if (scheme) {
      if (scheme[1] === 'dark') return null
      continue
    }
    const width = /^\(\s*(min|max)-(?:device-)?width\s*:\s*(\d+(?:\.\d+)?(?:px|em|rem))\s*\)$/.exec(part)
    if (!width) return null
    widths.push(`(${width[1]}-width: ${width[2]})`)
  }
  return widths
}

export function containerQuery(media: string): { applies: boolean; condition: string } {
  const queries = media.split(',').map((query) => oneQuery(query)).filter((query) => query !== null)
  if (!queries.length) return { applies: false, condition: '' }
  if (queries.some((query) => !query.length)) return { applies: true, condition: '' }
  return { applies: true, condition: queries.map((query) => query.length > 1 ? `(${query.join(' and ')})` : query[0]).join(' or ') }
}

export interface SourceStylesheet {
  text: string
  media: string
}

export interface SafeStylesheet {
  css: string
  colours: boolean
}

export function safeStylesheet(sources: readonly SourceStylesheet[]): SafeStylesheet {
  const result: SafeStylesheet = { css: '', colours: false }
  if (sources.reduce((length, { text }) => length + text.length, 0) > MAX_STYLESHEET) return result
  let left = MAX_RULES

  function rules(list: CSSRuleList): string {
    let css = ''
    for (const rule of Array.from(list)) {
      if (left <= 0) break
      left -= 1
      if (rule instanceof CSSStyleRule) {
        const declarations = rule.selectorText.length > MAX_SELECTOR || rule.selectorText.includes('\\') || OUTSIDE.test(rule.selectorText) ? [] : safeDeclarations(rule.style)
        if (!declarations.length) continue
        result.colours ||= setsColour(declarations)
        css += `${rule.selectorText}{${declarations.map(({ property, value, important }) => `${property}:${value}${important ? '!important' : ''}`).join(';')}}\n`
      } else if (rule instanceof CSSMediaRule) {
        css += within(rule.media.mediaText, rule.cssRules)
      }
    }
    return css
  }

  function within(media: string, list: CSSRuleList): string {
    const { applies, condition } = containerQuery(media)
    if (!applies) return ''
    const css = rules(list)
    return css && condition ? `@container ${condition}{${css}}\n` : css
  }

  for (const { text, media } of sources) {
    if (!text.trim()) continue
    const sheet = new CSSStyleSheet()
    try {
      sheet.replaceSync(text.replaceAll('<!--', '').replaceAll('-->', ''))
    } catch {
      continue
    }
    result.css += within(media.trim() || 'all', sheet.cssRules)
  }
  return result
}
