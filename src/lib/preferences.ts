export type ThemePreference = 'system' | 'light' | 'dark'
export type RemoteImagePreference = 'ask' | 'never'
export type ComposeMode = 'docked' | 'expanded'

export const UNDO_SEND_CHOICES: readonly number[] = [0, 5, 10, 20, 30]
export const LIST_WIDTH_MIN = 280
export const LIST_WIDTH_MAX = 560
export const LIST_WIDTH_DEFAULT = 360

export interface MailPreferences {
  theme: ThemePreference
  remoteImages: RemoteImagePreference
  smartCards: boolean
  composeMode: ComposeMode
  undoSendSeconds: number
  sidebarCollapsed: boolean
  listWidth: number
  notifications: boolean
  lockOnClose: boolean
}

export const DEFAULT_PREFERENCES: Readonly<MailPreferences> = Object.freeze({
  theme: 'system',
  remoteImages: 'ask',
  smartCards: true,
  composeMode: 'docked',
  undoSendSeconds: 10,
  sidebarCollapsed: false,
  listWidth: LIST_WIDTH_DEFAULT,
  notifications: false,
  lockOnClose: false,
})

const COMPOSE_MODES: readonly ComposeMode[] = ['docked', 'expanded']

export function clampListWidth(value: number): number {
  if (!Number.isFinite(value)) return LIST_WIDTH_DEFAULT
  return Math.min(LIST_WIDTH_MAX, Math.max(LIST_WIDTH_MIN, Math.round(value)))
}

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
  if (COMPOSE_MODES.includes(record.composeMode as ComposeMode)) {
    result.composeMode = record.composeMode as ComposeMode
  }
  if (typeof record.undoSendSeconds === 'number' && UNDO_SEND_CHOICES.includes(record.undoSendSeconds)) {
    result.undoSendSeconds = record.undoSendSeconds
  }
  if (typeof record.sidebarCollapsed === 'boolean') {
    result.sidebarCollapsed = record.sidebarCollapsed
  }
  if (typeof record.listWidth === 'number' && Number.isFinite(record.listWidth)) {
    result.listWidth = clampListWidth(record.listWidth)
  }
  if (typeof record.notifications === 'boolean') {
    result.notifications = record.notifications
  }
  const lockOnClose = record.lockOnClose ?? record.lockWhenIdle
  if (typeof lockOnClose === 'boolean') {
    result.lockOnClose = lockOnClose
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
