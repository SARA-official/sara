'use client'

import * as React from 'react'
import { createPortal } from 'react-dom'

import { useKeyboardOpen } from '@/lib/hooks/useKeyboardOpen'

import { SaraIcon } from '../../icons/SaraIcon'
import { Button } from '../../primitives/Button'
import { cn } from '../../utilities/cn'
import { useNarrowViewport } from '../../utilities/useNarrowViewport'

import { useInputDockAway, type InputDockController } from './dock-state'
import styles from './InputDock.module.css'
import { useDockDrag } from './use-dock-drag'
import { useDockLayer } from './use-dock-layer'

export interface InputDockProps {
  dock: InputDockController
  /** Text or files are in the field: it stays, wherever the reader scrolls. */
  holds?: boolean
  labels: { show: string; hide: string }
  /** One quiet line about the page's own work. On a phone it stands above the field, elsewhere below it. */
  line?: React.ReactNode
  /** The place above the field and its handle: at its right edge, on a phone on the axis of the menu button. */
  cornerRef?: React.Ref<HTMLDivElement>
  className?: string
  /** The field. Its visible box carries `data-input-dock-box`: the handle is as tall as it. */
  children: React.ReactNode
}

const WRITES = 'textarea, input, [contenteditable="true"]'

/**
 * The docked input of a page (see README). On a phone it moves to the right into its handle and back;
 * from 768 px on it only sticks to the bottom and looks as the page draws it. The handle and the corner
 * stand in a layer beside the scroller, so scrolling does not concern them.
 */
export const InputDock = React.forwardRef<HTMLDivElement, InputDockProps>(function InputDock(
  { dock, holds = false, labels, line, cornerRef, className, children },
  forwardedRef
) {
  const narrow = useNarrowViewport()
  const away = useInputDockAway(dock) && narrow
  const keyboardOpen = useKeyboardOpen({ thresholdPx: 150, focusedThresholdPx: 50 })
  const rootRef = React.useRef<HTMLDivElement>(null)
  const fieldRef = React.useRef<HTMLDivElement>(null)
  const { host, layerRef, measure } = useDockLayer(rootRef)
  React.useImperativeHandle(forwardedRef, () => rootRef.current as HTMLDivElement)

  React.useLayoutEffect(() => dock.holds(holds), [dock, holds])
  /* `data-gone`: the field is away, no finger holds it and nothing moves any more. Then it is not painted
     at all (owner's iPhone, 2026-12-29: beside the screen its blur was composited with every scroll). */
  const settle = React.useCallback(() => {
    const root = rootRef.current
    if (!root) return
    root.removeAttribute('data-gone')
    if (root.dataset.inputDock !== 'away' || root.hasAttribute('data-drag')) return
    const way = (root.getAnimations?.() ?? []).filter((part) => part.playState !== 'finished')
    if (way.length === 0) root.setAttribute('data-gone', '')
    // A way that is broken off has a finger or another decision after it, and that settles anew.
    else Promise.all(way.map((part) => part.finished)).then(settle, () => undefined)
  }, [])
  React.useLayoutEffect(() => {
    // Set by hand: React 18 and 19 do not agree on how to write this attribute.
    fieldRef.current?.toggleAttribute('inert', away)
    settle()
  }, [away, settle])

  const decide = React.useCallback(
    (nextAway: boolean) => {
      const active = document.activeElement
      if (nextAway && active instanceof HTMLElement && rootRef.current?.contains(active)) active.blur()
      dock.byHand(nextAway)
      requestAnimationFrame(measure)
    },
    [dock, measure]
  )
  /* Without a finger the focus goes along: from "hide" to the handle and back. The field itself is not
     focused, because that opens the keyboard, or on Today the conversation. */
  const followFocus = (part: 'handle' | 'hide') =>
    requestAnimationFrame(() =>
      (part === 'handle' ? layerRef : rootRef).current
        ?.querySelector<HTMLElement>(`[data-input-dock-part="${part}"]`)
        ?.focus({ preventScroll: true })
    )

  const isWriting = () => dock.getState().writing
  const drag = { rootRef, layerRef, onDecide: decide, onLeave: settle }
  const field = useDockDrag({ ...drag, from: 'field', enabled: () => narrow && !isWriting() })
  const handle = useDockDrag({ ...drag, from: 'handle', enabled: () => narrow })

  return (
    <>
      <div
        ref={rootRef}
        className={cn(styles.root, className)}
        data-input-dock={away ? 'away' : 'here'}
        data-keyboard={keyboardOpen ? '' : undefined}
      >
        <div className={styles.ground} aria-hidden="true" />
        <div className={styles.clip}>
          <div
            ref={fieldRef}
            className={styles.field}
            data-input-dock-part="field"
            onFocusCapture={(event) => {
              if ((event.target as Element).matches(WRITES)) dock.writing(true)
            }}
            onBlurCapture={(event) => {
              if ((event.target as Element).matches(WRITES)) dock.writing(false)
            }}
            {...field}
          >
            {/* The swipe for whoever cannot swipe: seen only while it has the focus. */}
            <span className={styles.hide}>
              <Button
                size="lg"
                variant="neutral"
                compactPadding
                data-input-dock-part="hide"
                onClick={() => {
                  decide(true)
                  followFocus('handle')
                }}
              >
                {labels.hide}
              </Button>
            </span>
            {children}
          </div>
        </div>
        {line ? <div className={styles.line}>{line}</div> : null}
      </div>
      {host
        ? createPortal(
            <div ref={layerRef} className={styles.layer} data-input-dock-layer={away ? 'away' : 'here'}>
              <div ref={cornerRef} className={styles.corner} />
              <button
                type="button"
                className={styles.handle}
                data-input-dock-part="handle"
                aria-label={labels.show}
                aria-hidden={away ? undefined : true}
                tabIndex={away ? 0 : -1}
                {...handle}
                onClick={(event) => {
                  decide(false)
                  if (event.detail === 0) followFocus('hide')
                }}
              >
                <span className={styles.grip} aria-hidden="true">
                  <SaraIcon name="navigation.back" size="sm" decorative />
                </span>
              </button>
            </div>,
            host
          )
        : null}
    </>
  )
})
