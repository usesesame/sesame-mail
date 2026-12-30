import { cleanIdentityInput, type JmapClient, type MailIdentity } from './jmap'
import type { NoticeCenter } from './notices.svelte'
import type { SessionGuard } from './sessionGuard'

export interface SenderDetailsDeps {
  client: () => JmapClient | null
  primaryAddress: () => string
  notices: NoticeCenter
  guard: SessionGuard
}

export class SenderDetails {
  identities = $state<MailIdentity[]>([])
  selectedId = $state('')
  name = $state('')
  signature = $state('')
  nameDraft = $state('')
  signatureDraft = $state('')
  busy = $state(false)
  error = $state('')
  private readonly deps: SenderDetailsDeps

  constructor(deps: SenderDetailsDeps, name = '') {
    this.deps = deps
    this.name = name
    this.nameDraft = name
  }

  load(identities: MailIdentity[]): void {
    this.identities = identities
    const primary = this.primary()
    this.selectedId = primary?.id ?? ''
    this.name = primary?.name ?? ''
    this.signature = primary?.textSignature ?? ''
    this.nameDraft = this.name
    this.signatureDraft = this.signature
  }

  reset(): void {
    this.load([])
    this.error = ''
  }

  forAddress(address: string): MailIdentity | undefined {
    const wanted = address.trim().toLowerCase()
    return this.identities.find((item) => item.email.toLowerCase() === wanted)
  }

  choose(id: string): void {
    const identity = this.identities.find((item) => item.id === id)
    if (!identity) return
    this.selectedId = id
    this.nameDraft = identity.name
    this.signatureDraft = identity.textSignature
    this.error = ''
  }

  async save(): Promise<void> {
    const { notices, guard } = this.deps
    const client = this.deps.client()
    this.error = ''
    let clean: { name: string; textSignature: string }
    try {
      clean = cleanIdentityInput({ name: this.nameDraft, textSignature: this.signatureDraft })
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Unable to save.'
      return
    }
    if (client) {
      if (!this.selectedId) {
        this.error = 'No sending identity is available for this mailbox yet.'
        return
      }
      const gen = guard.snapshot()
      this.busy = true
      try {
        await client.updateIdentity(this.selectedId, clean)
      } catch (err) {
        if (guard.isCurrent(gen)) this.error = err instanceof Error ? err.message : 'Unable to save.'
        return
      } finally {
        this.busy = false
      }
      if (!guard.isCurrent(gen)) return
    }
    this.identities = this.identities.map((item) => (item.id === this.selectedId ? { ...item, ...clean } : item))
    if (!client || this.selectedId === this.primary()?.id) {
      this.name = clean.name
      this.signature = clean.textSignature
    }
    this.nameDraft = clean.name
    this.signatureDraft = clean.textSignature
    notices.show('Name and signature saved.')
  }

  private primary(): MailIdentity | undefined {
    return this.forAddress(this.deps.primaryAddress()) ?? this.identities[0]
  }
}
