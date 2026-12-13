const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu

export function cleanLine(value: unknown, max: number): string {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
  if (typeof value !== 'string') return ''
  return value
    .slice(0, max * 4)
    .replace(UNSAFE, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}
