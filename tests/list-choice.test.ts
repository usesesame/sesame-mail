import { describe, expect, it } from 'vitest'
import { ListChoice } from '../src/lib/listChoice.svelte'
import type { MailMessage } from '../src/lib/types'

const rows = ['a', 'b', 'c', 'd'].map((id) => ({
  id,
  row: { key: id, latest: { id } as MailMessage, ids: [id], count: 1, unread: id === 'd' ? 0 : 1, flagged: false, hasAttachment: false },
}))

describe('choosing messages in the list', () => {
  it('starts a new range after every row was chosen and released', () => {
    const choice = new ListChoice(() => rows)
    choice.toggle('a', false)
    choice.toggleEvery()
    expect(choice.ids()).toEqual(['a', 'b', 'c', 'd'])
    choice.toggleEvery()
    expect(choice.active).toBe(true)
    choice.toggle('c', true)
    expect(choice.ids()).toEqual(['c'])
  })

  it('takes a press with Shift as a choice once a row was chosen, even if that row left the list', () => {
    const choice = new ListChoice(() => rows)
    const press = (shiftKey: boolean) => choice.picksWith(new MouseEvent('click', { shiftKey }))
    expect(press(true)).toBe(false)
    choice.toggle('gone', false)
    expect(choice.active).toBe(false)
    expect(press(false)).toBe(false)
    expect(press(true)).toBe(true)
  })

  it('lets go of every choice when the filter changes', () => {
    const choice = new ListChoice(() => rows)
    choice.toggle('a', false)
    choice.show('unread')
    expect(choice.rows.map((item) => item.id)).toEqual(['a', 'b', 'c'])
    expect(choice.ids()).toEqual([])
    expect(choice.active).toBe(false)
  })
})
