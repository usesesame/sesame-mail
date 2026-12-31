import type { StoredMessage } from './e2ee'
import type { JmapEmailRecord } from './jmap'

export const SENT_COPY_KEYWORD = '$sesame_sent_copy'
export const COPY_PENDING_KEYWORD = '$sesame_copy_pending'
export const COPY_WAITING_KEYWORD = '$sesame_copy_waiting'
export const UNFINISHED_COPY_AGE_MS = 10 * 60 * 1000
export const COPY_RETRY_MS = 60 * 1000
export const COPY_RETRY_MAX_MS = 60 * 60 * 1000
export const HELD_PREFIX = '$sesame_held_'
const KEY_PREFIX = '$sesame_key_'
const OWN_KEYWORDS = [SENT_COPY_KEYWORD, COPY_PENDING_KEYWORD, COPY_WAITING_KEYWORD, '$hasattachment', '$hasnoattachment']
const HELD_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/
const LISTED_COPIES = 100
const COPIES_PER_ROUND = 20
const ATTEMPTS = 8
const FAMILY_PROPERTIES = ['id', 'threadId', 'messageId', 'mailboxIds', 'keywords']
const UNFINISHED_PROPERTIES = [...FAMILY_PROPERTIES, 'blobId', 'from', 'to', 'cc', 'bcc', 'inReplyTo', 'references', 'subject', 'sentAt', 'receivedAt']

export type CopyRecord = JmapEmailRecord & { sentAt?: string }
type SettleMode = 'now' | 'held' | 'later' | 'tidy'

export interface Sealer {
  fingerprint: string
  seal(message: StoredMessage): Promise<string | null>
}

type Responses = Array<[string, Record<string, unknown>, string]>
type SubmissionState = 'pending' | 'final' | 'canceled'

export interface CopyMailboxes {
  drafts: string
  sent: string
  trash?: string
}

export interface CopyTransport {
  accountId(): Promise<string>
  call(methodCalls: unknown[][]): Promise<Responses>
  isSafeId(id: string): boolean
  read(item: CopyRecord): Promise<StoredMessage | null>
  upload(raw: string): Promise<string>
}

export interface Placement {
  mailboxIds: Record<string, boolean>
  keywords: Record<string, boolean>
}

interface Settlement {
  original: string
  copy: string
  key: string
  placed: Placement
  mode: SettleMode
  mailboxes: CopyMailboxes
}

interface Family {
  state: string
  original: CopyRecord | undefined
  copies: CopyRecord[]
}

interface Changes {
  state?: string
  update?: Record<string, Record<string, unknown>>
  destroy?: string[]
}

interface Unfinished {
  marked?: CopyRecord
  copy?: CopyRecord
}

interface Round {
  mailboxes: CopyMailboxes
  sealer: () => Promise<Sealer | null>
}

export interface Reclaimed {
  emailId: string | null
  placed: boolean
  copyLeft: boolean
}

export interface FinishRequest {
  mailboxes: CopyMailboxes
  sealer: () => Promise<Sealer | null>
  isOpen?: (emailId: string) => boolean
  now?: Date
}

class CopyRefusedError extends Error {
  readonly type: string

  constructor(type: string) {
    super('The encrypted copy could not be saved.')
    this.name = 'CopyRefusedError'
    this.type = type
  }
}

function heldKeyword(emailId: string): string {
  return `${HELD_PREFIX}${emailId}`
}

function isBookkeeping(keyword: string): boolean {
  return OWN_KEYWORDS.includes(keyword) || keyword.startsWith(HELD_PREFIX) || keyword.startsWith(KEY_PREFIX)
}

export function keyKeyword(fingerprint: string): string {
  return `${KEY_PREFIX}${fingerprint.toLowerCase()}`
}

function keyOf(item: CopyRecord): string {
  return Object.keys(item.keywords ?? {}).find((keyword) => keyword.startsWith(KEY_PREFIX)) ?? ''
}

function only(record: Record<string, boolean> | undefined, keep: (key: string) => boolean): Record<string, boolean> {
  return Object.fromEntries(Object.entries(record ?? {}).filter(([key, value]) => value && keep(key)))
}

function placementOf(item: CopyRecord): Placement {
  return { mailboxIds: only(item.mailboxIds, () => true), keywords: only(item.keywords, (key) => !isBookkeeping(key)) }
}

