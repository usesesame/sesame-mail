import { readFileSync } from 'node:fs'
import { cleanup, fireEvent, render } from '@testing-library/svelte'
import { createRawSnippet, tick } from 'svelte'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import MessageList from '../src/lib/components/MessageList.svelte'
import Toast from '../src/lib/components/Toast.svelte'
import { appear, closeUp, isCalm, slideAway, turning, vanish } from '../src/lib/motion'
import { NoticeCenter } from '../src/lib/notices.svelte'

interface Played {
  node: Element
  frames: Array<Record<string, unknown>>
  timing: KeyframeAnimationOptions
}

let played: Played[] = []
let at = 0

function calmDevice(calm: boolean): void {
  vi.stubGlobal('matchMedia', () => ({ matches: calm, addEventListener: () => {}, removeEventListener: () => {} }))
}

function animate(this: Element, frames: Array<Record<string, unknown>>, timing: KeyframeAnimationOptions) {
  played.push({ node: this, frames, timing })
  return { get currentTime() { return at }, cancel: () => {}, onfinish: null, effect: null, startTime: 0, playState: 'running' }
}

beforeEach(() => {
  played = []
  at = 0
  calmDevice(false)
  Element.prototype.animate = animate as unknown as typeof Element.prototype.animate
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
  Reflect.deleteProperty(Element.prototype, 'animate')
})

describe('movement', () => {
  const moved = { from: new DOMRect(0, 91, 320, 88), to: new DOMRect(0, 0, 320, 88) }

  it('closes the gap only when the list says a row moved', () => {
    const node = document.createElement('div')
    expect(closeUp(node, moved, { skip: () => false }).duration).toBeGreaterThan(0)
    expect(closeUp(node, moved, { skip: () => true })).toEqual({ duration: 0 })
  })

  it('stays still when the device asks for less motion', () => {
    calmDevice(true)
    const node = document.createElement('div')
    expect(isCalm()).toBe(true)
    expect(appear(node)).toEqual({ duration: 0 })
    expect(slideAway(node)).toEqual({ duration: 0 })
    expect(closeUp(node, moved, { skip: () => false })).toEqual({ duration: 0 })
    turning(node, true)
    expect(played).toEqual([])
  })

  it('slides a message in when it appears, also the first one', async () => {
    const center = new NoticeCenter()
    render(Toast, { center })
    center.show('Archived')
    await tick()
    await vi.waitFor(() => expect(played.some(({ node }) => node.matches('.toast'))).toBe(true))
    center.dismiss()
  })

  it('stops every animation in the styles when the device asks for less motion', () => {
    const css = readFileSync('src/app.css', 'utf8')
    const calm = css.slice(css.lastIndexOf('@media (prefers-reduced-motion: reduce)'))
    expect(calm).toMatch(/\*,\s*\*::before,\s*\*::after \{[^}]*animation-duration: \.01ms !important;[^}]*transition-duration: \.01ms !important;/)
  })

  it.each([
    [0, 0, 1],
    [150, 0.25, 1],
    [450, 0.75, 1],
    [580, 580 / 600, 2],
    [1350, 0.25, 1],
  ])('ends a refresh upright from where it was at %i ms', (time, from, to) => {
    const refresh = turning(document.createElement('div'), false)
    refresh.update(true)
    expect(played[0].timing.iterations).toBe(Infinity)
    at = time
    refresh.update(false)
    expect(played).toHaveLength(2)
    expect(played[1].frames).toEqual([{ rotate: `${from}turn` }, { rotate: `${to}turn` }])
  })

  it.each([['a row', () => slideAway], ['a menu', () => vanish]])('gives up focus before %s leaves', (_name, leave) => {
    const node = document.createElement('div')
    const button = node.appendChild(document.createElement('button'))
    document.body.append(node)
    button.focus()
    leave()(node, {})
    expect(document.activeElement).toBe(document.body)
    node.remove()
  })
})

describe('message list movement', () => {
  const row = createRawSnippet((item: () => { id: string }) => ({ render: () => `<p id="${item().id}">row</p>` }))
  const list = (...ids: string[]) => ids.map((id) => ({ id }))
  const leaving = () => [...document.querySelectorAll<HTMLElement>('[data-row]')].filter((item) => item.inert).map((item) => item.firstElementChild!.id)

  it('slides out only a message that left the folder', async () => {
    const view = render(MessageList, { props: { items: list('a', 'b', 'c'), resetKey: 'inbox', row } })
    await tick()
    await view.rerender({ items: list('a', 'c'), resetKey: 'inbox', row })
    await tick()
    expect(leaving()).toEqual(['b'])
  })

  it('swaps the rows at once for another search', async () => {
    const view = render(MessageList, { props: { items: list('a', 'b', 'c'), resetKey: 'inbox:', row } })
    await tick()
    await view.rerender({ items: list('c', 'd'), resetKey: 'inbox:d', row })
    await tick()
    expect(leaving()).toEqual([])
    expect(document.querySelectorAll('[data-row]')).toHaveLength(2)
    expect(played).toEqual([])
  })

  it('drops in new mail at the top but not older mail loaded at the end', async () => {
    const view = render(MessageList, { props: { items: list('b', 'c'), resetKey: 'inbox', row } })
    await tick()
    await view.rerender({ items: list('b', 'c', 'd'), resetKey: 'inbox', row })
    await tick()
    expect(played).toEqual([])
    await view.rerender({ items: list('a', 'b', 'c', 'd'), resetKey: 'inbox', row })
    await tick()
    expect(new Set(played.map((item) => item.node.firstElementChild!.id))).toEqual(new Set(['a']))
  })

  it('moves nothing while scrolling a long folder', async () => {
    vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(366)
    vi.spyOn(Element.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 320, 88))
    const items = list(...Array.from({ length: 200 }, (_, index) => `m${index}`))
    const { container } = render(MessageList, { props: { items, resetKey: 'inbox', row } })
    await tick()
    const viewport = container.querySelector<HTMLElement>('.message-list')!
    for (const top of [2000, 9000, 4000]) {
      viewport.scrollTop = top
      await fireEvent.scroll(viewport)
      await tick()
      expect(leaving()).toEqual([])
    }
    expect(document.getElementById('m0')).toBeNull()
    expect(played).toEqual([])
  })
})
