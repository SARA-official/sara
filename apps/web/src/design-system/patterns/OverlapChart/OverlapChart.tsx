import type { CSSProperties } from 'react'

import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './OverlapChart.module.css'

export interface OverlapChartBar {
  label: string
  /** Minutes since midnight. */
  start: number
  end: number
  row: 0 | 1
}

export interface OverlapChartProps extends BasePrimitiveProps {
  day: string
  overlapLabel: string
  /** Visible window, minutes since midnight. */
  from: number
  to: number
  overlap: readonly [number, number]
  bars: readonly OverlapChartBar[]
  formatTime: (minutes: number) => string
  /** Buttons for the choices. */
  children?: React.ReactNode
}

function pct(value: number, from: number, to: number): number {
  return ((Math.min(Math.max(value, from), to) - from) / (to - from)) * 100
}

/** Two appointments on one hour grid, with the overlapping stretch highlighted. */
export function OverlapChart({ day, overlapLabel, from, to, overlap, bars, formatTime, children, className, 'data-testid': testId }: OverlapChartProps) {
  const style = (start: number, end: number): CSSProperties => ({
    insetInlineStart: `${pct(start, from, to)}%`,
    inlineSize: `${pct(end, from, to) - pct(start, from, to)}%`,
  })
  return (
    <div data-testid={testId} className={cn(styles.root, className)}>
      <div className={styles.header}>
        <span className={styles.day}>{day}</span>
        <span className={styles.overlap}>{overlapLabel}</span>
      </div>
      <div className={styles.chart}>
        <span className={styles.overlapBand} style={style(overlap[0], overlap[1])} />
        {bars.map((bar) => (
          <span key={bar.label} className={cn(styles.bar, bar.row === 1 && styles.second)} style={style(bar.start, bar.end)}>
            <span className={styles.barLabel}>{bar.label}</span>
            <span className={styles.barTime}>
              {formatTime(bar.start)}–{formatTime(bar.end)}
            </span>
          </span>
        ))}
      </div>
      <div className={styles.axis} aria-hidden="true">
        <span>{formatTime(from)}</span>
        <span>{formatTime(to)}</span>
      </div>
      {children ? <div className={styles.choices}>{children}</div> : null}
    </div>
  )
}
