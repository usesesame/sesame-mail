export type AfterConfirming =
  | { account: string; next: 'app-password'; label: string }
  | { account: string; next: 'mail'; messageId: string; folderId: string }
  | { account: string; next: 'encryption' }

const AFTER_CONFIRMING_KEY = 'sesame-mail.after-confirming'
const MAX_LABEL_LENGTH = 80

export function keepForAfterConfirming(plan: AfterConfirming): void {
  window.sessionStorage.setItem(AFTER_CONFIRMING_KEY, JSON.stringify(plan))
}

export function takeAfterConfirming(): AfterConfirming | null {
  try {
    const storage = window.sessionStorage
    const kept = storage.getItem(AFTER_CONFIRMING_KEY)
    storage.removeItem(AFTER_CONFIRMING_KEY)
    const plan = JSON.parse(kept ?? 'null') as Record<string, unknown> | null
    if (typeof plan?.account !== 'string' || !plan.account) return null
    const { account, next, label, messageId, folderId } = plan
    if (next === 'encryption') return { account, next }
    if (next === 'mail' && typeof messageId === 'string' && typeof folderId === 'string') return { account, next, messageId, folderId }
    if (next === 'app-password' && typeof label === 'string' && label && label.length <= MAX_LABEL_LENGTH) return { account, next, label }
    return null
  } catch {
    return null
  }
}
