'use client'

import { Card, StateNotice, type StateNoticeKind } from '@/design-system'
import styles from '../knowledge.module.css'

/**
 * The named states an inspection panel is allowed to be in.
 *
 * There is no unnamed state and no `null` render: if a section shows nothing, it says which of
 * these it is. `empty` ("I looked, there is nothing yet") and `not_wired` ("this is not switched on
 * here") are different answers, and a reader who cannot tell them apart has been told nothing.
 */
export type PanelStateKind =
  | 'loading'
  | 'empty'
  | 'blocked'
  | 'failed'
  | 'stale'
  | 'not_wired'
  | 'partial'

export interface PanelStateProps {
  kind: PanelStateKind
  /** One sentence, in SARA's voice: what she can or cannot see, and why. */
  message: string
  /** The machine code, shown so a report can quote it. Never the only thing on screen. */
  code?: string | null
  onRetry?: () => void
  retryLabel?: string
  testId?: string
}

/** The role follows the kind: only `failed` interrupts. */
const NOTICE_BY_KIND: Record<PanelStateKind, StateNoticeKind> = {
  loading: 'loading',
  empty: 'empty',
  blocked: 'forbidden',
  failed: 'error',
  stale: 'partial',
  not_wired: 'empty',
  partial: 'partial',
}

export function PanelState({
  kind,
  message,
  code,
  onRetry,
  retryLabel = 'Try again',
  testId = 'knowledge-panel-state',
}: PanelStateProps) {
  return (
    <Card data-testid={testId} data-state={kind}>
      <StateNotice
        kind={NOTICE_BY_KIND[kind]}
        message={message}
        action={
          // A forbidden state must never offer the action it forbids.
          onRetry && kind !== 'blocked' ? { label: retryLabel, onAction: onRetry } : null
        }
      />
      {code ? <p className={`${styles.mono} text-sara-color-text-muted`}>{code}</p> : null}
    </Card>
  )
}
