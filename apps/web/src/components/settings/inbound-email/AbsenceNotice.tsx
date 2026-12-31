'use client'

import { useTranslations } from 'next-intl'

import { Alert, AlertDescription, AlertTitle } from '@/design-system'
import type { InboundEmailAbsence } from '@/lib/api/settings-inbound-email'

import { SETTINGS_INBOUND_EMAIL_NAMESPACE, type InboundEmailTranslator } from './messages'

/**
 * Absence is displayed, never filled in (spec §5, D4 invariant 2).
 *
 * This component is the only thing that may stand where a stage's result would have been. It
 * states that nothing was produced, why, and that nothing was substituted. It deliberately takes
 * no values from a neighbouring stage and computes nothing.
 */

export type InboundEmailAbsenceBlock = 'intake' | 'topic' | 'rating'

export interface AbsenceNoticeProps {
  block: InboundEmailAbsenceBlock
  /** Null is itself a case: the block is gone and the API named no reason. Say that too. */
  absence: InboundEmailAbsence | null
  className?: string
}

/** The sentence for one absent block. Exported so tests and callers share one source. */
export function absenceSentence(
  block: InboundEmailAbsenceBlock,
  absence: InboundEmailAbsence | null,
  t: InboundEmailTranslator
): string {
  if (!absence) return t('absence.unknownReason')
  const key = `absence.${block}.${absence.reason}`
  return t.has(key) ? t(key) : t('absence.unknownReason')
}

export function AbsenceNotice({ block, absence, className }: AbsenceNoticeProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  return (
    <Alert
      className={className}
      data-testid={`inbound-email-absence-${block}`}
      icon="status.info"
      role="note"
    >
      <AlertTitle>{t('absence.heading')}</AlertTitle>
      <AlertDescription>
        <p>{absenceSentence(block, absence, t)}</p>
        <p>{t('absence.noSubstitute')}</p>
      </AlertDescription>
    </Alert>
  )
}
