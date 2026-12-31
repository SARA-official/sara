'use client'

import * as React from 'react'
import { createPortal, flushSync } from 'react-dom'
import { useTranslations } from 'next-intl'
import { DesktopSheet, DesktopSheetContent } from '../../primitives/Sheet/DesktopSheet'
import { Button } from '../../primitives/Button'
import { DrawerHandle, useDrawerSnap, type DrawerPoint } from '../DrawerHandle'
import styles from './MobileDrawer.module.css'

export interface MobileDrawerProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  id?: string
  title: React.ReactNode
  /** Preserve the panel contract when a responsive Sheet opens on a phone. */
  panelRef?: React.Ref<HTMLDivElement>
  onOpenAutoFocus?: (event: Event) => void
  onCloseAutoFocus?: (event: Event) => void
  onTouchStart?: React.TouchEventHandler<HTMLDivElement>
  onTouchEnd?: React.TouchEventHandler<HTMLDivElement>
  flush?: boolean
  /** A built-in header and scrolling content for forms and menus. */
  closeLabel?: string
  description?: React.ReactNode
  routeKey?: string
  getRouteFocusTarget?: () => HTMLElement | null
  getReturnFocusTarget?: () => HTMLElement | null
  preserveOnNavigation?: boolean
  desktopDialogSize?: 'md' | 'lg'
  resizeLabel?: string
  pointLabels?: Record<DrawerPoint, string>
  initialPoint?: DrawerPoint | number
  onPointChange?: (point: DrawerPoint) => void
  expandOnKeyboard?: boolean
  requestedPoint?: DrawerPoint | null
  /**
   * `points` (default): the three heights of the shared handle; the children bring their own scroller.
   * `content`: as high as the children, up to the tallest point, and it follows them when they change. The
   * drawer scrolls them itself, and the handle only closes. Switching it while open keeps the children mounted.
   */
  fit?: 'points' | 'content'
  onEscapeKeyDown?: (event: KeyboardEvent) => void
  header?: React.ReactNode
  children: React.ReactNode
  footer?: React.ReactNode
  /**
   * The list runs to the very end of the screen: no strip stays free for the home indicator. The list adds
   * that inset after its last row itself (`env(safe-area-inset-bottom)`).
   */
  edgeToEdge?: boolean
}

interface DrawerOwner {
  id: string
  close: () => void
}

const DrawerScope = React.createContext<{
  active: string | null
  claim: (owner: DrawerOwner) => () => void
} | null>(null)

/** A property picker has its own scope inside a task. Opening a sibling replaces the previous picker. */
export function MobileDrawerCoordinator({ children }: { children: React.ReactNode }) {
  const owner = React.useRef<DrawerOwner | null>(null)
  const [active, setActive] = React.useState<string | null>(null)
  const claim = React.useCallback((next: DrawerOwner) => {
    const previous = owner.current
    owner.current = next
    setActive(next.id)
    if (previous && previous.id !== next.id) previous.close()
    return () => {
      if (owner.current !== next) return
      owner.current = null
      setActive(null)
    }
  }, [])
  const value = React.useMemo(() => ({ active, claim }), [active, claim])
  return <DrawerScope.Provider value={value}>{children}</DrawerScope.Provider>
}

function LocalizedHandle({ snap, label }: { snap: ReturnType<typeof useDrawerSnap>; label?: string }) {
  const t = useTranslations('navigation.chatFooter')
  return <DrawerHandle snap={snap} label={label ?? t('resize')}
    pointLabels={{ compact: t('sizeCompact'), half: t('sizeHalf'), full: t('sizeFull') }} />
}

const noSubscription = () => () => {}
const DESKTOP = '(min-width: 768px)'
function watchDesktop(notify: () => void) {
  const media = window.matchMedia?.(DESKTOP)
  media?.addEventListener('change', notify)
  return () => media?.removeEventListener('change', notify)
}

/**
 * The height the drawer may take, in px: the probe's room (top bar to the screen's end, less the 24 px gap),
 * but never more than reaches from the probe's bottom edge up to the top safe area plus that gap on
 * the visible screen. `bottom` is in layout-viewport coordinates, `viewportOffsetTop` is how far the
 * visual viewport is panned down inside the layout viewport (iOS keyboard), `topReserve` is the
 * status bar inset plus the gap. Without a pan the probe's own height is always the smaller value.
 */
