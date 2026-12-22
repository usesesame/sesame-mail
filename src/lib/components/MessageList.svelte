<script lang="ts" generics="T extends { id: string }">
  import type { Snippet } from 'svelte'
  import { nearEnd, visibleRange } from '../virtualList'

  const {
    items,
    hasMore = false,
    resetKey = '',
    onNearEnd,
    row,
    empty,
  }: {
    items: T[]
    hasMore?: boolean
    resetKey?: string
    onNearEnd?: () => void
    row: Snippet<[T]>
    empty?: Snippet
  } = $props()

  const GAP = 3
  let viewport = $state<HTMLDivElement | null>(null)
  let scrollTop = $state(0)
  let height = $state(0)
  let pitch = $state(0)
  let askedAt = -1
  let lastKey = ''

  const range = $derived(visibleRange({ scrollTop, viewport: height, pitch, count: items.length }))
  const shown = $derived(items.slice(range.start, range.end))

  export function reveal(index: number): void {
    if (!viewport?.clientHeight || !pitch || index < 0 || index >= items.length) return
    if (index >= range.start && index < range.end) return
    viewport.scrollTop = index * pitch
    scrollTop = viewport.scrollTop
  }

  $effect(() => {
    if (resetKey === lastKey) return
    lastKey = resetKey
    scrollTop = 0
    askedAt = -1
    if (viewport) viewport.scrollTop = 0
  })

  $effect(() => {
    const element = viewport
    if (!element) return
    const measure = () => {
      if (element.clientHeight > 0) height = element.clientHeight
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  })

  $effect(() => {
    void shown
    if (pitch > 0 || !viewport) return
    const first = viewport.querySelector<HTMLElement>('[data-row]')
    const measured = first?.getBoundingClientRect().height ?? 0
    if (measured > 0) pitch = measured + GAP
  })

  $effect(() => {
    const count = items.length
    if (!hasMore || !onNearEnd || !nearEnd(range, count) || askedAt === count) return
    askedAt = count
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
        <div data-row>{@render row(item)}</div>
      {/each}
    </div>
  {/if}
</div>
