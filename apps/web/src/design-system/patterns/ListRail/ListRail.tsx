'use client'

import * as React from 'react'

import { SaraIcon, type IconName } from '../../icons'
import type { BasePrimitiveProps } from '../../primitives/_contract'
import { cn } from '../../utilities/cn'

import styles from './ListRail.module.css'

export interface ListRailProps extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLElement>, 'className'> {
  /** Accessible name of this second navigation. */
  label: string
}

/** The second navigation beside a list: views, labels, folders. The pane around it owns width and scrolling. */
export const ListRail = React.forwardRef<HTMLElement, ListRailProps>(function ListRail(
  { label, className, ...props },
  ref
) {
  return <nav {...props} ref={ref} aria-label={label} className={cn(styles.root, className)} />
})

export interface ListRailGroupProps extends BasePrimitiveProps {
  heading?: React.ReactNode
  /** Small control at the end of the heading (add, manage). */
  action?: React.ReactNode
  /** The heading folds the group. */
  collapsible?: boolean
  defaultOpen?: boolean
  open?: boolean
  onOpenChange?: (open: boolean) => void
  children: React.ReactNode
}

export function ListRailGroup({
  heading,
  action,
  collapsible = false,
  defaultOpen = true,
  open,
  onOpenChange,
  children,
  className,
  'data-testid': testId,
}: ListRailGroupProps) {
  const id = React.useId()
  const [ownOpen, setOwnOpen] = React.useState(defaultOpen)
  const shown = !collapsible || (open ?? ownOpen)
  return (
    <section
      data-testid={testId}
      aria-labelledby={heading ? `${id}-heading` : undefined}
      className={cn(styles.group, className)}
    >
      {heading ? (
        <div className={styles.headingRow}>
          <h2 id={`${id}-heading`} className={styles.heading}>
            {collapsible ? (
              <button
                type="button"
                className={styles.toggle}
                aria-expanded={shown}
                aria-controls={`${id}-list`}
                onClick={() => {
                  if (open === undefined) setOwnOpen(!shown)
                  onOpenChange?.(!shown)
                }}
              >
                <span>{heading}</span>
                <span className={styles.chevron} data-open={shown || undefined}>
                  <SaraIcon name="navigation.chevronRight" size="xs" decorative />
                </span>
              </button>
            ) : (
              heading
            )}
          </h2>
          {action ? <span className={styles.action}>{action}</span> : null}
        </div>
      ) : null}
      <div id={`${id}-list`} role="list" className={styles.items} hidden={!shown}>
        {children}
      </div>
    </section>
  )
}

/** A quiet line under a group: why a count is missing, what a view holds. */
export function ListRailHint({ children, className }: { children: React.ReactNode; className?: string }) {
  return <p className={cn(styles.hint, className)}>{children}</p>
}

export interface ListRailItemProps extends BasePrimitiveProps, Omit<React.HTMLAttributes<HTMLElement>, 'className' | 'onSelect'> {
  label: React.ReactNode
  icon?: IconName
  /** A `ColorSwatch` or `Avatar` instead of `icon`. */
  leading?: React.ReactNode
  count?: React.ReactNode
  /** The count is not known: drawn as "?" in a quieter tone. `countTitle` says why, on hover and to screen readers. */
  countUnknown?: boolean
  countTitle?: string
  /** `attention`: something waits here. */
  countTone?: 'default' | 'attention'
  /** Control at the end of the row, beside the button or link (never inside it). */
  action?: React.ReactNode
  /** The open entry. */
  current?: boolean
  /** Folder depth: one icon column of indent per level. */
  depth?: number
  disabled?: boolean
  /** Full text of a cut label, or the reason why it is disabled. */
  title?: string
  /** With `href` the row is a link. */
  href?: string
  /** Link component for `href`, for example Next's `Link`. Default `a`. */
  as?: React.ElementType
}

export const ListRailItem = React.forwardRef<HTMLElement, ListRailItemProps>(function ListRailItem(
  {
    label,
    icon,
    leading,
    count,
    countUnknown = false,
    countTitle,
    countTone = 'default',
    action,
    current = false,
    depth = 0,
    disabled = false,
    href,
    as: LinkComponent = 'a',
    className,
    style,
    ...props
  },
  ref
) {
  const content = (
    <>
      {leading || icon ? (
        <span className={styles.leading}>
          {leading ?? (icon ? <SaraIcon name={icon} size="sm" decorative /> : null)}
        </span>
      ) : null}
      <span className={styles.label}>{label}</span>
      {count !== undefined || countUnknown ? (
        <span
          className={styles.count}
          title={countTitle}
          data-unknown={countUnknown || undefined}
          data-tone={countTone === 'attention' ? 'attention' : undefined}
        >
          {countUnknown ? (
            countTitle ? (
              <>
                <span aria-hidden="true">?</span>
                <span className={styles.spoken}>{` ${countTitle}`}</span>
              </>
            ) : (
              '?'
            )
          ) : (
            count
          )}
        </span>
      ) : null}
    </>
  )
  const shared = {
    ...props,
    'aria-current': props['aria-current'] ?? (current ? ('page' as const) : undefined),
    className: cn(styles.item, className),
    style: depth > 0 ? ({ ...style, '--sara-list-rail-depth': depth } as React.CSSProperties) : style,
  }
  return (
    <div role="listitem" className={styles.itemRow}>
      {href !== undefined && !disabled ? (
        <LinkComponent {...shared} ref={ref} href={href}>
          {content}
        </LinkComponent>
      ) : (
        <button {...shared} ref={ref as React.Ref<HTMLButtonElement>} type="button" disabled={disabled}>
          {content}
        </button>
      )}
      {action ? <span className={styles.itemAction}>{action}</span> : null}
    </div>
  )
})