function samePlacement(a: Placement, b: Placement): boolean {
  const flat = ({ mailboxIds, keywords }: Placement): string => JSON.stringify([Object.keys(mailboxIds).sort(), Object.keys(keywords).sort()])
  return flat(a) === flat(b)
}

function isMarked(item: CopyRecord): boolean {
  return Boolean(item.keywords?.[COPY_PENDING_KEYWORD])
}

function trackingOf(item: CopyRecord): string[] {
  return Object.keys(item.keywords ?? {}).filter((key) => key === COPY_WAITING_KEYWORD || key.startsWith(HELD_PREFIX))
}

function originalOf(item: CopyRecord): string {
  return trackingOf(item).find((key) => key.startsWith(HELD_PREFIX))?.slice(HELD_PREFIX.length) ?? ''
}

function isDraftIn(item: CopyRecord, mailboxId: string): boolean {
  const boxes = Object.keys(placementOf(item).mailboxIds)
  return boxes.length === 1 && boxes[0] === mailboxId && Boolean(item.keywords?.$draft) && !isMarked(item) && !trackingOf(item).length
}

function movedTo(item: CopyRecord, mailboxId: string): Placement {
  const keywords = only(item.keywords, (key) => key !== COPY_PENDING_KEYWORD && key !== COPY_WAITING_KEYWORD && !key.startsWith(HELD_PREFIX))
  return { mailboxIds: { [mailboxId]: true }, keywords }
}

function draftIn(item: CopyRecord, mailboxId: string): Record<string, unknown> {
  const { mailboxIds, keywords } = movedTo(item, mailboxId)
  return { mailboxIds, keywords: { ...keywords, $draft: true } }
}

function listOf<T>(responses: Responses, tag: string): T[] {
  const list = responses.find((entry) => entry[2] === tag)?.[1]?.list
  return Array.isArray(list) ? (list as T[]) : []
}

export class SentCopies {
  private readonly transport: CopyTransport
  private readonly resting = new Map<string, { until: number; delay: number }>()
  private readonly finalSince = new Map<string, number>()
  private fullUntil = 0

  constructor(transport: CopyTransport) {
    this.transport = transport
  }

  async place(input: { original: string; blobId: string; fingerprint: string; placed: Placement; held: boolean; mailboxes: CopyMailboxes }): Promise<{ id: string | null; finished: boolean }> {
    const { original, placed, held, mailboxes } = input
    const key = keyKeyword(input.fingerprint)
    const copy = await this.save(original, input.blobId, key, placed).catch(async () => {
      const family = await this.family(original, []).catch(() => null)
      return family?.copies.find((item) => keyOf(item) === key)?.id ?? null
    })
    if (!copy) return { id: null, finished: false }
    return this.settle({ original, copy, key, placed, mode: held ? 'held' : 'now', mailboxes }).catch(() => ({ id: copy, finished: false }))
  }

