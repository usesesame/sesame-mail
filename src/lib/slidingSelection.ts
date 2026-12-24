export function slidingSelection(node: HTMLElement, selector = '.active') {
  const marker = document.createElement('span')
  marker.className = 'segment-marker'
  marker.setAttribute('aria-hidden', 'true')
  node.prepend(marker)
  let selected: HTMLElement | null = null

  function place(): void {
    const active = node.querySelector<HTMLElement>(selector)
    if (!active) {
      selected = null
      delete marker.dataset.placed
      delete marker.dataset.moving
      return
    }
    const width = `${active.offsetWidth}px`
    const height = `${active.offsetHeight}px`
    const transform = `translate(${active.offsetLeft}px, ${active.offsetTop}px)`
    if (selected === active && marker.style.width === width && marker.style.height === height && marker.style.transform === transform) return
    marker.toggleAttribute('data-moving', selected !== null && selected !== active)
    selected = active
    marker.style.width = width
    marker.style.height = height
    marker.style.transform = transform
    marker.dataset.placed = 'true'
  }

  place()
  const selection = new MutationObserver(place)
  selection.observe(node, { attributes: true, attributeFilter: ['class'], childList: true, subtree: true })
  const resize = typeof ResizeObserver === 'function' ? new ResizeObserver(place) : null
  resize?.observe(node)
  return {
    destroy() {
      selection.disconnect()
      resize?.disconnect()
      marker.remove()
    },
  }
}
