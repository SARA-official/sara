'use client'

import { useCallback, useRef, type ComponentProps } from 'react'
import { NotesCatalog } from './NotesCatalog'

type NotesCatalogSurfaceProps = {
  isMobileViewport: boolean
  /** Phone: the list is the page; false while a note is open. */
  listPage: boolean
  catalogCollapsed: boolean
  editorFocused: boolean
  catalogProps: ComponentProps<typeof NotesCatalog>
}

export function NotesCatalogSurface({
  isMobileViewport,
  listPage,
  catalogCollapsed,
  editorFocused,
  catalogProps,
}: NotesCatalogSurfaceProps) {
  // The list unmounts while a note is open. Come back to the same place.
  const scrollTop = useRef(0)
  const restorePosition = useCallback((viewport: HTMLDivElement | null) => {
    if (viewport) viewport.scrollTop = scrollTop.current
  }, [])

  if (!isMobileViewport) {
    if (catalogCollapsed) return null
    return (
      <aside className="nc-list" data-dimmed={editorFocused || undefined}>
        <NotesCatalog {...catalogProps} />
      </aside>
    )
  }

  if (!listPage) return null
  return (
    <div className="nc-list" data-phone>
      <NotesCatalog
        {...catalogProps}
        viewportRef={restorePosition}
        onScroll={(event) => { scrollTop.current = event.currentTarget.scrollTop }}
      />
    </div>
  )
}
