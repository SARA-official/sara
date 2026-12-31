'use client'

import * as React from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { Button } from '../../primitives/Button'

import styles from './SideRail.module.css'

export interface SideRailProps extends BasePrimitiveProps {
  title: string
  open: boolean
  onOpenChange: (open: boolean) => void
  openLabel: string
  closeLabel: string
  /** Width in px while open. Omit for the default column width. */
  width?: number
  /** True while the reader drags the edge, so the width follows the pointer without easing. */
  resizing?: boolean
  /** The drag handle, supplied by the page (it owns the resize gesture and where the width is kept). */
  handle?: React.ReactNode
  children: React.ReactNode
}

/**
 * A collapsible column on the right edge of a page. Open: header with title and a close button.
 * Closed: width animates to 0 and a small button floats in the corner to open it again. The content
 * keeps its width while the column animates, so it slides instead of reflowing.
 */
export function SideRail({ title, open, onOpenChange, openLabel, closeLabel, width, resizing = false, handle, children, className, 'data-testid': testId }: SideRailProps) {
  return (
    <>
      {open ? null : (
        <Button
          className={styles.reopen}
          variant="secondary"
          size="xs"
          iconOnly
          icon="action.peek"
          aria-label={openLabel}
          title={openLabel}
          onClick={() => onOpenChange(true)}
        />
      )}
      <aside
        data-testid={testId}
        data-open={open ? 'true' : 'false'}
        data-resizing={resizing ? 'true' : undefined}
        style={width ? ({ '--side-rail-width': `${width}px` } as React.CSSProperties) : undefined}
        aria-label={title}
        aria-hidden={open ? undefined : true}
        inert={open ? undefined : true}
        className={cn(styles.root, className)}
      >
        {open ? handle : null}
        <div className={styles.inner}>
          <header className={styles.header}>
            <h2 className={styles.title}>{title}</h2>
            <Button
              variant="ghost"
              size="xs"
              iconOnly
              icon="action.toggleSidebar"
              aria-label={closeLabel}
              title={closeLabel}
              onClick={() => onOpenChange(false)}
            />
          </header>
          <div className={styles.scroll}>{children}</div>
        </div>
      </aside>
    </>
  )
}