export function drawerRoom({ height, bottom, viewportOffsetTop, topReserve }: {
  height: number
  bottom: number
  viewportOffsetTop: number
  topReserve: number
}): number {
  const visible = bottom - Math.max(viewportOffsetTop, 0) - topReserve
  return Math.max(Math.round(Math.min(height, visible)), 0)
}

/** The layout viewport exceeds the visual one by more than this while an on-screen keyboard is open. */
export const DRAWER_KEYBOARD_MIN_PX = 120

/**
 * Where the drawer sits and how tall it may get. Without a keyboard: in its own room (`drawerRoom`),
 * at the bottom of the screen (`lift` null). With the keyboard open (iOS keeps the layout viewport and only shrinks
 * and pans the visual one): the bottom edge goes on the visual viewport's bottom edge, i.e. on the
 * keyboard (and its form accessory bar), `lift` px above the layout viewport's bottom, and the height
 * is capped to the visual viewport less the top safe area and the 24 px gap, so the drawer is fully
 * visible between the status bar and the keyboard.
 */
export function drawerGeometry({ probeHeight, probeBottom, layoutHeight, viewport, topReserve }: {
  probeHeight: number
  probeBottom: number
  layoutHeight: number
  viewport: { height: number; offsetTop: number } | null
  topReserve: number
}): { available: number; lift: number | null } {
  if (viewport && layoutHeight - viewport.height > DRAWER_KEYBOARD_MIN_PX) {
    const visibleBottom = Math.max(viewport.offsetTop, 0) + viewport.height
    return {
      available: Math.max(Math.round(Math.min(probeHeight, viewport.height - topReserve)), 0),
      lift: Math.max(Math.round(layoutHeight - visibleBottom), 0),
    }
  }
  return {
    available: drawerRoom({
      height: probeHeight,
      bottom: probeBottom,
      viewportOffsetTop: viewport?.offsetTop ?? 0,
      topReserve,
    }),
    lift: null,
  }
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'email', 'url', 'tel', 'number', 'password'])
function isTextField(node: EventTarget | null): node is HTMLInputElement | HTMLTextAreaElement {
  if (node instanceof HTMLTextAreaElement) return !node.disabled && !node.readOnly
  return node instanceof HTMLInputElement && TEXT_INPUT_TYPES.has(node.type) && !node.disabled && !node.readOnly
}

/** The same fixed command row can head a mobile drawer or its docked desktop column. */
export function DrawerHeader({ title, actions, closeLabel, onClose }: {
  title: React.ReactNode
  actions?: React.ReactNode
  closeLabel: string
  onClose: () => void
}) {
  return (
    <header className={styles.header}>
      <h2 className={styles.title}>{title}</h2>
      {actions}
      <Button variant="ghost" size="lg" iconOnly icon="action.close" aria-label={closeLabel} onClick={onClose} />
    </header>
  )
}

const CONTENT_POINTS: readonly DrawerPoint[] = ['full']
const TAB_STOPS = 'a[href], button, input, select, textarea, [tabindex]'

/**
 * Phone drawer from the very bottom of the screen. It covers the application footer; the top bar stays in
 * sight. Everything outside it closes it, and nothing behind it takes the focus.
 */