  async reclaim(input: { original: string; emailId: string; mailboxes: CopyMailboxes }): Promise<Reclaimed> {
    const { original, mailboxes } = input
    const known = new Set([original, input.emailId])
    let emailId: string | null = input.emailId
    let placed = false
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const family = await this.family(original, [...known]).catch(() => null)
      if (!family) continue
      const keep = family.original ?? family.copies[0]
      if (!keep) {
        const held = await this.heldCopies([original]).catch(() => null)
        const found = held?.get(original)?.id
        if (found && !known.has(found)) known.add(found)
        else if (held) return { emailId: null, placed: true, copyLeft: false }
        continue
      }
      for (const item of family.copies) known.add(item.id)
      emailId = keep.id
      placed = isDraftIn(keep, mailboxes.drafts)
      if (!placed) {
        const state = attempt < ATTEMPTS / 2 ? family.state : undefined
        await this.change({ state, update: { [keep.id]: draftIn(keep, mailboxes.drafts) } })
        continue
      }
      const aside = mailboxes.trash || mailboxes.drafts
      const extra = family.copies.filter((item) => item.id !== keep.id && !isDraftIn(item, aside))
      if (!extra.length) return { emailId, placed: true, copyLeft: false }
      await this.change({ state: family.state, update: Object.fromEntries(extra.map((item) => [item.id, draftIn(item, aside)])) })
    }
    return { emailId, placed, copyLeft: placed }
  }

  async finish(input: FinishRequest): Promise<number> {
    const now = (input.now ?? new Date()).getTime()
    if (this.fullUntil > now && this.fullUntil <= now + COPY_RETRY_MAX_MS) return 0
    const unfinished = await this.unfinished(now)
    if (!unfinished.size) return 0
    const states = await this.submissionStates([...unfinished.keys()])
    let sealer: Promise<Sealer | null> | undefined
    const round: Round = { mailboxes: input.mailboxes, sealer: () => (sealer ??= input.sealer()) }
    let changed = 0
    let tried = 0
    for (const [original, item] of unfinished) {
      if (states.get(original) === 'pending' || this.isResting(original, now)) continue
      if ([original, item.copy?.id].some((id) => id && input.isOpen?.(id))) continue
      if ((tried += 1) > COPIES_PER_ROUND) break
      try {
        const outcome = await this.finishOne(original, item, round, now)
        if (outcome === 'changed') changed += 1
        if (outcome === 'failed') this.rest(original, now)
        else this.resting.delete(original)
      } catch (err) {
        this.rest(original, now)
        if (err instanceof CopyRefusedError && err.type === 'overQuota') {
          this.fullUntil = now + COPY_RETRY_MAX_MS
          break
        }
      }
    }
    return changed
  }

  async heldCopies(emailIds: string[]): Promise<Map<string, CopyRecord>> {
    const tags = new Map(emailIds.filter((id) => HELD_ID_PATTERN.test(id)).map((id) => [heldKeyword(id), id]))
    if (!tags.size) return new Map()
    const accountId = await this.transport.accountId()
    const responses = await this.transport.call([
      ['Email/query', { accountId, filter: { operator: 'OR', conditions: [...tags.keys()].map((hasKeyword) => ({ hasKeyword })) }, limit: LISTED_COPIES }, 'q2'],
      ['Email/get', { accountId, '#ids': { resultOf: 'q2', name: 'Email/query', path: '/ids' }, properties: ['id', 'subject', 'to', 'keywords'] }, 'g2'],
    ])
    const found = new Map<string, CopyRecord>()
    for (const item of listOf<CopyRecord>(responses, 'g2')) {
      if (typeof item.id !== 'string' || !this.transport.isSafeId(item.id)) continue
      for (const key of Object.keys(item.keywords ?? {})) {
        const original = tags.get(key)
        if (original) found.set(original, item)
      }
    }
    return found
  }

  private async finishOne(original: string, item: Unfinished, round: Round, now: number): Promise<'changed' | 'quiet' | 'failed'> {
    const { mailboxes } = round
    const state = await this.submissionState(original)
    if (state === 'pending') return 'quiet'
    if (state === 'canceled') {
      const { placed, copyLeft } = await this.reclaim({ original, emailId: item.copy?.id ?? original, mailboxes })
      return placed && !copyLeft ? 'changed' : 'failed'
    }
    const before = await this.family(original, item.copy ? [item.copy.id] : [])
    if (!before.original || !isMarked(before.original)) {
      if (!item.copy) return 'quiet'
      const since = this.finalSince.get(original) ?? now
      this.finalSince.set(original, since)
      const mode = Math.abs(now - since) >= COPY_RETRY_MS ? 'tidy' : 'later'
      const settled = await this.settle({ original, copy: item.copy.id, key: keyOf(item.copy), placed: placementOf(item.copy), mode, mailboxes })
      return settled.finished ? 'quiet' : 'failed'
    }
    const sealer = await round.sealer()
    if (!sealer) return 'failed'
    const key = keyKeyword(sealer.fingerprint)
    const reusable = ({ copies }: Family): string | undefined => copies.find((entry) => keyOf(entry) === key)?.id
    let copy = reusable(before)
    let placed = placementOf(before.original)
    if (!copy) {
      if (!item.marked) return 'quiet'
      const message = await this.transport.read(item.marked)
      const sealed = message && (await sealer.seal(message))
      if (!sealed) return 'failed'
      const blobId = await this.transport.upload(sealed)
      const latest = await this.family(original, [])
      if (!latest.original || !isMarked(latest.original)) return 'quiet'
      placed = placementOf(latest.original)
      copy = reusable(latest) ?? (await this.save(original, blobId, key, placed, item.marked.receivedAt))
    }
    const settled = await this.settle({ original, copy, key, placed, mode: 'later', mailboxes })
    return settled.finished ? 'changed' : 'failed'
  }

  private async settle(input: Settlement): Promise<{ id: string | null; finished: boolean }> {
    const { original, copy, key, placed, mode, mailboxes } = input
    for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
      const { state, copies, original: left } = await this.family(original, [copy])
      if (left && !isMarked(left)) {
        if (!copies.some((item) => item.id === copy)) return { id: left.id, finished: true }
        await this.change({ state, destroy: [copy] })
        continue
      }
      const matching = copies.filter((item) => keyOf(item) === key)
      const kept = matching[0]
      if (!kept) return { id: left?.id ?? copies[0]?.id ?? null, finished: !left }
      const moved = matching.find((item) => !samePlacement(placementOf(item), placed)) ?? kept
      const wanted = placementOf(left ?? moved)
      if (!samePlacement(placementOf(kept), wanted)) {
        const keywords = { ...wanted.keywords, ...only(kept.keywords, isBookkeeping) }
        await this.change({ state, update: { [kept.id]: { mailboxIds: wanted.mailboxIds, keywords } } })
        continue
      }
      const destroy = [...(left ? [left.id] : []), ...matching.slice(1).map((item) => item.id)]
      const untracked = mode === 'now' || (mode === 'tidy' && !destroy.length) ? trackingOf(kept) : []
      const settled = !destroy.length && !untracked.length
      if (mode === 'held' ? !left : mode !== 'now' && !settled) {
        const submission = await this.submissionState(original)
        if (submission === 'pending' && mode !== 'held') return { id: kept.id, finished: false }
        if (submission === 'canceled') {
          const { emailId, placed: returned, copyLeft } = await this.reclaim({ original, emailId: kept.id, mailboxes })
          return { id: emailId, finished: returned && !copyLeft }
        }
      }
      if (settled) return { id: kept.id, finished: true }
      const { trash } = mailboxes
      const unusable = left && mode === 'later' && trash ? copies.filter((item) => keyOf(item) !== key) : []
      const update = Object.fromEntries<Record<string, unknown>>([
        ...unusable.map((item): [string, Record<string, unknown>] => [item.id, { ...movedTo(item, trash as string) }]),
        ...(untracked.length ? [[kept.id, Object.fromEntries(untracked.map((keyword) => [`keywords/${keyword}`, null]))] as [string, Record<string, unknown>]] : []),
      ])
      if (await this.change({ state, update, destroy })) return { id: kept.id, finished: true }
    }
    return { id: copy, finished: false }
  }

  private async family(original: string, known: string[]): Promise<Family> {
    const accountId = await this.transport.accountId()
    const responses = await this.transport.call([
      ['Email/get', { accountId, ids: [...new Set([original, ...known])], properties: FAMILY_PROPERTIES }, 'e0'],
      ['Thread/get', { accountId, '#ids': { resultOf: 'e0', name: 'Email/get', path: '/list/*/threadId' } }, 't0'],
      ['Email/get', { accountId, '#ids': { resultOf: 't0', name: 'Thread/get', path: '/list/*/emailIds' }, properties: FAMILY_PROPERTIES }, 'e1'],
    ])
    const state = responses.find((entry) => entry[2] === 'e1')?.[1]?.state
    if (typeof state !== 'string') throw new Error('The mail server gave no state.')
    const isOurs = (item: CopyRecord): boolean => item.id === original || Boolean(item.keywords?.[SENT_COPY_KEYWORD])
    const asked = listOf<CopyRecord>(responses, 'e0').filter(isOurs)
    const messageIds = new Set(asked.map((item) => item.messageId?.[0]).filter(Boolean))
    const members = listOf<CopyRecord>(responses, 'e1').filter((item) => this.transport.isSafeId(item.id) && isOurs(item) && messageIds.has(item.messageId?.[0]))
    if (asked.some((item) => !members.some(({ id }) => id === item.id))) throw new Error('The message changed while it was read.')
    return {
      state,
      original: members.find((item) => item.id === original),
      copies: members.filter((item) => item.id !== original).sort((a, b) => (a.id < b.id ? -1 : 1)),
    }
  }

  private async change({ state, update, destroy }: Changes): Promise<boolean> {
    const accountId = await this.transport.accountId()
    const args = { accountId, ...(state ? { ifInState: state } : {}), ...(update && Object.keys(update).length ? { update } : {}), ...(destroy?.length ? { destroy } : {}) }
    try {
      const [, result] = (await this.transport.call([['Email/set', args, 'x0']]))[0]
      return !Object.keys((result.notUpdated as object | null) ?? {}).length && !Object.keys((result.notDestroyed as object | null) ?? {}).length
    } catch {
      return false
    }
  }

  private async save(original: string, blobId: string, key: string, { mailboxIds, keywords }: Placement, receivedAt?: string): Promise<string> {
    const accountId = await this.transport.accountId()
    const tracking = { [SENT_COPY_KEYWORD]: true, [key]: true, [COPY_WAITING_KEYWORD]: true, [heldKeyword(original)]: true }
    const email = { blobId, mailboxIds, keywords: { ...keywords, ...tracking }, ...(receivedAt ? { receivedAt } : {}) }
    const [, result] = (await this.transport.call([['Email/import', { accountId, emails: { s0: email } }, 'i0']]))[0]
    const id = (result.created as Record<string, { id?: unknown }> | null)?.s0?.id
    if (typeof id === 'string' && this.transport.isSafeId(id)) return id
    const type = (result.notCreated as Record<string, { type?: unknown }> | null)?.s0?.type
    throw new CopyRefusedError(typeof type === 'string' ? type : 'unknown')
  }

  private async unfinished(now: number): Promise<Map<string, Unfinished>> {
    const accountId = await this.transport.accountId()
    const settledBefore = new Date(now - UNFINISHED_COPY_AGE_MS).toISOString()
    const responses = await this.transport.call([
      [
        'Email/query',
        { accountId, filter: { operator: 'AND', conditions: [{ hasKeyword: COPY_PENDING_KEYWORD }, { notKeyword: '$draft' }, { before: settledBefore }] }, limit: LISTED_COPIES },
        'q0',
      ],
      ['Email/get', { accountId, '#ids': { resultOf: 'q0', name: 'Email/query', path: '/ids' }, properties: UNFINISHED_PROPERTIES }, 'g0'],
      ['Email/query', { accountId, filter: { hasKeyword: COPY_WAITING_KEYWORD }, limit: LISTED_COPIES }, 'q1'],
      ['Email/get', { accountId, '#ids': { resultOf: 'q1', name: 'Email/query', path: '/ids' }, properties: FAMILY_PROPERTIES }, 'g1'],
    ])
    const found = new Map<string, Unfinished>()
    for (const item of listOf<CopyRecord>(responses, 'g0')) {
      if (this.transport.isSafeId(item.id) && HELD_ID_PATTERN.test(item.id) && isMarked(item)) found.set(item.id, { marked: item })
    }
    for (const item of listOf<CopyRecord>(responses, 'g1')) {
      const original = originalOf(item)
      if (!this.transport.isSafeId(item.id) || !HELD_ID_PATTERN.test(original)) continue
      found.set(original, { ...found.get(original), copy: item })
    }
    return found
  }

  private async submissionStates(emailIds: string[]): Promise<Map<string, SubmissionState>> {
    const accountId = await this.transport.accountId()
    const limit = emailIds.length + 1
    const responses = await this.transport.call([
      ['EmailSubmission/query', { accountId, filter: { emailIds }, limit }, 'q3'],
      ['EmailSubmission/get', { accountId, '#ids': { resultOf: 'q3', name: 'EmailSubmission/query', path: '/ids' }, properties: ['id', 'emailId', 'undoStatus'] }, 'g3'],
    ])
    const list = listOf<{ emailId?: unknown; undoStatus?: unknown }>(responses, 'g3')
    if (list.length >= limit) throw new Error('The mail server listed more submissions than expected.')
    const states = new Map<string, SubmissionState>()
    for (const { emailId, undoStatus } of list) {
      if (typeof emailId !== 'string') continue
      if (undoStatus !== 'pending' && undoStatus !== 'final' && undoStatus !== 'canceled') throw new Error('The mail server gave an unknown status.')
      states.set(emailId, undoStatus)
    }
    return states
  }

  private async submissionState(original: string): Promise<SubmissionState | undefined> {
    const found = [...(await this.submissionStates([original])).values()]
    return (['pending', 'canceled', 'final'] as const).find((state) => found.includes(state))
  }

  private isResting(original: string, now: number): boolean {
    const rest = this.resting.get(original)
    return Boolean(rest && rest.until > now && rest.until <= now + rest.delay)
  }

  private rest(original: string, now: number): void {
    const delay = Math.min((this.resting.get(original)?.delay ?? COPY_RETRY_MS / 2) * 2, COPY_RETRY_MAX_MS)
    this.resting.set(original, { until: now + delay, delay })
  }
}
