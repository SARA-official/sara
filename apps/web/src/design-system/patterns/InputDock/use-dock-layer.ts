'use client'

import { useCallback, useLayoutEffect, useRef, useState, type RefObject } from 'react'

/** The nearest box around the dock that scrolls up and down. */
function scrollerOf(root: HTMLElement): HTMLElement | null {
  for (let box = root.parentElement; box; box = box.parentElement) {
    if (box.hasAttribute('data-sara-scroll-owner') || /auto|scroll/.test(getComputedStyle(box).overflowY)) return box
  }
  return null
}

/**
 * The line the dock stands on. While a page scrolls that is the end of the scroller, less its padding, and it
 * is read there: at the end of the page the dock can stand half a pixel higher, and iOS pulls it along when
 * the page springs back. A page that does not scroll leaves the dock where its content ends.
 */
function lineOf(scroller: HTMLElement | null, dock: DOMRect): number {
  if (!scroller || scroller.scrollHeight <= scroller.clientHeight) return dock.bottom
  const style = getComputedStyle(scroller)
  const inside = (Number.parseFloat(style.borderBottomWidth) || 0) + (Number.parseFloat(style.paddingBottom) || 0)
  return scroller.getBoundingClientRect().bottom - inside
}

/**
 * The layer with the handle and the corner. It lies exactly over the dock, but beside the scroller and not in
 * it: on the owner's iPhone both juddered while the page scrolled (2026-12-29), and out here no scroll
 * concerns them.
 *
 * The dock stands at the same place in every scroll position, so the layer is measured when a size changes
 * and never because the page scrolls.
 */
export function useDockLayer(rootRef: RefObject<HTMLElement | null>) {
  const layerRef = useRef<HTMLDivElement>(null)
  const scrollerRef = useRef<HTMLElement | null>(null)
  const [host, setHost] = useState<HTMLElement | null>(null)

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root) return
    scrollerRef.current = scrollerOf(root)
    setHost((scrollerRef.current ?? root).parentElement)
  }, [rootRef])

  const measure = useCallback(() => {
    const root = rootRef.current
    const layer = layerRef.current
    if (!root || !layer) return
    const dock = root.getBoundingClientRect()
    // Not on screen (a closed panel): its size arrives with it.
    if (dock.width === 0) return
    const seen = layer.getBoundingClientRect()
    const box = root.querySelector('[data-input-dock-box]')?.getBoundingClientRect()
    const has = (name: string) => Number.parseFloat(layer.style.getPropertyValue(name))
    const write = (name: string, px: number) => {
      if (Math.abs(px - has(name)) < 0.1) return
      layer.style.setProperty(name, `${px}px`)
    }
    // On from the place it has: so it does not matter what it is placed against.
    write('right', (has('right') || 0) + seen.right - dock.right)
    write('bottom', (has('bottom') || 0) + seen.bottom - lineOf(scrollerRef.current, dock))
    write('width', dock.width)
    write('height', dock.height)
    if (!box) return
    // The field only ever moves sideways, so its visible box can be measured in every state.
    write('--input-dock-box', Math.round(box.height))
    write('--input-dock-below', Math.max(0, dock.bottom - box.bottom))
  }, [rootRef])

  useLayoutEffect(() => {
    const root = rootRef.current
    if (!host || !root) return
    measure()
    // The keyboard of a phone moves the dock without giving it another size.
    window.addEventListener('resize', measure)
    window.visualViewport?.addEventListener('resize', measure)
    const observer = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure)
    // With the keyboard only the padding below the field changes.
    observer?.observe(root, { box: 'border-box' })
    for (const part of [root.querySelector('[data-input-dock-box]'), scrollerRef.current]) {
      if (part) observer?.observe(part)
    }
    return () => {
      window.removeEventListener('resize', measure)
      window.visualViewport?.removeEventListener('resize', measure)
      observer?.disconnect()
    }
  }, [host, measure, rootRef])

  return { host, layerRef, measure }
}
