'use client'

/**
 * Every non-content state renders through this one component, so no view-local variant can drift.
 * Moved from features/tasks (TasksStateNotice) without a visual or behavioural change.
 *
 * - `loading` names what loads: a loader circle at 900ms beside a sentence. No skeleton here, the
 *   panes own those where there is a shape to stand in for.
 * - `empty` is one factual line. No illustration, no apology.
 * - `filteredEmpty` is not `empty`: a filter that matches nothing can be reset, no data cannot.
 * - `partial` reports a result the backend itself called incomplete.
 * - `error` carries exactly one action; the trace id lives in a collapsed support detail.
 * - `forbidden` is not `empty`: a denial is stated, and never offers the denied action.
 * - `stopped` and `failed` are a run that ended, as history in a transcript (decided 2027-01-01): one quiet or red
 *   line without a box, its glyph in the avatar column, what the system knows about it under the text. No live
 *   region: old entries are not announced again. `onSelect` makes the line open what belongs to it.
 *
 * Distinctness is structural: kind drives role, glyph, class and `data-state-kind`. The sentence is
 * the state's text (the owner rule against inline status applies to ad hoc "Loading..." strings;
 * this component is the one canonical one-line state surface and carries a real sentence).
 * Text arrives already translated.
 */

import * as React from 'react'

import { SaraIcon } from '../../icons'
import type { IconName } from '../../icons'
import { Button } from '../../primitives/Button'
import { cn } from '../../utilities/cn'
import styles from './StateNotice.module.css'

export type StateNoticeKind =
  | 'loading'
  | 'empty'
  | 'filteredEmpty'
  | 'partial'
  | 'error'
  | 'forbidden'
  | 'stopped'
  | 'failed'

export const STATE_NOTICE_KINDS: readonly StateNoticeKind[] = [
  'loading',
  'empty',
  'filteredEmpty',
  'partial',
  'error',
  'forbidden',
  'stopped',
  'failed',
]

export interface StateNoticeAction {
  label: string
  onAction: () => void
}

export interface StateNoticeProps
  extends Omit<React.HTMLAttributes<HTMLDivElement>, 'children' | 'className' | 'role'> {
  kind: StateNoticeKind
  /** The single, already translated line. */
  message: string
  /** At most one. Dropped (and warned about in development) for kinds that never offer one. */
  action?: StateNoticeAction | null
  /** Support detail for a failure. Shown only on `error`. */
  traceId?: string | null
  /** Summary of the collapsed support detail. Required to show a trace id. */
  supportLabel?: string
  /** `stopped` and `failed` only: lists, links and further sentences under the line, in the text column. */
  details?: React.ReactNode
  /** `stopped` and `failed` only: the line becomes a button. */
  onSelect?: () => void
  /** With `onSelect`: whether what the line opens is open. */
  expanded?: boolean
  /** Dev warning prefix, for example the feature name. */
  warnPrefix?: string
  className?: string
}

const STATE_GLYPH: Record<StateNoticeKind, IconName | null> = {
  loading: 'status.running',
  empty: null,
  filteredEmpty: 'action.search',
  partial: 'status.warning',
  error: 'status.failed',
  forbidden: 'status.blocked',
  stopped: 'action.stop',
  failed: 'status.warning',
}

const STATE_OFFERS_ACTION: Record<StateNoticeKind, boolean> = {
  loading: false,
  empty: true,
  filteredEmpty: true,
  partial: true,
  error: true,
  forbidden: false,
  stopped: false,
  failed: false,
}

/** Only an error interrupts. Everything else is announced politely when the reader gets there. */
function liveRegionProps(kind: StateNoticeKind) {
  if (kind === 'error') return { role: 'alert', 'aria-live': 'assertive' } as const
  if (kind === 'loading') {
    return { role: 'status', 'aria-live': 'polite', 'aria-busy': true } as const
  }
  return { role: 'status', 'aria-live': 'polite' } as const
}

export function StateNotice({
  action = null,
  className,
  details = null,
  expanded,
  onSelect,
  kind,
  message,
  supportLabel,
  traceId = null,
  warnPrefix = 'design-system',
  ...rest
}: StateNoticeProps) {
  const offersAction = STATE_OFFERS_ACTION[kind]
  const visibleAction = offersAction ? action : null
  const supportTraceId = kind === 'error' && supportLabel ? traceId : null
  const glyph = STATE_GLYPH[kind]

  React.useEffect(() => {
    if (process.env.NODE_ENV === 'production') return
    if (action && !offersAction) {
      console.warn(
        `[${warnPrefix}] StateNotice dropped the "${action.label}" action: the "${kind}" state never offers one.`
      )
    }
  }, [action, kind, offersAction, warnPrefix])

  if (kind === 'stopped' || kind === 'failed') {
    const line = (
      <>
        <span className={styles.glyphColumn}>
          <SaraIcon className={styles.glyph} decorative name={STATE_GLYPH[kind]!} size="xs" />
        </span>
        <span className={styles.sentence}>{message}</span>
      </>
    )
    return (
      <div {...rest} role="note" className={cn(styles.notice, styles.ended, styles[kind], className)} data-state-kind={kind}>
        {onSelect ? (
          <button type="button" aria-expanded={expanded} className={styles.line} onClick={onSelect}>{line}</button>
        ) : (
          <p className={styles.line}>{line}</p>
        )}
        {details ? <div className={styles.details}>{details}</div> : null}
      </div>
    )
  }

  return (
    <div
      {...rest}
      {...liveRegionProps(kind)}
      className={cn(styles.notice, styles[kind], className)}
      data-has-action={Boolean(visibleAction)}
      data-state-kind={kind}
    >
      <p className={styles.line}>
        {glyph ? (
          <SaraIcon
            className={kind === 'loading' ? styles.loader : styles.glyph}
            decorative
            name={glyph}
            size="xs"
          />
        ) : null}
        <span className={styles.sentence}>{message}</span>
      </p>

      {visibleAction ? (
        <div className={styles.action}>
          <Button onClick={visibleAction.onAction} size="md" variant="secondary">
            {visibleAction.label}
          </Button>
        </div>
      ) : null}

      {supportTraceId ? (
        <details className={styles.support}>
          <summary className={styles.supportSummary}>{supportLabel}</summary>
          <code className={styles.traceId}>{supportTraceId}</code>
        </details>
      ) : null}
    </div>
  )
}
