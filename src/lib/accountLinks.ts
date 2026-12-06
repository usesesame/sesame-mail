import { assertSafeEndpoint } from './oidc'

export interface AccountLinks {
  overview: string
  security: string
  sessions: string
  plan: string
  notifications: string
  help: string
}

const PATHS: Readonly<Record<keyof AccountLinks, string>> = {
  overview: '/account',
  security: '/account/security',
  sessions: '/account/sessions',
  plan: '/account/billing',
  notifications: '/account/notifications',
  help: '/support',
}

export function buildAccountLinks(origin: string): AccountLinks | null {
  if (!origin.trim()) return null
  let base: URL
  try {
    base = assertSafeEndpoint(origin.trim())
  } catch {
    return null
  }
  const links = {} as AccountLinks
  for (const key of Object.keys(PATHS) as Array<keyof AccountLinks>) {
    links[key] = new URL(PATHS[key], base.origin).toString()
  }
  return links
}

export function formatStorage(usedBytes: number, quotaBytes: number): string {
  if (!Number.isFinite(usedBytes) || !Number.isFinite(quotaBytes) || quotaBytes <= 0 || usedBytes < 0) {
    return ''
  }
  return `${formatBytes(usedBytes)} of ${formatBytes(quotaBytes)} used`
}

export function formatBytes(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let value = bytes
  let unit = 0
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000
    unit += 1
  }
  const rounded = unit === 0 || value >= 10 ? Math.round(value) : Math.round(value * 10) / 10
  return `${rounded} ${units[unit]}`
}
