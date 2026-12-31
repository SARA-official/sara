'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button, StateNotice } from '@/design-system'
import type {
  ContactsV2BulkJob,
  ContactsV2BulkOutcomeKind,
  ContactsV2BulkOutcomePage,
} from '@/lib/api/contacts'
import styles from './contacts-index.module.css'

export type BulkOperationKind = ContactsV2BulkJob['operation']

export const BULK_OUTCOME_KINDS: readonly ContactsV2BulkOutcomeKind[] = [
  'applied',
  'unchanged',
  'forbidden',
  'missing',
  'failed',
]
/** Outcomes that left a contact as it was for a reason the user should see. */
export const BULK_PROBLEM_KINDS: readonly ContactsV2BulkOutcomeKind[] = [
  'forbidden',
  'missing',
  'failed',
]

/** What Core recorded for a job: exact per-kind totals, never a tally of one returned page. */
export interface BulkJobView {
  jobId: string
  operation: BulkOperationKind
  complete: boolean
  target: number
  completed: number
  /** Null only when Core did not report totals and the first page is not every outcome. */
  counts: Record<ContactsV2BulkOutcomeKind, number> | null
}

export function bulkJobView(job: ContactsV2BulkJob): BulkJobView {
  const counts =
    job.outcome_counts ??
    (job.outcomes_has_more
      ? null
      : (Object.fromEntries(
          BULK_OUTCOME_KINDS.map((kind) => [
            kind,
            job.outcomes.filter((outcome) => outcome.outcome === kind).length,
          ])
        ) as Record<ContactsV2BulkOutcomeKind, number>))
  return {
    jobId: job.id,
    operation: job.operation,
    complete: job.status === 'complete',
    target: job.target_count,
    completed: job.completed_count,
    counts,
  }
}

interface ActionProps {
  selectedCount: number
  actionLabel: string
  /** A destructive operation asks once, naming how many contacts it moves. */
  destructive?: boolean
  disabled?: boolean
  onApply: () => Promise<void>
}

/** The apply button of the selection bar; a trash operation is confirmed first. */
export function ContactsBulkActions({
  selectedCount,
  actionLabel,
  destructive = false,
  disabled = false,
  onApply,
}: ActionProps) {
  const t = useTranslations('crm.contactsV2.bulk')
  const [pending, setPending] = useState(false)
  const [confirming, setConfirming] = useState(false)

  async function apply() {
    setPending(true)
    try {
      await onApply()
    } finally {
      setPending(false)
      setConfirming(false)
    }
  }

  if (confirming)
    return (
      <span className={styles.bulkConfirm} role="group" aria-label={t('confirmTrashLabel')}>
        <span>{t('confirmTrash', { count: selectedCount })}</span>
        <Button
          type="button"
          variant="danger"
          size="sm"
          besideField
          disabled={pending}
          onClick={() => void apply()}
        >
          {pending ? t('running') : t('confirmTrashAction')}
        </Button>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          besideField
          disabled={pending}
          onClick={() => setConfirming(false)}
        >
          {t('cancel')}
        </Button>
      </span>
    )
  return (
    <Button
      type="button"
      size="sm"
      besideField
      aria-busy={pending}
      disabled={disabled || pending || selectedCount === 0}
      onClick={() => (destructive ? setConfirming(true) : void apply())}
    >
      {pending ? t('running') : actionLabel}
    </Button>
  )
}

interface ReportProps {
  report: BulkJobView
  pending?: boolean
  /** A precise sentence when continuing or reading the job failed. */
  error?: string | null
  loadProblems: (after: string | null) => Promise<ContactsV2BulkOutcomePage>
  onResume?: () => void
  onRetry?: () => void
  onDismiss: () => void
}

/**
 * What a bulk job did, from Core's exact totals, and — on request, page by page with the exact
 * number — every contact it did not change and why.
 */
export function ContactsBulkReport({
  report,
  pending = false,
  error,
  loadProblems,
  onResume,
  onRetry,
  onDismiss,
}: ReportProps) {
  const t = useTranslations('crm.contactsV2.bulk.report')
  const tr = useTranslations('crm.contactsV2.bulk.reason')
  const [open, setOpen] = useState(false)
  const [items, setItems] = useState<ContactsV2BulkOutcomePage['items']>([])
  const [total, setTotal] = useState<number | null>(null)
  const [cursor, setCursor] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const counts = report.counts
  const problems = counts ? counts.forbidden + counts.missing + counts.failed : null

  async function load(after: string | null) {
    setLoading(true)
    setLoadError(false)
    try {
      const page = await loadProblems(after)
      setItems((current) => (after ? [...current, ...page.items] : page.items))
      setTotal(page.total)
      setCursor(page.has_more ? page.next_cursor : null)
    } catch {
      setLoadError(true)
    } finally {
      setLoading(false)
    }
  }

  const parts = counts
    ? BULK_OUTCOME_KINDS.filter((kind) => counts[kind] > 0).map((kind) =>
        kind === 'applied' || kind === 'unchanged'
          ? t(`${kind}.${report.operation}`, { count: counts[kind] })
          : t(kind, { count: counts[kind] })
      )
    : []

  return (
    <section className={styles.bulkReport} aria-label={t('title')} aria-busy={pending}>
      <p role="status">
        {report.complete
          ? counts
            ? parts.length
              ? parts.join(' · ')
              : t('nothing')
            : t('progress', { completed: report.completed, target: report.target })
          : t('incomplete', { completed: report.completed, target: report.target })}
      </p>
      {error ? <StateNotice kind="error" message={error} /> : null}
      <div className={styles.bulkReportActions}>
        {!report.complete && onResume ? (
          <Button type="button" variant="neutral" size="sm" disabled={pending} onClick={onResume}>
            {t('resume')}
          </Button>
        ) : null}
        {report.complete && counts && counts.failed > 0 && onRetry ? (
          <Button type="button" variant="neutral" size="sm" disabled={pending} onClick={onRetry}>
            {t('retry')}
          </Button>
        ) : null}
        {problems ? (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-expanded={open}
            onClick={() => {
              const next = !open
              setOpen(next)
              if (next && total === null) void load(null)
            }}
          >
            {open ? t('hideProblems') : t('showProblems', { count: problems })}
          </Button>
        ) : null}
        <Button type="button" variant="ghost" size="sm" onClick={onDismiss}>
          {t('dismiss')}
        </Button>
      </div>
      {open ? (
        <div className={styles.bulkProblems}>
          {items.length ? (
            <ul>
              {items.map((item) => (
                <li key={item.contact_id}>
                  <span className={styles.bulkProblemName}>
                    {item.display_name ?? t('unnamed')}
                  </span>{' '}
                  <span className={styles.bulkProblemReason}>
                    {item.reason_code && tr.has(item.reason_code)
                      ? tr(item.reason_code)
                      : tr('unknown', { outcome: t(`kind.${item.outcome}`) })}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          {loading ? <StateNotice kind="loading" message={t('loading')} /> : null}
          {loadError ? (
            <StateNotice
              kind="error"
              message={t('loadError')}
              action={{ label: t('reload'), onAction: () => void load(cursor) }}
            />
          ) : null}
          {cursor && !loading ? (
            <Button type="button" variant="ghost" size="sm" onClick={() => void load(cursor)}>
              {t('more', { shown: items.length, total: total ?? items.length })}
            </Button>
          ) : total !== null && !loading ? (
            <p className={styles.bulkProblemReason}>{t('allShown', { total })}</p>
          ) : null}
        </div>
      ) : null}
    </section>
  )
}

export function setFavouriteIntent(contactId: string, favourite: boolean) {
  return { contactId, favourite }
}
