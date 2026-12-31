import * as React from 'react'

import { SaraIcon, type IconName } from '../../icons'
import type { BasePrimitiveProps, PrimitiveTone } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './StatTile.module.css'

export interface StatTileProps
  extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLElement>, 'children' | 'className' | 'onSelect'> {
  /** What is counted, already translated. */
  label: React.ReactNode
  /** The value, already formatted for the locale. Use a dash or a word when it is unknown, never 0. */
  value: React.ReactNode
  /** One quiet line under the value: period, comparison, source. */
  hint?: React.ReactNode
  /** Colours the value only. Say the state in `hint` or `label` as well. */
  tone?: PrimitiveTone
  /** `sm`: a dense row of many tiles. */
  size?: 'sm' | 'md'
  /** An `InfoPopover` beside the label. */
  info?: React.ReactNode
  icon?: IconName
  /** Makes the tile a button (the number is a filter). `info` is not drawn then: a button holds no second control. */
  onSelect?: () => void
  /** With `onSelect`: this filter is on. */
  pressed?: boolean
  /** `plain` has no frame, for tiles inside a card. */
  appearance?: 'card' | 'plain'
}

/** One number with its name (KPI). Put several in a grid; the tile takes the width of its cell. */
export const StatTile = React.forwardRef<HTMLElement, StatTileProps>(function StatTile(
  { label, value, hint, tone = 'neutral', size = 'md', info, icon, onSelect, pressed, appearance = 'card', className, ...props },
  ref
) {
  const content = (
    <>
      <span className={styles.head}>
        <span className={styles.label}>
          {icon ? <SaraIcon name={icon} size="sm" decorative className={styles.icon} /> : null}
          {label}
        </span>
        {info && !onSelect ? <span className={styles.info}>{info}</span> : null}
      </span>
      <span className={styles.value}>{value}</span>
      {hint ? <span className={styles.hint}>{hint}</span> : null}
    </>
  )
  const shared = {
    ...props,
    'data-appearance': appearance,
    'data-size': size,
    'data-tone': tone,
  }
  if (onSelect) {
    return (
      <button
        {...shared}
        ref={ref as React.Ref<HTMLButtonElement>}
        type="button"
        aria-pressed={pressed}
        className={cn(styles.root, styles.interactive, className)}
        onClick={(event) => {
          props.onClick?.(event)
          if (!event.defaultPrevented) onSelect()
        }}
      >
        {content}
      </button>
    )
  }
  return (
    <div {...shared} ref={ref as React.Ref<HTMLDivElement>} className={cn(styles.root, className)}>
      {content}
    </div>
  )
})
