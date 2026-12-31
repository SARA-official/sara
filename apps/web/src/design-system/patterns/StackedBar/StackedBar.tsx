import { cn } from '../../utilities/cn'
import type { BasePrimitiveProps } from '../../primitives/_contract'

import styles from './StackedBar.module.css'

/** Work states; `info` (blue) and `violet` are for other categories that must stand apart side by side. */
export type StackedBarTone = 'proposal' | 'open' | 'progress' | 'waiting' | 'review' | 'accepted' | 'done' | 'danger' | 'info' | 'violet'

export interface StackedBarSegment {
  key: string
  /** Localized name of the part: hover text "name: count (share)" and part of the bar's accessible name. */
  label: string
  count: number
  tone: StackedBarTone
}

export interface StackedBarProps extends BasePrimitiveProps {
  /** What the bar shows. The accessible name adds every drawn part, so do not repeat the numbers here. */
  label: string
  segments: readonly StackedBarSegment[]
  /** `md` 10 px (a block of its own), `sm` 6 px (inside a row or a card). */
  size?: 'sm' | 'md'
}

function describe(segment: StackedBarSegment, total: number) {
  const percent = Math.round((segment.count / total) * 100)
  return `${segment.label}: ${segment.count} (${percent === 0 ? '<1' : percent}%)`
}

/** Shares of one whole, one filled segment per part. Pair it with a legend that names the numbers. */
export function StackedBar({ label, segments, size = 'md', className, 'data-testid': testId }: StackedBarProps) {
  const parts = segments.filter((segment) => segment.count > 0)
  const total = parts.reduce((sum, segment) => sum + segment.count, 0)
  const name = parts.length > 0 ? `${label}: ${parts.map((part) => describe(part, total)).join(', ')}` : label
  return (
    <div aria-label={name} className={cn(styles.root, className)} data-size={size} data-testid={testId} role="img">
      {parts.map((segment) => (
        <span
          className={styles.segment}
          data-tone={segment.tone}
          key={segment.key}
          style={{ flexGrow: segment.count }}
          title={describe(segment, total)}
        />
      ))}
    </div>
  )
}

/** The legend's colour mark for one tone, so a list beside the bar uses exactly its colours. */
export function StackedBarSwatch({ tone }: { tone: StackedBarTone }) {
  return <span aria-hidden="true" className={styles.swatch} data-tone={tone} />
}
