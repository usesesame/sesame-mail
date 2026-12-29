export function contentId(raw: string | null | undefined): string {
  const value = (raw ?? '').trim().replace(/^<(.*)>$/, '$1')
  return value.length <= 998 && !/\s/.test(value) ? value : ''
}
