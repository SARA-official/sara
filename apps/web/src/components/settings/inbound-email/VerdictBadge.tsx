'use client'

import { useTranslations } from 'next-intl'

import { Badge, cn, type IconName } from '@/design-system'
import type { InboundEmailConfidence, InboundEmailVerdict } from '@/lib/api/settings-inbound-email'

import styles from './inbound-email.module.css'
import { SETTINGS_INBOUND_EMAIL_NAMESPACE, type InboundEmailTranslator } from './messages'

/**
 * The verdict, always as a word.
 *
 * Spec §8: "verdicts are never communicated by colour alone". The badge tone is decoration on
 * top of the label, never the carrier — remove every colour from this component and it still says
 * what happened to the message.
 */

const VERDICT_LABEL_KEY: Record<InboundEmailVerdict, string> = {
  accepted: 'verdict.accepted',
  blocked: 'verdict.blocked',
  held_back: 'verdict.heldBack',
  needs_review: 'verdict.needsReview',
  unrated: 'verdict.unrated',
}

const VERDICT_SENTENCE_KEY: Record<InboundEmailVerdict, string> = {
  accepted: 'verdict.sentence.accepted',
  blocked: 'verdict.sentence.blocked',
  held_back: 'verdict.sentence.heldBack',
  needs_review: 'verdict.sentence.needsReview',
  unrated: 'verdict.sentence.unrated',
}

const VERDICT_LOOK: Record<
  InboundEmailVerdict,
  { tone: 'neutral' | 'success' | 'warning' | 'danger'; icon: IconName }
> = {
  accepted: { tone: 'success', icon: 'status.success' },
  blocked: { tone: 'danger', icon: 'status.blocked' },
  held_back: { tone: 'neutral', icon: 'status.paused' },
  needs_review: { tone: 'warning', icon: 'status.warning' },
  unrated: { tone: 'neutral', icon: 'status.notStarted' },
}

const CONFIDENCE_LABEL_KEY: Record<InboundEmailConfidence, string> = {
  high: 'confidence.high',
  normal: 'confidence.normal',
  low: 'confidence.low',
}

/** The single word for a verdict. Exported so lists and sentences cannot drift from the badge. */
export function verdictLabel(verdict: InboundEmailVerdict, t: InboundEmailTranslator): string {
  return t(VERDICT_LABEL_KEY[verdict])
}

/** One sentence saying what happened to the message. */
export function verdictSentence(verdict: InboundEmailVerdict, t: InboundEmailTranslator): string {
  return t(VERDICT_SENTENCE_KEY[verdict])
}

export function confidenceLabel(
  confidence: InboundEmailConfidence,
  t: InboundEmailTranslator
): string {
  return t(CONFIDENCE_LABEL_KEY[confidence])
}

export interface VerdictBadgeProps {
  verdict: InboundEmailVerdict
  /** §3: one verdict, one qualifier. Rendered as text next to the badge, never as a shade. */
  confidence?: InboundEmailConfidence | null
  className?: string
}

export function VerdictBadge({ verdict, confidence = null, className }: VerdictBadgeProps) {
  const t = useTranslations(SETTINGS_INBOUND_EMAIL_NAMESPACE)
  return (
    <span className={cn(styles.row, className)}>
      <Badge size="xs" {...VERDICT_LOOK[verdict]}>
        {verdictLabel(verdict, t)}
      </Badge>
      {confidence ? <span className={styles.meta}>{confidenceLabel(confidence, t)}</span> : null}
    </span>
  )
}
