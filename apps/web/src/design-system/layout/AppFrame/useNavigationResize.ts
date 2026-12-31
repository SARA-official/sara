import * as React from 'react'
import {
  clampNavigationWidth,
  DEFAULT_NAVIGATION_WIDTH,
  MAX_NAVIGATION_WIDTH,
  MIN_NAVIGATION_WIDTH,
  readNavigationWidthCookie,
  writeNavigationWidthCookie,
} from '@/lib/navigation-width-cookie'

export { DEFAULT_NAVIGATION_WIDTH, MIN_NAVIGATION_WIDTH, MAX_NAVIGATION_WIDTH }

// Pre-cookie storage: some visitors still have a width sitting only here. Migrated into the
// cookie once, client-side, the first time this hook mounts without a cookie already present —
// see the effect below — then removed so the migration never re-runs.
const LEGACY_STORAGE_KEY = 'sara.navigation.width'

export function useNavigationResize(initialWidth: number = DEFAULT_NAVIGATION_WIDTH) {
  const [width, setWidth] = React.useState(clampNavigationWidth(initialWidth))
  const [dragging, setDragging] = React.useState(false)
  const dragRef = React.useRef<{ startX: number; startWidth: number } | null>(null)

  const setPersistedWidth = React.useCallback((nextWidth: number) => {
    const next = clampNavigationWidth(nextWidth)
    setWidth(next)
    try {
      writeNavigationWidthCookie(next)
    } catch {
      // A blocked storage backend must not disable resizing for this session.
    }
  }, [])

  // One-time migration for returning visitors: if no cookie has ever been written (the server
  // therefore had to render the default and passed it down as `initialWidth`), adopt a
  // pre-cookie localStorage width into the cookie so the *next* request's SSR render sees it
  // too. Deliberately not "let it go" — losing someone's sidebar width silently is small, but
  // it is still their data. Guarded on the cookie rather than a ref: it only ever needs to run
  // once per browser, not once per mount.
  React.useEffect(() => {
    if (readNavigationWidthCookie() !== null) return
    let legacy: string | null = null
    try {
      legacy = window.localStorage.getItem(LEGACY_STORAGE_KEY)
    } catch {
      return
    }
    if (legacy === null) return
    const parsed = Number(legacy)
    if (Number.isFinite(parsed)) {
      const clamped = clampNavigationWidth(parsed)
      setWidth(clamped)
      try {
        writeNavigationWidthCookie(clamped)
      } catch {
        // A blocked cookie jar must not crash the migration; the legacy key below is still
        // cleared so this does not retry forever against a backend that will never accept it.
      }
    }
    try {
      window.localStorage.removeItem(LEGACY_STORAGE_KEY)
    } catch {
      // Not worth failing the migration over.
    }
  }, [])

  const onPointerDown = React.useCallback(
    (event: React.PointerEvent<HTMLDivElement>) => {
      if (event.pointerType === 'mouse' && event.button !== 0) return
      dragRef.current = { startX: event.clientX ?? 0, startWidth: width }
      event.currentTarget.setPointerCapture?.(event.pointerId)
      setDragging(true)
    },
    [width]
  )

  React.useEffect(() => {
    if (!dragging) return
    const onPointerMove = (event: PointerEvent) => {
      const drag = dragRef.current
      if (drag) setPersistedWidth(drag.startWidth + event.clientX - drag.startX)
    }
    const onPointerUp = () => {
      dragRef.current = null
      setDragging(false)
    }
    window.addEventListener('pointermove', onPointerMove)
    window.addEventListener('pointerup', onPointerUp)
    return () => {
      window.removeEventListener('pointermove', onPointerMove)
      window.removeEventListener('pointerup', onPointerUp)
    }
  }, [dragging, setPersistedWidth])

  const reset = React.useCallback(
    () => setPersistedWidth(DEFAULT_NAVIGATION_WIDTH),
    [setPersistedWidth]
  )

  return { width, dragging, onPointerDown, reset }
}
