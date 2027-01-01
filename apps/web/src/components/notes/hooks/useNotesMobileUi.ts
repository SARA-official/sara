import { useCallback, useEffect, useRef, useState, type TouchEvent } from 'react'

import type { Note } from '@/lib/api/notes'

export function useNotesMobileUi({
  keyboardOpen,
  selectedNoteId,
  onShowList,
}: {
  keyboardOpen: boolean
  selectedNoteId: string | null
  /** The swipe from the left edge of a note leads to the list. */
  onShowList: () => void
}) {
  const [isMobileViewport, setIsMobileViewport] = useState(false)
  const [mobileContextOpen, setMobileContextOpen] = useState(false)
  const [mobileLinksOpen, setMobileLinksOpen] = useState(false)
  const [mobilePreviewOpen, setMobilePreviewOpen] = useState(false)
  const [mobileCheckpointOpen, setMobileCheckpointOpen] = useState(false)
  const [mobileHeaderVisible, setMobileHeaderVisible] = useState(true)
  const [mobileVisualMoreOpen, setMobileVisualMoreOpen] = useState(false)
  const [mobileViewportHeightPx, setMobileViewportHeightPx] = useState<number | null>(null)
  const [mobileActionNote, setMobileActionNote] = useState<Note | null>(null)
  const [editorFocused, setEditorFocused] = useState(false)
  const mobileWorkspaceRef = useRef<HTMLDivElement | null>(null)
  const overlayTouchRef = useRef<{ x: number; y: number } | null>(null)
  const editorTouchRef = useRef<{ x: number; y: number } | null>(null)
  const panelTouchRef = useRef<{ x: number; y: number } | null>(null)

  useEffect(() => {
    if (typeof window === 'undefined') return

    const mediaQuery = window.matchMedia('(max-width: 767px)')
    const apply = () => {
      const nextMobile = mediaQuery.matches
      setIsMobileViewport(nextMobile)
      if (!nextMobile) {
        setMobileContextOpen(false)
        setMobileLinksOpen(false)
        setMobilePreviewOpen(false)
        setMobileCheckpointOpen(false)
        setMobileVisualMoreOpen(false)
        setMobileActionNote(null)
      }
    }

    apply()
    mediaQuery.addEventListener('change', apply)
    return () => mediaQuery.removeEventListener('change', apply)
  }, [])

  useEffect(() => {
    if (!isMobileViewport || !selectedNoteId) return
    setMobileHeaderVisible(true)
  }, [isMobileViewport, selectedNoteId])

  useEffect(() => {
    if (typeof window === 'undefined' || !isMobileViewport) {
      setMobileViewportHeightPx(null)
      return
    }

    const vv = window.visualViewport
    if (!vv) {
      setMobileViewportHeightPx(null)
      return
    }

    // While the keyboard is closed the workspace fills its grid row (height 100%), so no px
    // height is published. While it is open, iOS keeps the layout viewport tall and shrinks only
    // the visual viewport, so the workspace is sized to the visible bottom edge
    // (vv.offsetTop + vv.height) minus its own top. Sizing it from vv.height alone (the old code)
    // ignored the app header above it and the footer below it.
    const measureViewport = () => {
      if (!keyboardOpen) {
        setMobileViewportHeightPx((previous) => (previous === null ? previous : null))
        return
      }
      // iOS scrolls the layout viewport to reveal the caret; the app frame must stay put.
      if (window.scrollX !== 0 || window.scrollY !== 0) window.scrollTo(0, 0)
      const top = mobileWorkspaceRef.current?.getBoundingClientRect().top ?? 0
      const visibleBottom = vv.offsetTop + vv.height
      const nextHeight = Math.max(120, Math.round(visibleBottom - top))
      setMobileViewportHeightPx((previous) => (previous === nextHeight ? previous : nextHeight))
    }

    measureViewport()
    vv.addEventListener('resize', measureViewport)
    vv.addEventListener('scroll', measureViewport)
    window.addEventListener('resize', measureViewport)
    return () => {
      vv.removeEventListener('resize', measureViewport)
      vv.removeEventListener('scroll', measureViewport)
      window.removeEventListener('resize', measureViewport)
    }
  }, [isMobileViewport, keyboardOpen])

  const openMobileContext = useCallback(() => {
    setMobileHeaderVisible(true)
    setMobileLinksOpen(false)
    setMobileCheckpointOpen(false)
    setMobileContextOpen(true)
  }, [])

  const openMobileLinks = useCallback(() => {
    setMobileHeaderVisible(true)
    setMobileContextOpen(false)
    setMobileCheckpointOpen(false)
    setMobileLinksOpen(true)
  }, [])

  const closeMobileOverlays = useCallback(() => {
    setMobileContextOpen(false)
    setMobileLinksOpen(false)
    setMobileCheckpointOpen(false)
    setMobileActionNote(null)
    setMobileVisualMoreOpen(false)
  }, [])

  const handleMobileOverlayTouchStart = useCallback((event: TouchEvent<HTMLElement>) => {
    const touch = event.touches[0]
    overlayTouchRef.current = { x: touch.clientX, y: touch.clientY }
  }, [])

  const handleMobileOverlayTouchEnd = useCallback(
    (event: TouchEvent<HTMLElement>, onClose: () => void) => {
      const start = overlayTouchRef.current
      overlayTouchRef.current = null
      if (!start) return
      const touch = event.changedTouches[0]
      const deltaX = touch.clientX - start.x
      const deltaY = touch.clientY - start.y
      if (deltaX < -70 && Math.abs(deltaY) < 50) {
        onClose()
        return
      }
      if (deltaY > 80 && Math.abs(deltaX) < 50) onClose()
    },
    []
  )

  const handleMobileEditorTouchStart = useCallback(
    (event: TouchEvent<HTMLElement>, disabled: boolean, hasActiveSelection: () => boolean) => {
      if (!isMobileViewport || disabled) return
      // A swipe on a table scrolls the table; it is not the edge swipe to the list or the details.
      const onTable = event.target instanceof Element && event.target.closest('[data-md-table]')
      if (onTable || hasActiveSelection()) {
        editorTouchRef.current = null
        return
      }
      const touch = event.touches[0]
      editorTouchRef.current = { x: touch.clientX, y: touch.clientY }
    },
    [isMobileViewport]
  )

  const handleMobileEditorTouchEnd = useCallback(
    (event: TouchEvent<HTMLElement>, disabled: boolean, hasActiveSelection: () => boolean) => {
      if (!isMobileViewport || disabled) return
      const start = editorTouchRef.current
      editorTouchRef.current = null
      if (!start) return

      const touch = event.changedTouches[0]
      const deltaX = touch.clientX - start.x
      const deltaY = Math.abs(touch.clientY - start.y)
      const viewportWidth = event.currentTarget.clientWidth
      if (hasActiveSelection()) return

      if (start.x <= 24 && deltaX > 60 && deltaY < 40) {
        onShowList()
        return
      }
      if (start.x >= viewportWidth - 24 && deltaX < -60 && deltaY < 40) {
        openMobileContext()
      }
    },
    [isMobileViewport, onShowList, openMobileContext]
  )

  const handleMobilePanelTouchStart = useCallback(
    (event: TouchEvent<HTMLElement>) => {
      if (!isMobileViewport) return
      const touch = event.touches[0]
      panelTouchRef.current = { x: touch.clientX, y: touch.clientY }
    },
    [isMobileViewport]
  )

  const handleMobilePanelTouchEnd = useCallback(
    (event: TouchEvent<HTMLElement>, onClose: () => void) => {
      if (!isMobileViewport) return
      const start = panelTouchRef.current
      panelTouchRef.current = null
      if (!start) return
      const touch = event.changedTouches[0]
      const deltaX = touch.clientX - start.x
      const deltaY = touch.clientY - start.y
      if (deltaX < -60 && Math.abs(deltaY) < 40) onClose()
    },
    [isMobileViewport]
  )

  return {
    isMobileViewport,
    setIsMobileViewport,
    mobileContextOpen,
    setMobileContextOpen,
    mobileLinksOpen,
    setMobileLinksOpen,
    mobilePreviewOpen,
    setMobilePreviewOpen,
    mobileCheckpointOpen,
    setMobileCheckpointOpen,
    mobileHeaderVisible,
    setMobileHeaderVisible,
    mobileVisualMoreOpen,
    setMobileVisualMoreOpen,
    mobileViewportHeightPx,
    mobileWorkspaceRef,
    setMobileViewportHeightPx,
    mobileActionNote,
    setMobileActionNote,
    editorFocused,
    setEditorFocused,
    openMobileContext,
    openMobileLinks,
    closeMobileOverlays,
    handleMobileOverlayTouchStart,
    handleMobileOverlayTouchEnd,
    handleMobileEditorTouchStart,
    handleMobileEditorTouchEnd,
    handleMobilePanelTouchStart,
    handleMobilePanelTouchEnd,
  }
}
