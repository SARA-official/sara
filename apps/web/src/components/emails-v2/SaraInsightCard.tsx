'use client'

import { useId, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Avatar, Badge, Button } from '@/design-system'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import type { EmailWorkspaceDetail, EmailWorkspaceRow } from '@/lib/api/email-gate-emails'
import { emailEffectiveImportanceBand } from '@/lib/api/email-gate-emails'
import styles from './SaraInsightCard.module.css'

function urgencyBand(mail: EmailWorkspaceRow | EmailWorkspaceDetail): string | null {
  return mail.effective_urgency?.band ?? mail.lane_d?.urgency_band ?? null
}

/** `ai_action_items` is `string[]` in Core (emailEnrichExecutor); anything else yields no item. */
export function firstRealActionItem(value: unknown): string | null {
  if (!Array.isArray(value)) return null
  for (const item of value) {
    if (typeof item === 'string' && item.trim()) return item.trim()
  }
  return null
}

/**
 * True when SARA has something to say about the mail: an assessment chip (important or urgent), a
 * summary, or a suggestion. This is the single condition for showing the card at all.
 */
export function hasSaraCardContent(row: EmailWorkspaceRow, detail: EmailWorkspaceDetail | null): boolean {
  const mail = detail || row
  return (
    emailEffectiveImportanceBand(mail) === 'high' ||
    urgencyBand(mail) === 'high' ||
    Boolean(detail?.ai_summary?.trim()) ||
    firstRealActionItem(detail?.ai_action_items) !== null
  )
}

export interface SaraInsightCardProps {
  row: EmailWorkspaceRow
  detail: EmailWorkspaceDetail | null
  /** Opens the reply composer; when absent the suggestion zone shows its sentence without a button. */
  onReply?: () => void
  /**
   * Renders the existing EmailClassificationFeedback (the caller mounts it with its own props).
   * When omitted, "Einstufung ändern" is not shown.
   */
  renderFeedback?: () => ReactNode
}

/**
 * The three-zone SARA card. Zone 1 quiet line (mark, amber chips, change link), zone 2 summary,
 * zone 3 suggestion. Each zone renders only with real data. With no assessment, no summary and no
 * suggestion the card renders nothing (the correction entry then lives in the mail's details panel);
 * it stays on screen while its correction form is open, so a correction made here is never hidden by its own result.
 */
export function SaraInsightCard({ row, detail, onReply, renderFeedback }: SaraInsightCardProps) {
  const t = useTranslations('email.readingV2.card')
  const [feedbackOpen, setFeedbackOpen] = useState(false)
  const feedbackId = useId()
  const mail = detail || row
  const important = emailEffectiveImportanceBand(mail) === 'high'
  const urgent = urgencyBand(mail) === 'high'
  const summary = detail?.ai_summary?.trim() || null
  const suggestion = firstRealActionItem(detail?.ai_action_items)

  if (!hasSaraCardContent(row, detail) && !(renderFeedback && feedbackOpen)) return null

  return (
    <section className={styles.root} aria-label={t('title')} data-sara-insight-card="">
      <div className={styles.zone}>
        <div className={styles.head}>
          <span className={styles.mark}>
            <Avatar size="xs" variant="primary" decorative src={SARA_PORTRAIT_SRC ?? undefined} />
            {t('mark')}
          </span>
          <span className={styles.chips}>
            {important ? (
              <Badge tone="warning" icon="status.importance">
                {t('important')}
              </Badge>
            ) : null}
            {urgent ? (
              <Badge tone="warning" icon="status.urgency">
                {t('urgent')}
              </Badge>
            ) : null}
          </span>
          {renderFeedback ? (
            <span className={styles.change}>
            <Button
              variant="ghost"
              appearance="quiet"
              aria-expanded={feedbackOpen}
              aria-controls={feedbackId}
              onClick={() => setFeedbackOpen((value) => !value)}
            >
              {t('change')}
            </Button>
            </span>
          ) : null}
        </div>
      </div>

      {renderFeedback && feedbackOpen ? (
        <div id={feedbackId} className={styles.zone} data-sara-feedback="">
          {renderFeedback()}
        </div>
      ) : null}

      {summary ? (
        <div className={styles.zone}>
          <p className={styles.summary} data-sara-summary="">
            {summary}
          </p>
        </div>
      ) : null}

      {suggestion ? (
        <div className={styles.zone}>
          <div className={styles.suggestion} data-sara-suggestion="">
            <p className={styles.suggestionText}>{suggestion}</p>
            {onReply ? (
              <Button variant="primary" onClick={onReply}>
                {t('reply')}
              </Button>
            ) : null}
          </div>
        </div>
      ) : null}
    </section>
  )
}
