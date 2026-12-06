export type ThemePreference = 'system' | 'light' | 'dark'
export type RemoteImagePreference = 'ask' | 'never'

export interface MailPreferences {
  theme: ThemePreference
  remoteImages: RemoteImagePreference
  smartCards: boolean
}

export const DEFAULT_PREFERENCES: Readonly<MailPreferences> = Object.freeze({
  theme: 'system',
  remoteImages: 'ask',
  smartCards: true,
})

export const PREFERENCES_STORAGE_KEY = 'sesame-mail.preferences'

const THEMES: readonly ThemePreference[] = ['system', 'light', 'dark']
const REMOTE_IMAGES: readonly RemoteImagePreference[] = ['ask', 'never']
const MAX_STORED_LENGTH = 1024

export function parsePreferences(raw: string | null): MailPreferences {
  const result: MailPreferences = { ...DEFAULT_PREFERENCES }
  if (!raw || raw.length > MAX_STORED_LENGTH) return result
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return result
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result
  const record = parsed as Record<string, unknown>
  if (THEMES.includes(record.theme as ThemePreference)) {
    result.theme = record.theme as ThemePreference
  }
  if (REMOTE_IMAGES.includes(record.remoteImages as RemoteImagePreference)) {
    result.remoteImages = record.remoteImages as RemoteImagePreference
  }
  if (typeof record.smartCards === 'boolean') {
    result.smartCards = record.smartCards
  }
  return result
}

export function loadPreferences(storage: Pick<Storage, 'getItem'> | null): MailPreferences {
  if (!storage) return { ...DEFAULT_PREFERENCES }
  try {
    return parsePreferences(storage.getItem(PREFERENCES_STORAGE_KEY))
  } catch {
    return { ...DEFAULT_PREFERENCES }
  }
}

export function savePreferences(
  storage: Pick<Storage, 'setItem'> | null,
  preferences: MailPreferences,
): boolean {
  if (!storage) return false
  const clean = parsePreferences(JSON.stringify(preferences))
  try {
    storage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify(clean))
    return true
  } catch {
    return false
  }
}

export function resolveTheme(preference: ThemePreference, prefersDark: boolean): 'light' | 'dark' {
  if (preference === 'system') return prefersDark ? 'dark' : 'light'
  return preference
}

export function browserStorage(): Storage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage
  } catch {
    return null
  }
}
