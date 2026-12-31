'use client'

import { useEffect, useId, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  emailCorrespondenceLabel,
  emailCorrespondenceScopeLabel,
  emailDomainCorrespondenceLabel,
  type EmailWorkspaceDetail,
  type EmailWorkspaceRow,
} from '@/lib/api/email-gate-emails'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Button,
} from '@/design-system'
import { getCommunicationThreadDetail } from '@/lib/api/communication'
import { EmailIncomingOnly } from './EmailMessageSummary'
import styles from './EmailDetailsPanel.module.css'

const TIME_ZONE = 'Europe/Vienna'

function formatStamp(value: string | null | undefined, locale: string): string | null {
  if (!value) return null
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return null
  return new Intl.DateTimeFormat(locale, {
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: TIME_ZONE,
  }).format(date)
}

// Core scales: lane_a.trust_score is an INTEGER 0..100 (already a percent);
// lane_b.semantic_relevance_score is a DOUBLE 0..1 (a fraction).
function percent(value: number | null | undefined, scale: 'percent' | 'fraction'): string | null {
  return typeof value === 'number' && Number.isFinite(value)
    ? `${Math.round(scale === 'fraction' ? value * 100 : value)} %`
    : null
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2) ?? ''
  } catch {
    return String(value)
  }
}

function Field({ label, value, missing }: { label: string; value: ReactNode | null; missing: string }) {
  return (
    <div className={styles.field}>
      <div className={styles.label}>{label}</div>
      <div className={styles.value}>{value ?? missing}</div>
    </div>
  )
}

/**
 * Collapsible details block under the SARA card. The caller owns the open state (the info button in
 * the reading header toggles it) and mounts this only while open.
 */
export function EmailDetailsPanel({
  row,
  detail,
  id,
  attachmentCount,
  renderCorrection,
}: {
  row: EmailWorkspaceRow
  detail: EmailWorkspaceDetail | null
  id?: string
  /** Attachments of the mail; null while the detail is still loading. */
  attachmentCount?: number | null
  /** Correction form for SARA's rating. Passed only while the SARA card is not shown, so the entry is never lost. */
  renderCorrection?: () => ReactNode
}) {
  const t = useTranslations('email.readingV2.detailsPanel')
  const locale = useLocale()
  const mail = detail || row
  const missing = t('missing')
  const [correctionOpen, setCorrectionOpen] = useState(false)
  const correctionId = useId()
  // Mails in this conversation, read from the thread itself. Null while loading or when Core gives no number.
  const threadId = typeof mail.thread_id === 'string' && mail.thread_id ? mail.thread_id : null
  const [threadCount, setThreadCount] = useState<number | null>(null)
  useEffect(() => {
    setThreadCount(null)
    if (!threadId) return
    let cancelled = false
    void getCommunicationThreadDetail(threadId)
      .then((result) => {
        const count = (result.thread as { message_count?: unknown }).message_count
        if (!cancelled && typeof count === 'number') setThreadCount(count)
      })
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
  }, [threadId])

  return (
    <section id={id} className={styles.root} aria-label={t('title')} data-email-details-panel="">
      <div className={styles.grid}>
        <Field label={t('sent')} value={formatStamp(detail?.sent_at, locale)} missing={missing} />
        <Field label={t('received')} value={formatStamp(detail?.received_at, locale)} missing={missing} />
        <Field label={t('mailbox')} value={row.account_email} missing={missing} />
        {threadCount !== null ? (
          <Field
            label={t('threadMessages')}
            value={t('threadMessageCount', { count: threadCount })}
            missing={missing}
          />
        ) : null}
        {attachmentCount !== null && attachmentCount !== undefined ? (
          <Field
            label={t('attachments')}
            value={attachmentCount === 0 ? t('noAttachments') : t('attachmentCount', { count: attachmentCount })}
            missing={missing}
          />
        ) : null}
        {renderCorrection ? (
          <Field
            label={t('classification')}
            value={
              <Button
                variant="ghost"
                appearance="link"
                flush
                size="xs"
                aria-expanded={correctionOpen}
                aria-controls={correctionId}
                onClick={() => setCorrectionOpen((value) => !value)}
              >
                {t('change')}
              </Button>
            }
            missing={missing}
          />
        ) : null}
      </div>
      {renderCorrection && correctionOpen ? (
        <div id={correctionId} className={styles.correction} data-email-correction="">
          {renderCorrection()}
        </div>
      ) : null}

      <EmailIncomingOnly mail={mail}>
        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>{t('senderStats')}</h3>
          <p className={styles.line}>{emailCorrespondenceLabel(mail)}</p>
          {emailDomainCorrespondenceLabel(mail) ? (
            <p className={styles.line}>{emailDomainCorrespondenceLabel(mail)}</p>
          ) : null}
          <p className={styles.line}>{emailCorrespondenceScopeLabel(mail)}</p>
        </div>

        <div className={styles.section}>
          <h3 className={styles.sectionTitle}>{t('processing')}</h3>
          <div className={styles.grid}>
            <Field label={t('gate')} value={row.lane_a?.gate_decision ?? null} missing={missing} />
            <Field label={t('route')} value={row.lane_b?.route_decision ?? null} missing={missing} />
            <Field label={t('trust')} value={percent(row.lane_a?.trust_score, 'percent')} missing={missing} />
            <Field
              label={t('relevance')}
              value={percent(row.lane_b?.semantic_relevance_score, 'fraction')}
              missing={missing}
            />
            <Field
              label={t('relationship')}
              value={
                typeof row.lane_d?.relationship_score === 'number'
                  ? String(row.lane_d.relationship_score)
                  : null
              }
              missing={missing}
            />
            <Field label={t('takeover')} value={row.lane_d?.takeover_status ?? null} missing={missing} />
          </div>
          {detail ? (
            <Accordion type="single" collapsible variant="plain">
              <AccordionItem value="stored">
                <AccordionTrigger>{t('stored')}</AccordionTrigger>
                <AccordionContent>
                  <pre className={styles.rawPre}>
                    {safeStringify({
                      lane_a: detail.lane_a,
                      lane_b: detail.lane_b,
                      lane_d: detail.lane_d,
                      raw: detail.raw,
                    })}
                  </pre>
                </AccordionContent>
              </AccordionItem>
            </Accordion>
          ) : null}
        </div>
      </EmailIncomingOnly>
    </section>
  )
}
