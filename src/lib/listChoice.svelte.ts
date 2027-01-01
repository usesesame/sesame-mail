import { passesFilter, rangeIds, type ConversationRow, type MailFilter } from './organise'

export interface ListRow {
  id: string
  row: ConversationRow
}

export class ListChoice {
  filter = $state<MailFilter>('all')
  private listed = $state.raw(new Set<string>())
  private checked = $state.raw<ReadonlySet<string>>(new Set())
  private started = $state(false)
  private anchor = ''
  readonly rows = $derived.by(() => this.filtered(this.available()))
  readonly picked = $derived(this.rows.filter((item) => this.checked.has(item.id)))
  readonly active = $derived(this.started || this.picked.length > 0)
  readonly everyRow = $derived(this.picked.length > 0 && this.picked.length === this.rows.length)

  constructor(private readonly available: () => ListRow[]) {}

  has(id: string): boolean {
    return this.checked.has(id)
  }

  ids(): string[] {
    return this.picked.flatMap((item) => item.row.ids)
  }

  picksWith(event: MouseEvent): boolean {
    return this.active || (event.shiftKey && this.anchor !== '')
  }

  start(): void {
    this.started = true
  }

  toggle(id: string, range: boolean): boolean {
    const on = !this.checked.has(id)
    const keys = range && this.anchor ? rangeIds(this.rows.map((item) => item.id), this.anchor, id) : [id]
    const kept = [...this.checked].filter((key) => !keys.includes(key))
    this.checked = new Set(on ? [...kept, ...keys] : kept)
    this.anchor = this.checked.size ? id : ''
    return on
  }

  toggleEvery(): void {
    this.started = true
    this.anchor = ''
    this.checked = new Set(this.everyRow ? [] : this.rows.map((item) => item.id))
  }

  uncheck(): void {
    this.anchor = ''
    this.checked = new Set()
  }

  clear(): void {
    this.uncheck()
    this.started = false
  }

  show(filter: MailFilter): void {
    this.clear()
    this.listed = new Set()
    this.filter = filter
  }

  private filtered(rows: ListRow[]): ListRow[] {
    const { filter, listed } = this
    return filter === 'all' ? rows : rows.filter(({ id, row }) => listed.has(id) || (passesFilter(row, filter) && listed.add(id)))
  }
}
