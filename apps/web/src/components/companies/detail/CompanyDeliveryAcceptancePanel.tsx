'use client'

import { useEffect, useMemo, useState } from 'react'
import Link from 'next/link'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useLocale, useTranslations } from 'next-intl'
import {
  addAcceptanceEvidence,
  createAcceptanceDecision,
  getCompanyAcceptanceEvidenceCandidates,
  revokeAcceptanceDecision,
  revokeAcceptanceEvidence,
  type AcceptanceEvidenceType,
  type AcceptanceEvidenceCandidates,
  type AcceptanceSubject,
} from '@/lib/api/company-acceptance'
import {
  Alert,
  Badge,
  Button,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  StateNotice,
  Textarea,
} from '@/design-system'
import { PanelLoading } from './PanelParts'
import styles from './delivery-acceptance.module.css'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate } from '@/i18n/formats'
import {
  companyAcceptanceKey,
  companyAcceptanceOptions,
  useCompaniesListIdentity,
} from '@/lib/queries/companies'

interface CompanyDeliveryAcceptancePanelProps {
  companyId: string
  contacts: Array<{ id: string; first_name: string; last_name: string }>
}

type Draft = {
  subjectId: string
  kind: 'decision' | 'evidence'
  decision?: 'accepted' | 'rejected'
}

const evidenceHref = (type: AcceptanceEvidenceType, id: string): string | null => {
  if (type === 'email') return `/emails?message=${encodeURIComponent(id)}&timeframe=all`
  if (type === 'asset') return `/dam?asset=${encodeURIComponent(id)}`
  if (type === 'note') return `/notes?note=${encodeURIComponent(id)}`
  return null
}

