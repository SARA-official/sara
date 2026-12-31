'use client'

import { useCallback, useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Card, PanelCard, SaraIcon, StateNotice } from '@/design-system'
import { getEntityKnowledge, type EntityKnowledgePayload } from '@/lib/api/knowledge'
import { DEFAULT_UI_LOCALE, isUiLocale } from '@/i18n/config'
import { formatDisplayDate, formatDisplayTime } from '@/i18n/formats'
import { PanelLoading } from './PanelParts'
import styles from './company-workspace.module.css'

function itemText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return JSON.stringify(value) ?? String(value)
  }
  const item = value as Record<string, unknown>
  for (const key of ['title', 'text', 'summary', 'decision', 'action', 'description']) {
    if (typeof item[key] === 'string' && item[key].trim()) return item[key]
  }
  return JSON.stringify(value) ?? String(value)
}

function SignalList({ items }: { items: unknown[] }) {
  return (
    <div className={styles.signalItems}>
      {items.map((item, index) => (
        <p key={index}>{itemText(item)}</p>
      ))}
    </div>
  )
}

export function CompanyIntelligencePanel({
  companyId,
  compact = false,
}: {
  companyId: string
  compact?: boolean
}) {
  const t = useTranslations('crm.companiesWorkspace')
  const rawLocale = useLocale()
  const locale = isUiLocale(rawLocale) ? rawLocale : DEFAULT_UI_LOCALE
  const [records, setRecords] = useState<EntityKnowledgePayload[] | null>(null)
  const [error, setError] = useState(false)
  const [request, setRequest] = useState(0)
  const retry = useCallback(() => setRequest((value) => value + 1), [])

  useEffect(() => {
    let active = true
    setRecords(null)
    setError(false)
    void getEntityKnowledge('company', companyId)
      .then((items) => {
        if (active) setRecords(items)
      })
      .catch(() => {
        if (active) setError(true)
      })
    return () => {
      active = false
    }
  }, [companyId, request])

  const ownRecords = useMemo(
    () =>
      (records ?? [])
        .filter(
          (entry) =>
            entry.record.primary_entity_type === 'company' &&
            entry.record.primary_entity_id === companyId
        )
        .sort((left, right) => right.record.generated_at.localeCompare(left.record.generated_at)),
    [companyId, records]
  )
  const verdict = ownRecords[0]?.record
  const needsYou = ownRecords.flatMap((entry) => [
    ...(Array.isArray(entry.record.decisions) ? entry.record.decisions : []),
    ...(Array.isArray(entry.record.action_items) ? entry.record.action_items : []),
  ])

  if (!records && !error) {
    return (
      <Card>
        <PanelLoading label={t('intelligence.loading')} rows={1} />
      </Card>
    )
  }

  if (error) {
    return (
      <Card>
        <StateNotice
          kind="error"
          message={t('intelligence.error')}
          action={{ label: t('actions.retry'), onAction: retry }}
        />
      </Card>
    )
  }

  if (!ownRecords.length) {
    return (
      <Card>
        <StateNotice kind="empty" message={t('intelligence.empty')} />
      </Card>
    )
  }

  return (
    <div className={compact ? styles.intelligenceCompact : styles.intelligenceStack}>
      {verdict ? (
        <section className={styles.verdictPanel}>
          <span className={styles.verdictLabel}>
            <SaraIcon name="action.generate" size="sm" decorative /> {t('intelligence.verdict')}
          </span>
          <h2>{verdict.title || verdict.status_text || t('intelligence.verdict')}</h2>
          <p>{verdict.summary_short || verdict.summary_long || verdict.status_text}</p>
          <small>
            {verdict.language
              ? t('intelligence.originalLanguage', { language: verdict.language })
              : t('intelligence.languageUnknown')}{' '}
            · {t('intelligence.sources', { count: verdict.source_count })} ·{' '}
            {t('intelligence.generated', {
              date: `${formatDisplayDate(locale, verdict.generated_at)} ${formatDisplayTime(locale, verdict.generated_at)}`,
            })}
          </small>
        </section>
      ) : null}

      {!compact ? (
        <div className={styles.intelligenceGrid}>
          <PanelCard
            title={t('intelligence.signals')}
            icon="action.generate"
            aside={ownRecords.length}
          >
            <div className={styles.knowledgeSignals}>
              {ownRecords.map((entry) => (
                <article key={entry.record.id}>
                  <strong>{entry.record.title || entry.record.record_type}</strong>
                  <p>
                    {entry.record.summary_short ||
                      entry.record.summary_long ||
                      entry.record.status_text}
                  </p>
                  {Array.isArray(entry.record.risks) && entry.record.risks.length ? (
                    <div>
                      <span>
                        <SaraIcon name="status.warning" size="xs" decorative />{' '}
                        {t('intelligence.risks')}
                      </span>
                      <SignalList items={entry.record.risks} />
                    </div>
                  ) : null}
                  {Array.isArray(entry.record.opportunities) && entry.record.opportunities.length ? (
                    <div>
                      <span>
                        <SaraIcon name="entity.proposal" size="xs" decorative />{' '}
                        {t('intelligence.opportunities')}
                      </span>
                      <SignalList items={entry.record.opportunities} />
                    </div>
                  ) : null}
                  <small>{t('intelligence.sources', { count: entry.record.source_count })}</small>
                </article>
              ))}
            </div>
          </PanelCard>

          <PanelCard
            title={t('intelligence.needsYou')}
            icon="entity.proposal"
            aside={needsYou.length}
          >
            {needsYou.length ? (
              <SignalList items={needsYou} />
            ) : (
              <StateNotice kind="empty" message={t('intelligence.needsYouEmpty')} />
            )}
          </PanelCard>
        </div>
      ) : null}
    </div>
  )
}
