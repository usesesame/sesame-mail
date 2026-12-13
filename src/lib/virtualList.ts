export const INITIAL_ROWS = 40
export const OVERSCAN_ROWS = 8
export const NEAR_END_ROWS = 20

export interface VisibleRange {
  start: number
  end: number
  before: number
  after: number
}

export function visibleRange(input: { scrollTop: number; viewport: number; pitch: number; count: number }): VisibleRange {
  const count = Math.max(0, Math.floor(input.count))
  if (!(input.pitch > 0) || !(input.viewport > 0)) {
    const end = Math.min(count, INITIAL_ROWS)
    return { start: 0, end, before: 0, after: 0 }
  }
  const top = Math.max(0, input.scrollTop)
  const start = Math.min(count, Math.max(0, Math.floor(top / input.pitch) - OVERSCAN_ROWS))
  const end = Math.min(count, Math.max(start, Math.ceil((top + input.viewport) / input.pitch) + OVERSCAN_ROWS))
  return { start, end, before: start * input.pitch, after: (count - end) * input.pitch }
}

export function nearEnd(range: VisibleRange, count: number): boolean {
  return count === 0 || range.end >= count - NEAR_END_ROWS
}
