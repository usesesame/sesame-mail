<script lang="ts" generics="T extends { id: string }">
  import type { Snippet } from 'svelte'
  import { closeUp, dropIn, slideAway } from '../motion'
  import { nearEnd, visibleRange } from '../virtualList'

  const {
    items,
    loaded = items.length,
    hasMore = false,
    resetKey = '',
    onNearEnd,
    onShown,
    row,
    empty,
  }: {
    items: T[]
    loaded?: number
    hasMore?: boolean
    resetKey?: string
    onNearEnd?: () => void
    onShown?: (items: T[]) => void
    row: Snippet<[T]>
    empty?: Snippet
  } = $props()

  const GAP = 3
  const GLIDE_MS = 250
  let viewport = $state<HTMLDivElement | null>(null)
  let scrollTop = $state(0)
  let height = $state(0)
  let pitch = $state(0)
  let askedAt = -1
  let lastKey = ''
  let known = new Set<string>()
  let glideUntil = 0

  const range = $derived(visibleRange({ scrollTop, viewport: height, pitch, count: items.length }))
  const shown = $derived(items.slice(range.start, range.end))

  export function reveal(index: number): void {
    if (!viewport?.clientHeight || !pitch || index < 0 || index >= items.length) return
    if (index >= range.start && index < range.end) return
    viewport.scrollTop = index * pitch
    scrollTop = viewport.scrollTop
  }

  function isNew(id: string): boolean {
    if (resetKey !== lastKey || known.has(id)) return false
    return items.findIndex((item) => item.id === id) < known.size
  }

  function hasLeft(id: string): boolean {
    return resetKey === lastKey && !items.some((item) => item.id === id)
  }

  $effect.pre(() => {
    void shown
    if (resetKey !== lastKey) glideUntil = 0
    else if (known.size && (items.length !== known.size || items.some((item) => !known.has(item.id)))) glideUntil = performance.now() + GLIDE_MS
  })

  $effect(() => {
    known = new Set(items.map((item) => item.id))
  })

  $effect(() => {
    if (resetKey === lastKey) return
    lastKey = resetKey
    scrollTop = 0
    askedAt = -1
    if (viewport) viewport.scrollTop = 0
  })

  function measurePitch(element: HTMLElement): void {
    const first = element.querySelector<HTMLElement>('[data-row]')
    const measured = first?.getBoundingClientRect().height ?? 0
    if (measured > 0) pitch = measured + GAP
  }

  $effect(() => {
    const element = viewport
    if (!element) return
    const measure = () => {
      const measured = element.clientHeight
      if (measured === 0) return
      height = measured
      measurePitch(element)
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  })

  $effect(() => {
    void shown
    if (!pitch && viewport) measurePitch(viewport)
  })

  $effect(() => {
    onShown?.(shown)
  })

  $effect(() => {
    const count = items.length
    if (!hasMore || !onNearEnd || !nearEnd(range, count) || askedAt === loaded) return
    askedAt = loaded
    onNearEnd()
  })
</script>

<div class="message-list" bind:this={viewport} onscroll={() => (scrollTop = viewport?.scrollTop ?? 0)}>
  {#if items.length === 0}
    {@render empty?.()}
  {:else}
    <div
      class="message-window"
      style:min-height={pitch > 0 ? `${items.length * pitch - GAP}px` : undefined}
      style:padding-top={`${range.before}px`}
      style:padding-bottom={`${range.after}px`}
    >
      {#each shown as item (item.id)}
        <div data-row animate:closeUp={{ skip: () => performance.now() > glideUntil }} in:dropIn={{ skip: !isNew(item.id) }} out:slideAway={{ skip: !hasLeft(item.id) }}>{@render row(item)}</div>
      {/each}
    </div>
  {/if}
</div>