export function MobileDrawer({ open: requestedOpen, onOpenChange, id, title, resizeLabel, pointLabels,
  closeLabel, description, desktopDialogSize, routeKey, getRouteFocusTarget, getReturnFocusTarget, preserveOnNavigation,
  initialPoint, onPointChange, expandOnKeyboard, requestedPoint = null, fit = 'points', onEscapeKeyDown,
  header, children, footer, edgeToEdge, panelRef, onOpenAutoFocus, onCloseAutoFocus, onTouchStart, onTouchEnd, flush }: MobileDrawerProps) {
  const generated = React.useId()
  const headingId = React.useId()
  const scope = React.useContext(DrawerScope)
  const ownerId = id ?? generated
  const claim = scope?.claim
  const change = React.useRef(onOpenChange)
  change.current = onOpenChange
  React.useLayoutEffect(() => {
    if (!requestedOpen || !claim) return
    return claim({ id: ownerId, close: () => change.current(false) })
  }, [claim, requestedOpen, ownerId])
  const active = requestedOpen && (!scope || scope.active === ownerId)
  const desktop = React.useSyncExternalStore(
    desktopDialogSize && active ? watchDesktop : noSubscription,
    () => Boolean(desktopDialogSize && active && window.matchMedia?.(DESKTOP)?.matches),
    () => false
  )
  const open = active && !desktop
  const automatic = closeLabel !== undefined && !header
  const previousRoute = React.useRef(routeKey)
  const routeClose = React.useRef(false)
  const focusTargets = React.useRef({ getReturnFocusTarget, getRouteFocusTarget, onOpenAutoFocus, onCloseAutoFocus })
  focusTargets.current = { getReturnFocusTarget, getRouteFocusTarget, onOpenAutoFocus, onCloseAutoFocus }
  React.useLayoutEffect(() => {
    if (previousRoute.current === routeKey) return
    previousRoute.current = routeKey
    if (!active || preserveOnNavigation) return
    routeClose.current = true
    change.current(false)
  }, [active, routeKey, preserveOnNavigation])
  // The room between the top bar and the screen's end, read from a probe that uses the sheet's own bounds.
  // Clamped to the part of that room the reader can see: when the visual viewport is panned (iOS
  // scrolls the page up while the keyboard is open), the tallest point must still end below the
  // status bar (top safe area) plus the same 24 px gap, never under it.
  const probeRef = React.useRef<HTMLDivElement>(null)
  const reserveRef = React.useRef<HTMLSpanElement>(null)
  const [available, setAvailable] = React.useState(0)
  const [keyboardInset, setKeyboardInset] = React.useState<number | string | null>(null)
  React.useLayoutEffect(() => {
    if (!open) return
    const measure = () => {
      const rect = probeRef.current?.getBoundingClientRect()
      const viewport = window.visualViewport
      const layoutHeight = document.documentElement.clientHeight || window.innerHeight
      const next = drawerGeometry({
        probeHeight: rect?.height ?? 0,
        probeBottom: rect?.bottom ?? 0,
        layoutHeight,
        viewport: viewport
          ? { height: typeof viewport.height === 'number' ? viewport.height : layoutHeight, offsetTop: viewport.offsetTop ?? 0 }
          : null,
        topReserve: reserveRef.current?.getBoundingClientRect().height ?? 0,
      })
      setAvailable(next.available)
      // In an installed app the fixed containing block can change after the field has
      // focus. Its bottom is not necessarily documentElement.clientHeight. Keep the
      // same percentage reference as the resting drawer, now ending at the keyboard.
      const standalone = window.matchMedia?.('(display-mode: standalone)')?.matches
      setKeyboardInset(next.lift !== null && standalone && viewport
        ? `calc(100% - ${Math.max(0, viewport.offsetTop) + viewport.height}px)`
        : next.lift)
    }
    measure()
    // A deferred render leaves the previous field position in the first keyboard frame.
    const followViewport = () => {
      flushSync(measure)
      // Reveal the field in the committed layout, including when a viewport pan
      // changes what is visible without changing the drawer's height.
      const sheet = sheetRef.current
      const active = document.activeElement
      if (sheet && active instanceof HTMLElement && active !== sheet && sheet.contains(active)) {
        active.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
      }
    }
    window.addEventListener('resize', followViewport)
    window.visualViewport?.addEventListener('resize', followViewport)
    window.visualViewport?.addEventListener('scroll', followViewport)
    return () => {
      window.removeEventListener('resize', followViewport)
      window.visualViewport?.removeEventListener('resize', followViewport)
      window.visualViewport?.removeEventListener('scroll', followViewport)
      setKeyboardInset(null)
    }
  }, [open])
  const sheetRef = React.useRef<HTMLDivElement | null>(null)
  const bindPanel = React.useCallback((node: HTMLDivElement | null) => {
    sheetRef.current = node
    if (typeof panelRef === 'function') panelRef(node)
    else if (panelRef) (panelRef as React.MutableRefObject<HTMLDivElement | null>).current = node
  }, [panelRef])
  const scrimRef = React.useRef<HTMLDivElement>(null)
  const bodyRef = React.useRef<HTMLDivElement>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const fitted = fit === 'content'

  // The drawer's height when nothing in it has to scroll: the content plus all that stands around the body.
  const [natural, setNatural] = React.useState(0)
  React.useLayoutEffect(() => {
    const sheet = sheetRef.current
    const body = bodyRef.current
    const content = contentRef.current
    if (!open || !fitted || !sheet || !body || !content) return
    const measure = () => {
      const around = sheet.getBoundingClientRect().height - body.getBoundingClientRect().height
      // Less a tenth: sums of fractional heights waver around a whole pixel, and the drawer would step by one.
      setNatural(Math.ceil(around + content.getBoundingClientRect().height - 0.1))
    }
    measure()
    if (typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(measure)
    observer.observe(content)
    return () => observer.disconnect()
  }, [open, fitted])

  // A requested point yields to the reader’s subsequent choice.
  const snap = useDrawerSnap({
    available: fitted ? Math.min(natural || available, available) : available,
    points: fitted ? CONTENT_POINTS : undefined,
    initial: initialPoint,
    onPointChange,
    requested: expandOnKeyboard && keyboardInset !== null ? 'full' : requestedPoint,
    onClose: () => onOpenChange(false),
  })

  React.useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || event.defaultPrevented || sheetRef.current?.getAttribute('aria-hidden') === 'true') return
      onEscapeKeyDown?.(event)
      if (!event.defaultPrevented) {
        event.preventDefault()
        onOpenChange(false)
      }
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [open, onOpenChange, onEscapeKeyDown])

  // Read while rendering: a field inside with `autoFocus` has the focus before the first effect runs.
  const openerRef = React.useRef<Element | null>(null)
  const wasOpen = React.useRef(false)
  if (requestedOpen && !wasOpen.current && typeof document !== 'undefined') openerRef.current = getReturnFocusTarget?.() ?? document.activeElement
  wasOpen.current = requestedOpen
  // What the drawer covers is out of reach: hidden from assistive technology while it is open (toasts are
  // not, they stand above it), and the focus stays out of it (keepTabInside holds the tab key). Not `inert`:
  // that restyles every node of the page, 100 ms for a long chat in WebKit, in the very frame in which the
  // drawer moves in.
  React.useLayoutEffect(() => {
    const sheet = sheetRef.current
    if (!open || !sheet) return
    const focus = new Event('openAutoFocus', { cancelable: true })
    focusTargets.current.onOpenAutoFocus?.(focus)
    if (!focus.defaultPrevented && !sheet.contains(document.activeElement)) sheet.focus({ preventScroll: true })
    const own = [sheet, scrimRef.current, probeRef.current] as Array<Element | null>
    const covered = [...document.body.children].filter((node) =>
      node.childElementCount > 0 && !own.includes(node) && !node.querySelector('.sara-toast__viewport'))
    const hidden = covered.filter((node) => !node.hasAttribute('aria-hidden'))
    for (const node of hidden) node.setAttribute('aria-hidden', 'true')
    // A dropdown that opened the drawer gives the focus back to its button when it has closed, a moment
    // later. That button is where the focus belongs once the drawer closes, not before.
    const onFocusIn = (event: FocusEvent) => {
      const target = event.target as Element
      if (!covered.some((node) => node.contains(target))) return
      const opener = openerRef.current
      // Only a transient menu item needs a replacement. Stray focus must not replace a live trigger.
      if (!opener?.isConnected || opener === document.body || opener.closest('[role="menu"]')) {
        openerRef.current = target
      }
      sheet.focus({ preventScroll: true })
    }
    document.addEventListener('focusin', onFocusIn)
    return () => {
      document.removeEventListener('focusin', onFocusIn)
      for (const node of hidden) node.removeAttribute('aria-hidden')
    }
  }, [open])
  // Closed, the focus goes back to where it was, unless whoever closed the drawer has put it somewhere
  // else (a rename field). Never into a text field: that would bring the phone's keyboard back up.
  React.useEffect(() => {
    if (!open) return
    return () => {
      const targets = focusTargets.current
      if (routeClose.current) {
        routeClose.current = false
        targets.getRouteFocusTarget?.()?.focus({ preventScroll: true })
        return
      }
      const focus = new Event('closeAutoFocus', { cancelable: true })
      targets.onCloseAutoFocus?.(focus)
      if (focus.defaultPrevented) return
      const explicit = targets.getReturnFocusTarget?.()
      const opener = explicit?.isConnected ? explicit : openerRef.current
      const free = !document.activeElement || document.activeElement === document.body
      if (free && opener instanceof HTMLElement && opener.isConnected && !opener.closest('[data-sara-no-return-focus]') &&
        (explicit === opener || (!isTextField(opener) && !opener.isContentEditable))) {
        opener.focus({ preventScroll: true })
      }
    }
  }, [open])
  const keepTabInside = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const sheet = sheetRef.current
    // Events of a menu opened from here arrive through React, too. It looks after its own focus.
    if (event.key !== 'Tab' || event.defaultPrevented || !sheet?.contains(event.target as Node)) return
    const stops = [...sheet.querySelectorAll<HTMLElement>(TAB_STOPS)].filter((node) =>
      node.tabIndex >= 0 && !(node as HTMLButtonElement).disabled && node.getClientRects().length > 0
    )
    const first = stops[0]
    const last = stops[stops.length - 1]
    const here = document.activeElement
    if (event.shiftKey ? here === first || here === sheet : here === last) {
      event.preventDefault()
      ;(event.shiftKey ? last : first)?.focus()
    }
  }

  // The page behind the sheet must not move while the reader scrolls the list (iOS PWA chains a
  // scroll that reaches the list's end into the page, and the whole shell, footer included, goes
  // with it). Three layers: the page does not scroll while the sheet is open; the list does not chain
  // (`overscroll-behavior`, in the list's own stylesheet); and a touch that no scroller can use at
  // its edge is swallowed, which is what older iOS needs.
  React.useEffect(() => {
    if (!open) return
    const html = document.documentElement
    const body = document.body
    const before = {
      htmlOverflow: html.style.overflow,
      htmlOverscroll: html.style.overscrollBehavior,
      bodyOverflow: body.style.overflow,
      bodyOverscroll: body.style.overscrollBehavior,
    }
    html.style.overflow = 'hidden'
    html.style.overscrollBehavior = 'none'
    body.style.overflow = 'hidden'
    body.style.overscrollBehavior = 'none'
    // Nothing may scroll the document while the drawer is open (iOS scrolls it to reveal a focused
    // field even under overflow: hidden): any document scroll is put back at once.
    const lockedX = window.scrollX
    const lockedY = window.scrollY
    const holdScroll = () => {
      if (window.scrollX !== lockedX || window.scrollY !== lockedY) window.scrollTo(lockedX, lockedY)
    }
    window.addEventListener('scroll', holdScroll, { passive: true })

    let startX = 0
    let startY = 0
    const onStart = (event: TouchEvent) => {
      startX = event.touches[0]?.clientX ?? 0
      startY = event.touches[0]?.clientY ?? 0
    }
    const onMove = (event: TouchEvent) => {
      // Once native scrolling has started the browser no longer accepts cancellation.
      if (!event.cancelable) return
      const target = event.target as Element | null
      const dx = (event.touches[0]?.clientX ?? 0) - startX
      const dy = (event.touches[0]?.clientY ?? 0) - startY
      // Horizontal attachment rows and chips need their own native swipe. The document is locked.
      if (Math.abs(dx) > Math.abs(dy)) return
      // Let the nearest scrollable field, list or form consume a vertical drag. A short
      // nested list leaves the gesture to the surrounding form.
      for (let node = target; node && node !== sheetRef.current; node = node.parentElement) {
        if (node.scrollHeight <= node.clientHeight + 1) continue
        if (!node.matches('[data-sara-scroll], [data-sara-scroll-owner], [role="listbox"]') &&
            !/^(auto|scroll)$/.test(getComputedStyle(node).overflowY)) continue
        if (dy > 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1) return
      }
      event.preventDefault()
    }
    const nodes = [sheetRef.current, scrimRef.current].filter(Boolean) as HTMLElement[]
    for (const node of nodes) {
      node.addEventListener('touchstart', onStart, { passive: true })
      node.addEventListener('touchmove', onMove, { passive: false })
    }
    return () => {
      for (const node of nodes) {
        node.removeEventListener('touchstart', onStart)
        node.removeEventListener('touchmove', onMove)
      }
      window.removeEventListener('scroll', holdScroll)
      html.style.overflow = before.htmlOverflow
      html.style.overscrollBehavior = before.htmlOverscroll
      body.style.overflow = before.bodyOverflow
      body.style.overscrollBehavior = before.bodyOverscroll
    }
  }, [open])

  // A tap into a text field of the drawer focuses it without letting iOS scroll the page to reveal
  // it (the drawer itself moves onto the keyboard, see drawerGeometry): the native touch focus is
  // cancelled and replaced by focus({ preventScroll: true }) inside the same gesture, which still
  // opens the keyboard. It also stops the caret being painted at the old place first.
  React.useEffect(() => {
    const sheet = sheetRef.current
    if (!open || !sheet) return
    const onTouchEnd = (event: TouchEvent) => {
      const target = event.target
      if (!isTextField(target) || document.activeElement === target) return
      event.preventDefault()
      target.focus({ preventScroll: true })
    }
    sheet.addEventListener('touchend', onTouchEnd, { passive: false })
    return () => sheet.removeEventListener('touchend', onTouchEnd)
  }, [open])

  if (desktop && closeLabel) {
    return (
      <DesktopSheet open={active} onOpenChange={onOpenChange}>
        <DesktopSheetContent id={id} side="bottom" size="lg" title={title} description={description}
          closeLabel={closeLabel} onEscapeKeyDown={onEscapeKeyDown}
          className={styles.desktopDialog} data-dialog-size={desktopDialogSize}
          overlayClassName={styles.desktopOverlay}
          onOpenAutoFocus={(event) => {
            if (document.documentElement.dataset.saraFocusModality !== 'keyboard') {
              event.preventDefault()
              if (event.currentTarget instanceof HTMLElement) event.currentTarget.focus({ preventScroll: true })
            }
          }}
          onCloseAutoFocus={(event) => {
            const target = routeClose.current ? getRouteFocusTarget?.() : getReturnFocusTarget?.() ?? openerRef.current
            routeClose.current = false
            if (target instanceof HTMLElement && target.isConnected) {
              event.preventDefault()
              if (!target.closest('[data-sara-no-return-focus]')) target.focus({ preventScroll: true })
            }
          }}>
          {children}
        </DesktopSheetContent>
      </DesktopSheet>
    )
  }
  if (!open || typeof document === 'undefined') return null

  const handleLabel = fitted && closeLabel ? closeLabel : resizeLabel
  const heading = header ?? (closeLabel ? (
    <DrawerHeader title={title} closeLabel={closeLabel} onClose={() => onOpenChange(false)} />
  ) : null)
  return createPortal(
    <>
      <div ref={scrimRef} className={styles.scrim} onClick={() => onOpenChange(false)} aria-hidden="true"
        style={keyboardInset === null ? undefined : { insetBlockEnd: keyboardInset }} />
      <div ref={probeRef} className={styles.probe} aria-hidden="true" data-sara-mobile-drawer-probe="">
        <span ref={reserveRef} className={styles.topReserve} data-sara-mobile-drawer-reserve="" />
      </div>
      <div
        ref={bindPanel}
        id={id}
        onTouchStart={onTouchStart}
        onTouchEnd={onTouchEnd}
        data-flush={flush || undefined}
        role="dialog"
        aria-modal="true"
        aria-label={typeof title === 'string' ? title : undefined}
        aria-labelledby={typeof title === 'string' ? undefined : headingId}
        aria-describedby={description ? generated : undefined}
        data-sara-preserve-on-navigation={preserveOnNavigation ? '' : undefined}
        tabIndex={-1}
        onKeyDown={keepTabInside}
        className={styles.sheet}
        data-sara-mobile-drawer=""
        data-fit={fitted ? 'content' : undefined}
        data-header={heading ? 'true' : undefined}
        data-edge={edgeToEdge || automatic ? 'true' : undefined}
        data-dragging={snap.dragging ? 'true' : undefined}
        data-keyboard={keyboardInset === null ? undefined : 'true'}
        style={{
          ...(snap.height === undefined ? {} : { blockSize: snap.height }),
          ...(keyboardInset === null ? {} : { insetBlockEnd: keyboardInset, maxBlockSize: available || undefined }),
        }}
      >
        {handleLabel && (fitted || pointLabels)
          ? <DrawerHandle snap={snap} label={handleLabel} pointLabels={pointLabels} />
          : <LocalizedHandle snap={snap} label={handleLabel} />}
        {heading ? <div id={headingId} className={styles.fixed}>{heading}</div> : null}
        <div ref={bodyRef} className={styles.body}>
          <div className={automatic ? styles.autoScroll : styles.scroller} data-sara-scroll={fitted || automatic ? '' : undefined}>
            <div ref={contentRef} className={styles.content}>
              {description ? <div id={generated} className={styles.description}>{description}</div> : null}
              <DrawerScope.Provider value={null}>{children}</DrawerScope.Provider>
            </div>
          </div>
        </div>
        {footer ? <div className={styles.fixed}>{footer}</div> : null}
      </div>
    </>,
    document.body
  )
}
