'use client'

import * as React from 'react'

import styles from './ColumnResizeHandle.module.css'

export interface ColumnResizeHandleProps {
  /** `end`: sits on the column's trailing edge (chat rail). `start`: inside its leading edge (companion). */
  edge: 'end' | 'start'
  dragging: boolean
  onPointerDown: (event: React.PointerEvent<HTMLDivElement>) => void
  onDoubleClick: () => void
  min: number
  max: number
  value: number
  label: string
  title: string
}

/** The separator handle both resizable side columns use; the gesture itself is `useChatRailResize`. */
export function ColumnResizeHandle({
  edge,
  dragging,
  onPointerDown,
  onDoubleClick,
  min,
  max,
  value,
  label,
  title,
}: ColumnResizeHandleProps) {
  const [hovered, setHovered] = React.useState(false)
  const active = hovered || dragging
  return (
    <div
      className={`${styles.handle} ${edge === 'end' ? styles.edgeEnd : styles.edgeStart}`}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
      onPointerDown={onPointerDown}
      onDoubleClick={onDoubleClick}
      role="separator"
      aria-orientation="vertical"
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={value}
      aria-label={label}
      title={title}
      tabIndex={0}
    >
      <span className={active ? `${styles.grab} ${styles.grabActive}` : styles.grab} />
    </div>
  )
}
