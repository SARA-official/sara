'use client'

import { useTranslations } from 'next-intl'

import { Badge, cn } from '@/design-system'
import type {
  SemanticSourceControlState,
  SemanticSourceCoverageState,
} from '@/lib/api/settings-semantic-memory'

import styles from '../AiSettings.module.css'
import {
  labelOrRawCode,
  SETTINGS_SEMANTIC_MEMORY_NAMESPACE,
  type SemanticMemoryTranslator,
} from './messages'

/**
 * The coverage state, always as a word.
 *
 * Follows the inbound-email VerdictBadge rule: the badge tone is decoration on top of the
 * label, never the carrier — remove every colour and it still says what the source's coverage
 * is. A state this build does not know renders as its raw code rather than being hidden.
 */

type BadgeTone = 'success' | 'info' | 'neutral' | 'warning' | 'danger'

const COVERAGE_TONE: Record<SemanticSourceCoverageState, BadgeTone> = {
  current: 'success',
  scanning: 'info',
  coverage_expanding: 'info',
  idle: 'neutral',
  invalidating: 'info',
  partial: 'warning',
  paused: 'warning',
  cancelled: 'neutral',
  stale_reprocess_required: 'warning',
  blocked: 'danger',
  failed: 'danger',
}

/** The single word for a coverage state. Exported so lists and prose cannot drift. */
export function coverageStateLabel(
  state: SemanticSourceCoverageState,
  t: SemanticMemoryTranslator
): string {
  return labelOrRawCode(t, `coverage.state.${state}`, state)
}

/** The label for a control state, raw for one this build predates. */
export function controlStateLabel(
  state: SemanticSourceControlState,
  t: SemanticMemoryTranslator
): string {
  return labelOrRawCode(t, `control.state.${state}`, state)
}

export interface SourceStatusBadgeProps {
  coverageState: SemanticSourceCoverageState
  /**
   * Rendered as its own text qualifier next to the badge whenever the workload is not simply
   * active — a paused or cancelling source must say so, never look active (C6-4).
   */
  controlState?: SemanticSourceControlState | null
  className?: string
}

export function SourceStatusBadge({
  coverageState,
  controlState = null,
  className,
}: SourceStatusBadgeProps) {
  const t = useTranslations(SETTINGS_SEMANTIC_MEMORY_NAMESPACE)
  return (
    <span className={cn(styles.inline, className)}>
      <Badge size="xs" tone={COVERAGE_TONE[coverageState] ?? 'neutral'}>
        {coverageStateLabel(coverageState, t)}
      </Badge>
      {controlState && controlState !== 'active' ? (
        <span className={styles.help}>{controlStateLabel(controlState, t)}</span>
      ) : null}
    </span>
  )
}
