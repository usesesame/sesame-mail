import { cubicOut } from 'svelte/easing'
import type { AnimationConfig } from 'svelte/animate'
import type { TransitionConfig } from 'svelte/transition'

const TURN_MS = 600
const SMALLEST_FINISH = 0.25

export function isCalm(): boolean {
  if (typeof Element.prototype.animate !== 'function') return true
  return typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches
}

export function letGoOfFocus(node: Element): void {
  const held = document.activeElement
  if (held instanceof HTMLElement && node.contains(held)) held.blur()
}

export function appear(_node: Element, { y = -4, duration = 160 }: { y?: number; duration?: number } = {}): TransitionConfig {
  if (isCalm()) return { duration: 0 }
  return { duration, easing: cubicOut, css: (t, u) => `opacity: ${t}; transform: translateY(${u * y}px) scale(${1 - u * 0.03})` }
}

export function vanish(node: Element, { y = -4, duration = 100 }: { y?: number; duration?: number } = {}): TransitionConfig {
  letGoOfFocus(node)
  return appear(node, { y, duration })
}

export function slideAway(node: Element, { skip = false }: { skip?: boolean } = {}): TransitionConfig {
  letGoOfFocus(node)
  if (skip || isCalm()) return { duration: 0 }
  return { duration: 180, easing: cubicOut, css: (t, u) => `opacity: ${t * t}; transform: translateX(${u * -28}px)` }
}

export function dropIn(_node: Element, { skip = false }: { skip?: boolean } = {}): TransitionConfig {
  if (skip || isCalm()) return { duration: 0 }
  return { duration: 240, easing: cubicOut, css: (t, u) => `opacity: ${t}; transform: translateY(${u * -10}px)` }
}

export function closeUp(_node: Element, { from, to }: { from: DOMRect; to: DOMRect }, { skip }: { skip: () => boolean }): AnimationConfig {
  const distance = from.top - to.top
  if (skip() || Math.abs(distance) < 2 || isCalm()) return { duration: 0 }
  return { duration: 220, easing: cubicOut, css: (_t, u) => `transform: translateY(${u * distance}px)` }
}

export function turning(node: Element, busy: boolean) {
  let turn: Animation | null = null

  function start(): void {
    if (isCalm()) return
    turn?.cancel()
    turn = node.animate([{ rotate: '0turn' }, { rotate: '1turn' }], { duration: TURN_MS, iterations: Infinity })
  }

  function finish(): void {
    if (!turn) return
    const at = ((Number(turn.currentTime) || 0) % TURN_MS) / TURN_MS
    const end = 1 - at < SMALLEST_FINISH ? 2 : 1
    turn.cancel()
    turn = node.animate([{ rotate: `${at}turn` }, { rotate: `${end}turn` }], {
      duration: (end - at) * TURN_MS * 1.5,
      easing: 'cubic-bezier(0.33, 0.5, 0.5, 1)',
    })
  }

  if (busy) start()
  return {
    update(next: boolean) {
      if (next === busy) return
      busy = next
      if (busy) start()
      else finish()
    },
    destroy() {
      turn?.cancel()
    },
  }
}

export function settleOn(node: Element, key: string | undefined) {
  return {
    update(next: string | undefined) {
      if (next === key) return
      key = next
      if (!next || isCalm()) return
      for (const part of node.children) {
        if (part.matches('.reading-head')) continue
        part.animate([{ opacity: 0, transform: 'translateY(6px)' }, { opacity: 1, transform: 'none' }], {
          duration: 220,
          easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
        })
      }
    },
  }
}
