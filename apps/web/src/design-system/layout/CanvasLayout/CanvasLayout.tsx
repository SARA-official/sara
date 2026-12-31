'use client'

import {
  useRef,
  type KeyboardEventHandler,
  type PointerEventHandler,
  type ReactNode,
  type WheelEventHandler,
} from 'react'

import type { RouteLayoutType } from '@sara/contracts'

import { useNestedScrollOwnerWarning } from '../AppFrame/layout-invariants'
import styles from './CanvasLayout.module.css'

export const CANVAS_LAYOUT_TYPE = 'canvas' satisfies RouteLayoutType

export interface CanvasLayoutProps {
  /** Content rendered inside the pan-and-zoom surface. */
  canvas: ReactNode
  /** Optional inspector with its own vertical scroll owner. */
  inspector?: ReactNode
  /** Accessible name for the keyboard-focusable canvas region. */
  canvasLabel: string
  /** Accessible name for the optional inspector region. */
  inspectorLabel: string
  /** Feature-level wheel input used to implement pan or zoom. */
  onCanvasWheel?: WheelEventHandler<HTMLDivElement>
  /** Feature-level pointer input used to begin a pan gesture. */
  onCanvasPointerDown?: PointerEventHandler<HTMLDivElement>
  /** Feature-level keyboard input used for keyboard pan and zoom controls. */
  onCanvasKeyDown?: KeyboardEventHandler<HTMLDivElement>
}

export function CanvasLayout({
  canvas,
  inspector,
  canvasLabel,
  inspectorLabel,
  onCanvasWheel,
  onCanvasPointerDown,
  onCanvasKeyDown,
}: CanvasLayoutProps) {
  const rootRef = useRef<HTMLDivElement>(null)
  useNestedScrollOwnerWarning(rootRef, 'CanvasLayout')

  const hasInspector = inspector !== null && inspector !== undefined && inspector !== false

  return (
    <div
      ref={rootRef}
      className={styles.root}
      data-has-inspector={hasInspector}
      data-sara-layout={CANVAS_LAYOUT_TYPE}
    >
      <div
        className={styles.canvas}
        role="region"
        aria-label={canvasLabel}
        tabIndex={0}
        data-sara-scroll-owner="canvas-pan-zoom"
        data-sara-pan-zoom-owner="true"
        onWheel={onCanvasWheel}
        onPointerDown={onCanvasPointerDown}
        onKeyDown={onCanvasKeyDown}
      >
        {canvas}
      </div>

      {hasInspector ? (
        <aside
          className={styles.inspector}
          role="region"
          aria-label={inspectorLabel}
          tabIndex={0}
          data-sara-scroll-owner="canvas-inspector"
        >
          {inspector}
        </aside>
      ) : null}
    </div>
  )
}
