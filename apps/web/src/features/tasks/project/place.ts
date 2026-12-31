import { useLayoutEffect, useRef } from 'react'

/**
 * Places inside the project. The address is the state and every view is already in the page, so a
 * step changes the address in place, without a request for the route.
 */
let steppedTo: string | null = null

/** Goes on to a place the back button leaves again, or replaces the current one. */
export function goToPlace(href: string, how: 'push' | 'replace' = 'push') {
  steppedTo = href
  window.history[how === 'push' ? 'pushState' : 'replaceState'](null, '', href)
}

/** A new place starts at its top; the back button returns to where the reader was in the old one. */
export function usePlaceScroll(place: string) {
  const positions = useRef(new Map<string, number>())
  const shown = useRef(place)
  useLayoutEffect(() => {
    const element = document.querySelector<HTMLElement>('section[data-sara-scroll-owner]')
    if (!element) return
    if (shown.current !== place) element.scrollTop = steppedTo === place ? 0 : (positions.current.get(place) ?? 0)
    shown.current = place
    steppedTo = null
    const onScroll = () => void positions.current.set(place, element.scrollTop)
    element.addEventListener('scroll', onScroll, { passive: true })
    return () => element.removeEventListener('scroll', onScroll)
  }, [place])
}