export function CompanyDeliveryAcceptancePanel({
  companyId,
  contacts,
}: CompanyDeliveryAcceptancePanelProps) {
  const t = useTranslations('crm.companiesWorkspace.acceptance')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const contactIds = useMemo(() => contacts.map((contact) => contact.id), [contacts])
  const [page, setPage] = useState(1)
  const identity = useCompaniesListIdentity()
  const queryClient = useQueryClient()
  const options = companyAcceptanceOptions(identity, companyId, page)
  const { data: result, isError: error, isFetching } = useQuery(options)
  const [draft, setDraft] = useState<Draft | null>(null)
  const [reason, setReason] = useState('')
  const [contactId, setContactId] = useState('none')
  const [evidenceType, setEvidenceType] = useState<AcceptanceEvidenceType>('text')
  const [evidenceValue, setEvidenceValue] = useState('')
  const [evidenceCandidates, setEvidenceCandidates] = useState<AcceptanceEvidenceCandidates | null>(
    null
  )
  const [evidenceCandidatesError, setEvidenceCandidatesError] = useState(false)
  const [pending, setPending] = useState(false)
  const [actionError, setActionError] = useState(false)
  const [rowActionError, setRowActionError] = useState<string | null>(null)

  // A decision also changes the delivery summary on the other cached pages.
  const reload = () =>
    queryClient.invalidateQueries({ queryKey: companyAcceptanceKey(identity, companyId) })

  useEffect(() => {
    if (draft?.kind !== 'evidence' || evidenceType === 'text') return
    let active = true
    setEvidenceCandidates(null)
    setEvidenceCandidatesError(false)
    void getCompanyAcceptanceEvidenceCandidates(companyId, contactIds)
      .then((value) => {
        if (active) setEvidenceCandidates(value)
      })
      .catch(() => {
        if (active) setEvidenceCandidatesError(true)
      })
    return () => {
      active = false
    }
  }, [companyId, contactIds, draft?.kind, evidenceType])

  const closeDraft = () => {
    setDraft(null)
    setReason('')
    setContactId('none')
    setEvidenceValue('')
    setEvidenceCandidates(null)
    setEvidenceCandidatesError(false)
    setActionError(false)
  }

  const decide = async (subject: AcceptanceSubject) => {
    if (!draft?.decision) return
    setPending(true)
    setActionError(false)
    try {
      await createAcceptanceDecision(companyId, {
        subject_type: subject.subject_type,
        subject_id: subject.subject_id,
        decision: draft.decision,
        reason,
        accepted_contact_id:
          draft.decision === 'accepted' && contactId !== 'none' ? contactId : null,
      })
      closeDraft()
      void reload()
    } catch {
      setActionError(true)
    } finally {
      setPending(false)
    }
  }

  const addEvidence = async (subject: AcceptanceSubject) => {
    if (!subject.latest_decision) return
    setPending(true)
    setActionError(false)
    try {
      await addAcceptanceEvidence(companyId, subject.latest_decision.id, {
        evidence_type: evidenceType,
        text_value: evidenceType === 'text' ? evidenceValue : null,
        source_id: evidenceType === 'text' ? null : evidenceValue,
      })
      closeDraft()
      void reload()
    } catch {
      setActionError(true)
    } finally {
      setPending(false)
    }
  }

  const reloading = isFetching && queryClient.getQueryState(options.queryKey)?.isInvalidated
  if (reloading || (!result && !error)) {
    return <PanelLoading label={t('loading')} rows={2} />
  }
  if (error) {
    return (
      <StateNotice
        kind="error"
        message={t('loadFailed')}
        action={{ label: t('retry'), onAction: () => void reload() }}
      />
    )
  }
  if (!result) return null

  return (
    <section className={styles.panel}>
      <header className={styles.header}>
        <div>
          <h3>{t('heading')}</h3>
          <p>{t('description')}</p>
        </div>
        <span>{t('total', { count: result.page_info.total })}</span>
      </header>
      <p className={styles.summary}>
        {t('deliverableSummary', {
          accepted: result.summary.deliverables_accepted,
          total: result.summary.deliverables_total,
        })}
      </p>

      {result.items.length === 0 ? <StateNotice kind="empty" message={t('empty')} /> : null}
      <div className={styles.rows}>
        {result.items.map((subject) => (
          <article className={styles.row} key={`${subject.subject_type}:${subject.subject_id}`}>
            <div className={styles.rowHeader}>
              <div>
                <strong title={subject.title}>{subject.title}</strong>
                <span>{t(`subject.${subject.subject_type}`)}</span>
              </div>
              <Badge
                size="xs"
                tone={
                  subject.latest_decision?.decision === 'accepted'
                    ? 'success'
                    : subject.latest_decision?.decision === 'rejected'
                      ? 'danger'
                      : 'neutral'
                }
              >
                {subject.latest_decision
                  ? t(`decision.${subject.latest_decision.decision}`)
                  : t('decision.pending')}
              </Badge>
            </div>

            {subject.latest_decision?.reason ? <p>{subject.latest_decision.reason}</p> : null}
            {subject.decision_history.length > 0 ? (
              <div className={styles.history}>
                <strong>{t('history')}</strong>
                {subject.decision_history.map((decision) => (
                  <span key={decision.id}>
                    {t(`decision.${decision.decision}`)} ·{' '}
                    {decision.actor.name ?? t('actorUnknown')} ·{' '}
                    {formatDisplayDate(locale, decision.decided_at)}
                  </span>
                ))}
              </div>
            ) : null}
            {subject.latest_decision?.evidence.map((evidence) => (
              <div className={styles.evidence} key={evidence.id}>
                <span>
                  {evidence.revoked_at
                    ? t('evidence.revoked')
                    : evidence.source_available
                      ? t(`evidence.${evidence.evidence_type}`)
                      : t('evidence.unavailable')}
                </span>
                {evidence.text_value ? <p>{evidence.text_value}</p> : null}
                {evidence.source_id && evidence.source_available ? (
                  <Link href={evidenceHref(evidence.evidence_type, evidence.source_id)!}>
                    {t('evidence.openSource')}
                  </Link>
                ) : null}
                <small>
                  {t('evidence.createdBy', {
                    actor: evidence.created_by.name ?? t('actorUnknown'),
                    date: formatDisplayDate(locale, evidence.created_at),
                  })}
                </small>
                {!evidence.revoked_at ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={pending}
                    onClick={() => {
                      setPending(true)
                      setRowActionError(null)
                      void revokeAcceptanceEvidence(companyId, evidence.id)
                        .then(reload)
                        .catch(() =>
                          setRowActionError(`${subject.subject_type}:${subject.subject_id}`)
                        )
                        .finally(() => setPending(false))
                    }}
                  >
                    {t('revokeEvidence')}
                  </Button>
                ) : null}
              </div>
            ))}

            <div className={styles.actions}>
              {subject.acceptance_eligible ? (
                <>
                  <Button
                    size="sm"
                    onClick={() =>
                      setDraft({
                        subjectId: subject.subject_id,
                        kind: 'decision',
                        decision: 'accepted',
                      })
                    }
                  >
                    {t('accept')}
                  </Button>
                  <Button
                    size="sm"
                    variant="secondary"
                    onClick={() =>
                      setDraft({
                        subjectId: subject.subject_id,
                        kind: 'decision',
                        decision: 'rejected',
                      })
                    }
                  >
                    {t('reject')}
                  </Button>
                </>
              ) : null}
              {subject.latest_decision && subject.latest_decision.decision !== 'revoked' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={pending}
                  onClick={() => {
                    setPending(true)
                    setRowActionError(null)
                    void revokeAcceptanceDecision(companyId, subject.latest_decision!.id)
                      .then(reload)
                      .catch(() =>
                        setRowActionError(`${subject.subject_type}:${subject.subject_id}`)
                      )
                      .finally(() => setPending(false))
                  }}
                >
                  {t('revokeDecision')}
                </Button>
              ) : null}
              {subject.latest_decision && subject.latest_decision.decision !== 'revoked' ? (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setDraft({ subjectId: subject.subject_id, kind: 'evidence' })}
                >
                  {t('addEvidence')}
                </Button>
              ) : null}
            </div>

            {rowActionError === `${subject.subject_type}:${subject.subject_id}` ? (
              <Alert tone="danger" density="compact" description={t('actionFailed')} />
            ) : null}

            {draft?.subjectId === subject.subject_id ? (
              <div className={styles.editor}>
                {draft.kind === 'decision' ? (
                  <>
                    <Textarea
                      value={reason}
                      onChange={(event) => setReason(event.target.value)}
                      aria-label={t('reason')}
                      placeholder={t('reason')}
                    />
                    {draft.decision === 'accepted' && contacts.length > 0 ? (
                      <Select value={contactId} onValueChange={setContactId}>
                        <SelectTrigger size="sm" fill aria-label={t('clientContact')}>
                          <SelectValue placeholder={t('clientContact')} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="none">{t('noClientContact')}</SelectItem>
                          {contacts.map((contact) => (
                            <SelectItem value={contact.id} key={contact.id}>
                              {contact.first_name} {contact.last_name}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                    ) : null}
                  </>
                ) : (
                  <>
                    <Select
                      value={evidenceType}
                      onValueChange={(value) => {
                        setEvidenceType(value as AcceptanceEvidenceType)
                        setEvidenceValue('')
                      }}
                    >
                      <SelectTrigger size="sm" fill aria-label={t('evidence.type')}>
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {(['text', 'email', 'asset', 'note'] as const).map((type) => (
                          <SelectItem value={type} key={type}>
                            {t(`evidence.${type}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                    {evidenceType === 'text' ? (
                      <Textarea
                        value={evidenceValue}
                        onChange={(event) => setEvidenceValue(event.target.value)}
                        aria-label={t('evidence.textPlaceholder')}
                        placeholder={t('evidence.textPlaceholder')}
                      />
                    ) : evidenceCandidatesError ? (
                      <StateNotice kind="error" message={t('evidence.candidatesFailed')} />
                    ) : !evidenceCandidates ? (
                      <span role="status" aria-busy="true">
                        <span className="sr-only">{t('evidence.candidatesLoading')}</span>
                        <Skeleton />
                      </span>
                    ) : (
                      <>
                        <Select value={evidenceValue} onValueChange={setEvidenceValue}>
                          <SelectTrigger size="sm" fill aria-label={t('evidence.source')}>
                            <SelectValue placeholder={t('evidence.source')} />
                          </SelectTrigger>
                          <SelectContent>
                            {evidenceCandidates.items
                              .filter((item) => item.evidence_type === evidenceType)
                              .map((item) => (
                                <SelectItem
                                  value={item.id}
                                  key={`${item.evidence_type}:${item.id}`}
                                >
                                  {item.label ?? t('evidence.noSubject')}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                        {evidenceCandidates.items.every(
                          (item) => item.evidence_type !== evidenceType
                        ) ? (
                          <StateNotice kind="empty" message={t('evidence.noCandidates')} />
                        ) : null}
                        {evidenceType === 'email' &&
                        evidenceCandidates.email_coverage !== 'complete' ? (
                          <StateNotice
                            kind="partial"
                            message={t(
                              `evidence.emailCoverage.${evidenceCandidates.email_coverage}`
                            )}
                          />
                        ) : null}
                      </>
                    )}
                  </>
                )}
                {actionError ? (
                  <Alert tone="danger" density="compact" description={t('actionFailed')} />
                ) : null}
                <div className={styles.actions}>
                  <Button size="sm" variant="ghost" onClick={closeDraft} disabled={pending}>
                    {t('cancel')}
                  </Button>
                  <Button
                    size="sm"
                    loading={pending}
                    onClick={() =>
                      draft.kind === 'decision' ? void decide(subject) : void addEvidence(subject)
                    }
                    disabled={draft.kind === 'evidence' && !evidenceValue.trim()}
                  >
                    {t('save')}
                  </Button>
                </div>
              </div>
            ) : null}
          </article>
        ))}
      </div>

      {result.page_info.total_pages > 1 ? (
        <footer className={styles.pagination}>
          <Button
            size="sm"
            variant="neutral"
            disabled={!result.page_info.has_previous_page}
            onClick={() => setPage((value) => value - 1)}
          >
            {t('previous')}
          </Button>
          <span>
            {t('page', { page: result.page_info.page, total: result.page_info.total_pages })}
          </span>
          <Button
            size="sm"
            variant="neutral"
            disabled={!result.page_info.has_next_page}
            onClick={() => setPage((value) => value + 1)}
          >
            {t('next')}
          </Button>
        </footer>
      ) : null}
    </section>
  )
}
