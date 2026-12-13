const TRACKING_KEYS = new Set([
  'fbclid',
  'gclid',
  'gclsrc',
  'dclid',
  'gbraid',
  'wbraid',
  'msclkid',
  'yclid',
  'igshid',
  'twclid',
  'ttclid',
  'li_fat_id',
  'mkt_tok',
  'mc_cid',
  'mc_eid',
  '_hsenc',
  '_hsmi',
  '__hssc',
  '__hstc',
  '__hsfp',
  'hsctatracking',
  'vero_conv',
  'vero_id',
  'oly_anon_id',
  'oly_enc_id',
  'rb_clickid',
  's_cid',
  'ss_source',
  'ss_campaign_id',
  '_openstat',
  'wickedid',
  'spm',
  'scm',
  'ef_id',
  'srsltid',
])
const TRACKING_PREFIXES = ['utm_', 'pk_', 'mtm_', 'matomo_', 'piwik_', 'hsa_', 'trk_']

function isTracking(segment: string): boolean {
  const eq = segment.indexOf('=')
  const rawKey = eq >= 0 ? segment.slice(0, eq) : segment
  let key: string
  try {
    key = decodeURIComponent(rawKey.replace(/\+/g, ' ')).trim().toLowerCase()
  } catch {
    return false
  }
  return TRACKING_KEYS.has(key) || TRACKING_PREFIXES.some((prefix) => key.startsWith(prefix))
}

export function cleanLink(href: string): string {
  let url: URL
  try {
    url = new URL(href)
  } catch {
    return href
  }
  if (url.protocol !== 'https:' || !url.search) return href
  const host = url.host
  const segments = url.search.slice(1).split('&')
  const kept = segments.filter((segment) => segment && !isTracking(segment))
  if (kept.length === segments.length) return href
  url.search = kept.length ? `?${kept.join('&')}` : ''
  const cleaned = url.toString()
  return new URL(cleaned).host === host ? cleaned : href
}

export function linkHost(href: string): string {
  try {
    const url = new URL(href)
    return url.protocol === 'mailto:' ? '' : url.hostname
  } catch {
    return ''
  }
}

const SHOWN_HOST = /^(?:https?:\/\/)?((?:[\p{L}\p{N}](?:[\p{L}\p{N}-]{0,61}[\p{L}\p{N}])?\.)+[\p{L}]{2,63})(?::\d{1,5})?(?:[/?#]\S*)?$/iu

function bare(host: string): string {
  return host.toLowerCase().replace(/^www\./, '').replace(/\.$/, '')
}

export function linkMismatch(text: string, href: string): { shown: string; real: string } | null {
  const real = linkHost(href)
  if (!real) return null
  const match = SHOWN_HOST.exec(text.trim().slice(0, 300))
  if (!match) return null
  let shown: string
  try {
    shown = new URL(`https://${match[1]}`).hostname
  } catch {
    return null
  }
  const a = bare(shown)
  const b = bare(real)
  if (a === b || b.endsWith(`.${a}`)) return null
  return { shown: match[1].toLowerCase(), real }
}
