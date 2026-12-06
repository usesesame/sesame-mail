import type { MailAddress, MailMessage } from './types'

const LIKELY_ADDRESS = /^[^\s<>,"'\\@;:]+@[^\s<>,"'\\@;:]+\.[^\s<>,"'\\@;:]+$/

export function isLikelyAddress(value: string): boolean {
  return LIKELY_ADDRESS.test(value.trim())
}

export function collectContacts(messages: MailMessage[], ownAddresses: string[], limit = 200): MailAddress[] {
  const own = new Set(ownAddresses.map((address) => address.toLowerCase()))
  const seen = new Map<string, { contact: MailAddress; score: number }>()
  function add(address: MailAddress, weight: number): void {
    const email = address.email.trim()
    const key = email.toLowerCase()
    if (!isLikelyAddress(email) || own.has(key)) return
    const existing = seen.get(key)
    if (existing) existing.score += weight
    else seen.set(key, { contact: { name: address.name && address.name !== email ? address.name : email, email }, score: weight })
  }
  for (const message of messages) {
    if (message.mailbox === 'sent') {
      for (const recipient of [...message.to, ...(message.cc ?? [])]) add(recipient, 3)
    } else if (message.mailbox !== 'trash') {
      add(message.from, 1)
    }
  }
  return [...seen.values()]
    .sort((a, b) => b.score - a.score || a.contact.name.localeCompare(b.contact.name))
    .slice(0, limit)
    .map((entry) => entry.contact)
}
