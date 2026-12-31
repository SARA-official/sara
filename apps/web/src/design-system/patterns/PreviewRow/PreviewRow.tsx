'use client'

import * as React from 'react'

import { cn } from '../../utilities/cn'

import styles from './PreviewRow.module.css'

export interface PreviewListProps extends React.HTMLAttributes<HTMLDivElement> {
  /**
   * The rows keep a gutter at the start for the unread dot (default). A list without unread dots turns it off:
   * the text then starts and ends 16 px from the edge of the list.
   */
  unreadGutter?: boolean
}

/** The boxed list the rows stand in. Give it the list semantics that fit (`role="listbox"`, a key handler). */
export const PreviewList = React.forwardRef<HTMLDivElement, PreviewListProps>(
  function PreviewList({ className, unreadGutter = true, ...props }, ref) {
    return <div {...props} ref={ref} className={cn(styles.list, className)} data-gutter={unreadGutter ? undefined : 'none'} />
  }
)

export interface PreviewRowMarkProps {
  /** Accessible name and hover text; the glyph inside is decorative. */
  label: string
  /** `attention`: what the reader marked to keep in sight (a pinned note). */
  tone?: 'default' | 'warning' | 'attention'
  children: React.ReactNode
}

/** A bare mark before the date: pinned, attachment, important. */
export function PreviewRowMark({ label, tone = 'default', children }: PreviewRowMarkProps) {
  return (
    <span className={styles.mark} data-tone={tone === 'default' ? undefined : tone} role="img" aria-label={label} title={label}>
      {children}
    </span>
  )
}

export interface PreviewRowProps extends Omit<React.HTMLAttributes<HTMLDivElement>, 'title'> {
  /** First line: sender or title. */
  heading?: React.ReactNode
  /** Regular weight in the secondary colour (sent mail without a recipient). */
  headingQuiet?: boolean
  /** A strong heading on every row, without the unread dot (notes). */
  strong?: boolean
  unread?: boolean
  /** Accessible name of the unread dot; without it no dot is drawn. */
  unreadLabel?: string
  /** Quiet text behind the heading. */
  org?: React.ReactNode
  /** `PreviewRowMark`s before the date. */
  meta?: React.ReactNode
  date?: React.ReactNode
  /** Short weekday before the date; it goes when the row is too narrow. */
  weekday?: string
  /** A small control after the date. */
  action?: React.ReactNode
  /** Second line, one line. */
  subject?: React.ReactNode
  subjectClassName?: string
  /** Up to two lines. */
  preview?: React.ReactNode
  /** Tint of the chosen row. */
  selected?: boolean
  /** No divider below. */
  last?: boolean
  /** The row is its own button (no listbox around it) and may be pressed and held. */
  pressable?: boolean
  /** Replaces the standard lines, for a loading placeholder. */
  children?: React.ReactNode
}

/** One row of a message or note list: gutter with the unread dot, heading and date, subject, preview. */
export const PreviewRow = React.forwardRef<HTMLDivElement, PreviewRowProps>(function PreviewRow(
  {
    heading, headingQuiet = false, strong = false, unread = false, unreadLabel, org, meta, date, weekday, action,
    subject, subjectClassName, preview, selected = false, last = false, pressable = false, children,
    className, role, tabIndex, onKeyDown, ...props
  },
  ref
) {
  return (
    <div
      {...props}
      ref={ref}
      role={role ?? (pressable ? 'button' : undefined)}
      tabIndex={tabIndex ?? (pressable ? 0 : undefined)}
      onKeyDown={(event) => {
        onKeyDown?.(event)
        if (!pressable || event.defaultPrevented || event.target !== event.currentTarget) return
        if (event.key !== 'Enter' && event.key !== ' ') return
        event.preventDefault()
        event.currentTarget.click()
      }}
      className={cn(styles.row, className)}
      data-unread={unread || undefined}
      data-strong={strong || undefined}
      data-selected={selected || undefined}
      data-last={last || undefined}
      data-pressable={pressable || undefined}
    >
      {children ?? (
        <>
          {unread && unreadLabel ? <span className={styles.dot} role="img" aria-label={unreadLabel} /> : null}
          <div className={styles.line}>
            <span className={styles.name}>
              <span className={styles.nameText} data-quiet={headingQuiet || undefined}>
                {heading}
              </span>
              {org ? <span className={styles.org}>{org}</span> : null}
            </span>
            <span className={styles.meta}>
              {meta}
              <span className={styles.date}>
                {weekday ? <span className={styles.weekday}>{weekday}, </span> : null}
                {date}
              </span>
              {action}
            </span>
          </div>
          {subject ? <div className={cn(styles.subject, subjectClassName)}>{subject}</div> : null}
          {preview ? <div className={styles.preview}>{preview}</div> : null}
        </>
      )}
    </div>
  )
})
