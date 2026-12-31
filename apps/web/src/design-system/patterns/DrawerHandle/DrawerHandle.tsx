'use client'

import * as React from 'react'

import { cn } from '../../utilities/cn'

import styles from './DrawerHandle.module.css'
import { type DrawerPoint, type DrawerSnap } from './useDrawerSnap'

export interface DrawerHandleProps {
  snap: DrawerSnap
  /** Accessible name of the handle. */
  label: string
  /** Spoken value of each point, e.g. Small, Medium, Large. Point mode only. */
  pointLabels?: Record<DrawerPoint, string>
  /**
   * Stops mode (the snap came from `useDrawerSnap({ stops })`): the slider range is the stop index
   * range, 0 to `stopCount - 1`, unless `valueMin` shifts it (the footer counts rows from 1).
   */
  stopCount?: number
  /** First value of the range in stops mode (default 0): rows start at 1. */
  valueMin?: number
  /** Spoken value in stops mode, e.g. "2 rows". Without it the number is spoken. */
  valueText?: string
  /**
   * 'vertical' (default): the bar of a bottom drawer. 'horizontal': a side drawer's resize strip, a
   * 4 x 40 grip on a 16 px wide hit strip (ew-resize), aria-orientation horizontal.
   */
  orientation?: 'vertical' | 'horizontal'
  className?: string
}

/**
 * The grip at the top of every resizable drawer. It owns no behaviour of its own: drag, tap and
 * keys come from `useDrawerSnap`, so every drawer resizes the same way.
 */
export function DrawerHandle({ snap, label, pointLabels, stopCount, valueMin = 0, valueText, orientation = 'vertical', className }: DrawerHandleProps) {
  // One height only: the grip has no value to set, it closes the drawer. That is a button.
  const value = stopCount === undefined && snap.count === 1 ? { role: 'button' } : {
    role: 'slider',
    'aria-orientation': orientation === 'horizontal' ? 'horizontal' as const : 'vertical' as const,
    'aria-valuemin': stopCount === undefined ? 0 : valueMin,
    'aria-valuemax': stopCount === undefined ? (snap.count ?? 3) - 1 : valueMin + Math.max(stopCount, 1) - 1,
    'aria-valuenow': stopCount === undefined ? snap.index : valueMin + snap.index,
    'aria-valuetext': stopCount === undefined ? pointLabels?.[snap.point] : valueText,
  }
  return (
    <div
      {...snap.handleProps}
      {...value}
      tabIndex={0}
      aria-label={label}
      data-dragging={snap.dragging ? 'true' : undefined}
      data-orientation={orientation}
      className={cn(styles.handle, orientation === 'horizontal' && styles.horizontal, className)}
    >
      <span className={styles.bar} aria-hidden="true" />
    </div>
  )
}
