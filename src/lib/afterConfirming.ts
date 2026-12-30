export type AfterConfirming = { account: string; next: 'app-password'; label: string } | { account: string; next: 'mail' | 'encryption' }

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
    const plan = JSON.parse(kept ?? 'null') as { account?: unknown; next?: unknown; label?: unknown } | null
    if (typeof plan?.account !== 'string' || !plan.account) return null
    const { account, next, label } = plan
    if (next === 'mail' || next === 'encryption') return { account, next }
    if (next === 'app-password' && typeof label === 'string' && label && label.length <= MAX_LABEL_LENGTH) return { account, next, label }
    return null
  } catch {
    return null
  }
}
