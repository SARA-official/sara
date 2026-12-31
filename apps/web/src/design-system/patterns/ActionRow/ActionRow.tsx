import * as React from 'react'

import { SaraIcon, type IconName } from '../../icons'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './ActionRow.module.css'

export interface ActionRowProps
  extends BasePrimitiveProps, Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'children' | 'className'> {
  label: React.ReactNode
  /** Second line: what happens, where it goes. */
  description?: React.ReactNode
  icon?: IconName
  /** A picture or avatar instead of `icon`. */
  leading?: React.ReactNode
  /** Draws the glyph on a 36 px tile (add sheet). */
  iconFrame?: boolean
  /** Value, count or check at the end. */
  trailing?: React.ReactNode
  tone?: 'default' | 'danger'
  /** Depth in a folder tree: one icon column of indent per level. */
  depth?: number
  /**
   * `compact` is the row of a menu that is as high as its rows (a drawer with `fit="content"`, a popover): one line,
   * 44 px and 15 px text on a phone or touch, 30 px and label text for a mouse, 8 px of its own at both ends.
   */
  density?: 'default' | 'compact'
}

/** A full width action or choice of a phone sheet: at least 48 px, one native button. Put rows into `ActionRowList`. */
export const ActionRow = React.forwardRef<HTMLButtonElement, ActionRowProps>(function ActionRow(
  { label, description, icon, leading, iconFrame = false, trailing, tone = 'default', depth = 0, density = 'default', className, style, type, ...props },
  ref
) {
  return (
    <button
      {...props}
      ref={ref}
      type={type ?? 'button'}
      data-tone={tone === 'danger' ? 'danger' : undefined}
      data-density={density === 'compact' ? 'compact' : undefined}
      className={cn(styles.root, className)}
      style={depth > 0 ? ({ ...style, '--sara-action-row-depth': depth } as React.CSSProperties) : style}
    >
      {leading || icon ? (
        <span className={styles.leading} data-frame={iconFrame || undefined}>
          {leading ?? (icon ? <SaraIcon name={icon} size={density === 'compact' ? 'md' : 'lg'} decorative /> : null)}
        </span>
      ) : null}
      <span className={styles.text}>
        <span className={styles.label}>{label}</span>
        {description ? <span className={styles.description}>{description}</span> : null}
      </span>
      {trailing !== undefined && trailing !== null ? <span className={styles.trailing}>{trailing}</span> : null}
    </button>
  )
})

/** Rows with a hairline between them; `divider="none"` for the compact rows of a menu. */
export function ActionRowList({ children, className, label, divider = 'line' }: { children: React.ReactNode; className?: string; label?: string; divider?: 'line' | 'none' }) {
  return (
    <div role={label ? 'group' : undefined} aria-label={label} data-divider={divider === 'none' ? 'none' : undefined} className={cn(styles.list, className)}>
      {children}
    </div>
  )
}
