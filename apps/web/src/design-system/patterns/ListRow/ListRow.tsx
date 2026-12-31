import * as React from 'react'

import { SaraIcon } from '../../icons'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './ListRow.module.css'

export interface ListRowProps
  extends BasePrimitiveProps, Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'title' | 'className'> {
  /** With `href` the row is a link instead of a button. */
  href?: string
  /** Link component for `href`, for example Next's `Link`. Default `a`. */
  as?: React.ElementType
  /** The open or picked row: selection fill and the accent bar at the start edge. Sets `aria-current` unless given. */
  selected?: boolean
  /** Strong first line, at most two lines. */
  title?: React.ReactNode
  /** Quiet text under the title, at most two lines. */
  preview?: React.ReactNode
  /** Last line: date, sender, counts. */
  meta?: React.ReactNode
  /** Avatar or icon before the text. */
  leading?: React.ReactNode
  /** Mark at the end of the title line (pin, badge). Not interactive: the row is one button. */
  trailing?: React.ReactNode
  /** Native tooltip; `title` is the visible first line here. */
  tooltip?: string
  /** `none` for rows that sit in a list with its own dividers. Default draws a hairline between rows. */
  divider?: 'line' | 'none'
  /** The row opens content below it: sets `aria-expanded` and draws the chevron at the end. */
  expanded?: boolean
  /** `compact`: 30 px with a one line title for a mouse (tray, agenda, choice list); touch keeps 44 px. */
  density?: 'default' | 'compact'
}

/**
 * A full width list row that is one native button with several lines of content (notes, mail, search results).
 * Every button prop passes through (drag, context menu, touch, aria, data). `children` replaces or follows the slots.
 */
export const ListRow = React.forwardRef<HTMLButtonElement, ListRowProps>(function ListRow(
  {
    selected = false,
    title,
    preview,
    meta,
    leading,
    trailing,
    tooltip,
    divider = 'line',
    density = 'default',
    expanded,
    children,
    className,
    href,
    as: LinkComponent = 'a',
    type,
    'aria-current': ariaCurrent,
    ...props
  },
  ref
) {
  const shared = {
    ...props,
    title: tooltip,
    'aria-current': ariaCurrent ?? (selected ? ('true' as const) : undefined),
    'aria-expanded': expanded ?? props['aria-expanded'],
    'data-expanded': expanded || undefined,
    'data-selected': selected || undefined,
    'data-row-density': density === 'compact' ? 'compact' : undefined,
    'data-divider': divider === 'none' ? 'none' : undefined,
    className: cn(styles.root, className),
  }
  const content = (
    <>
      {leading ? <span className={styles.leading}>{leading}</span> : null}
      <span className={styles.content}>
        {title || trailing ? (
          <span className={styles.head}>
            <span className={styles.title}>{title}</span>
            {trailing ? <span className={styles.trailing}>{trailing}</span> : null}
          </span>
        ) : null}
        {preview ? <span className={styles.preview}>{preview}</span> : null}
        {children}
        {meta ? <span className={styles.meta}>{meta}</span> : null}
      </span>
      {expanded !== undefined ? (
        <span className={styles.chevron} aria-hidden="true">
          <SaraIcon name="navigation.chevronRight" size="sm" decorative />
        </span>
      ) : null}
    </>
  )
  if (href !== undefined && !props.disabled) {
    const { disabled: _disabled, ...linkProps } = shared
    void _disabled
    return (
      <LinkComponent {...linkProps} ref={ref} href={href}>
        {content}
      </LinkComponent>
    )
  }
  return (
    <button {...shared} ref={ref} type={type ?? 'button'}>
      {content}
    </button>
  )
})
