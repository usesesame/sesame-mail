import { describe, expect, it } from 'vitest'
import { sanitizeEmailHtml, sanitizeImageSrc, sanitizeLinkHref } from '../src/lib/sanitize'

describe('HTML email sanitization', () => {
  it('strips scripts, iframes, svgs, forms, and event handlers while preserving safe prose', () => {
    const hostile = [
      '<p onclick="alert(1)">Hello <strong>Mira</strong></p>',
      '<script>window.__xss = 1</script>',
      '<iframe src="https://evil.invalid/frame"></iframe>',
      '<svg onload="alert(2)"><path d="M0 0h10"/></svg>',
      '<form action="https://evil.invalid/steal"><input name="pw"/></form>',
      '<a href="javascript:alert(3)">Bad link</a>',
      '<a href="https://usesesame.test/docs">Good link</a>',
      '<a href="mailto:hello@example.test">Mail link</a>',
    ].join('')

    const result = sanitizeEmailHtml(hostile)
    const serialized = JSON.stringify(result.nodes)
    expect(serialized).not.toContain('script')
    expect(serialized).not.toContain('iframe')
    expect(serialized).not.toContain('svg')
    expect(serialized).not.toContain('form')
    expect(serialized).not.toContain('javascript:')
    expect(serialized).not.toContain('alert(')
    expect(serialized).toContain('Hello ')
    expect(serialized).toContain('Mira')
    expect(serialized).toContain('https://usesesame.test/docs')
    expect(serialized).toContain('mailto:hello@example.test')
  })

  it('blocks remote tracking pixels by counting https images and rejecting non-https or credentialed URLs', () => {
    const html = [
      '<p>Order shipped</p>',
      '<img src="https://tracker.invalid/pixel.gif" alt="pixel">',
      '<img src="http://insecure.invalid/a.png" alt="http">',
      '<img src="data:image/png;base64,AAAA" alt="data">',
      '<img src="https://user:pass@tracker.invalid/b.png" alt="cred">',
    ].join('')

    const result = sanitizeEmailHtml(html)
    expect(result.blockedImageCount).toBe(1)
    expect(sanitizeImageSrc('http://insecure.invalid/a.png')).toBeNull()
    expect(sanitizeImageSrc('https://user:pass@tracker.invalid/b.png')).toBeNull()
    expect(sanitizeLinkHref('javascript:void(0)')).toBeNull()
    expect(sanitizeLinkHref('https://example.test/ok\nEvil')).toBeNull()
    expect(sanitizeLinkHref('https://trusted.test@evil.invalid/phish')).toBeNull()
  })

  it('bounds deeply nested markup without throwing', () => {
    const deep = '<div>'.repeat(80) + 'inner' + '</div>'.repeat(80)
    const result = sanitizeEmailHtml(deep)
    expect(result.nodes.length).toBeGreaterThan(0)
  })
})
