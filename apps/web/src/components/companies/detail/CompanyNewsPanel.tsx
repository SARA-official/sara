'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'

import {
  Alert,
  Badge,
  Button,
  Card,
  PanelCard,
  SaraIcon,
  SegmentedControl,
  StateNotice,
} from '@/design-system'
import {
  clearCompanyNewsDisposition,
  getAllCompanyNews,
  getCompanyNewsWatchRule,
  setCompanyNewsDisposition,
  type CompanyNewsDisposition,
  type CompanyNewsFeed,
  type CompanyNewsFinding,
  type CompanyNewsWatchRule,
} from '@/lib/api/company-news'

import { PanelLoading } from './PanelParts'
import panelStyles from './detail-panels.module.css'
import styles from './company-news.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

type Filter = 'all' | 'web' | 'communication' | 'saved'

interface CompanyNewsPanelProps {
  companyId: string
}

function dayKey(value: string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? value : date.toISOString().slice(0, 10)
}

function publicSourceUrl(value: string | null): string | null {
  if (!value) return null
  try {
    const url = new URL(value)
    return url.protocol === 'http:' || url.protocol === 'https:' ? url.toString() : null
  } catch {
    return null
  }
}

export function CompanyNewsPanel({ companyId }: CompanyNewsPanelProps) {
  const t = useTranslations('crm.companiesWorkspace.news')
  const locale = useLocale()
  const requestSequence = useRef(0)
  const [feed, setFeed] = useState<CompanyNewsFeed | null>(null)
  const [watchRule, setWatchRule] = useState<CompanyNewsWatchRule | null>(null)
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [filter, setFilter] = useState<Filter>('all')
  const [watchOpen, setWatchOpen] = useState(false)
  const [mutating, setMutating] = useState<string | null>(null)
  const [mutationFailed, setMutationFailed] = useState<string | null>(null)

  const load = useCallback(async () => {
    const sequence = ++requestSequence.current
    setLoading(true)
    setLoadFailed(false)
    try {
      const [nextFeed, nextRule] = await Promise.all([
        getAllCompanyNews(companyId),
        getCompanyNewsWatchRule(companyId),
      ])
      if (sequence !== requestSequence.current) return
      setFeed(nextFeed)
      setWatchRule(nextRule)
    } catch {
      if (sequence !== requestSequence.current) return
      setFeed(null)
      setWatchRule(null)
      setLoadFailed(true)
    } finally {
      if (sequence === requestSequence.current) setLoading(false)
    }
  }, [companyId])

  useEffect(() => {
    void load()
    return () => {
      requestSequence.current += 1
    }
  }, [load])

  const communicationAvailable = feed?.source_coverage.communication.available === true
  const webAvailable = feed?.source_coverage.web.available === true
  const counts: Record<Filter, number | null> = {
    web: webAvailable
      ? (feed?.items.filter((item) => item.source_kind === 'web').length ?? 0)
      : null,
    communication: communicationAvailable
      ? (feed?.items.filter((item) => item.source_kind === 'communication').length ?? 0)
      : null,
    all: webAvailable && communicationAvailable ? (feed?.items.length ?? 0) : null,
    saved:
      webAvailable && communicationAvailable
        ? (feed?.items.filter((item) => item.disposition === 'saved').length ?? 0)
        : null,
  }
  const filtered = useMemo(() => {
    const items = feed?.items ?? []
    if (filter === 'saved') return items.filter((item) => item.disposition === 'saved')
    if (filter === 'all') return items.filter((item) => item.disposition !== 'not_relevant')
    return items.filter(
      (item) => item.source_kind === filter && item.disposition !== 'not_relevant'
    )
  }, [feed, filter])
  const groups = useMemo(() => {
    const grouped = new Map<string, CompanyNewsFinding[]>()
    for (const item of filtered) {
      const key = dayKey(item.source_published_at ?? item.created_at)
      grouped.set(key, [...(grouped.get(key) ?? []), item])
    }
    return [...grouped.entries()]
  }, [filtered])

  const setDisposition = async (item: CompanyNewsFinding, state: CompanyNewsDisposition) => {
    setMutating(item.id)
    setMutationFailed(null)
    try {
      if (item.disposition === state) await clearCompanyNewsDisposition(companyId, item.id)
      else await setCompanyNewsDisposition(companyId, item.id, state)
      await load()
    } catch {
      setMutationFailed(item.id)
    } finally {
      setMutating(null)
    }
  }

  const dayLabel = (key: string) => {
    const today = new Date()
    const value = new Date(`${key}T00:00:00`)
    const todayKey = dayKey(today.toISOString())
    const yesterday = new Date(today)
    yesterday.setDate(today.getDate() - 1)
    if (key === todayKey) return t('today')
    if (key === dayKey(yesterday.toISOString())) return t('yesterday')
    return new Intl.DateTimeFormat(locale, { dateStyle: 'medium' }).format(value)
  }

  if (loading && !feed) {
    return (
      <Card>
        <PanelLoading label={t('loading')} rows={4} />
      </Card>
    )
  }
  if (loadFailed) {
    return (
      <Card>
        <StateNotice
          kind="error"
          message={t('unavailable')}
          action={{ label: t('retry'), onAction: () => void load() }}
        />
      </Card>
    )
  }

  return (
    <section className={styles.panel} aria-label={t('heading')}>
      <PanelCard title={t('heading')} icon="entity.article" description={t('description')}>
        <p className={panelStyles.note}>{t('summaryUnavailable')}</p>
        <div className={styles.filterBar}>
          <SegmentedControl
            semantics="group"
            size="sm"
            narrow="scroll"
            label={t('filters.label')}
            value={filter}
            onValueChange={(value) => setFilter(value as Filter)}
            options={(['all', 'web', 'communication', 'saved'] as const).map((value) => {
              const count = counts[value]
              return {
                value,
                label: t(`filters.${value}`),
                count: count === null ? '?' : count > 0 ? count : undefined,
                countLabel: count === null ? t('countsUnknown') : undefined,
              }
            })}
          />
          <Button
            variant="neutral"
            size="sm"
            leadingIcon="navigation.monitoring"
            aria-expanded={watchOpen}
            aria-controls="company-news-watch-details"
            onClick={() => setWatchOpen((value) => !value)}
          >
            {t('watchHeading')}
          </Button>
        </div>
        {watchOpen ? (
          <section id="company-news-watch-details" className={styles.watch}>
            <div className={styles.watchTitle}>
              <h3>{t('watchHeading')}</h3>
              {watchRule ? (
                <Badge size="xs" tone={watchRule.is_enabled ? 'success' : 'neutral'}>
                  {t(watchRule.is_enabled ? 'watchEnabled' : 'watchDisabled')}
                </Badge>
              ) : null}
            </div>
            {watchRule ? (
              <div className={panelStyles.badges}>
                {watchRule.query_terms.map((term) => (
                  <Badge size="xs" icon={false} key={`term-${term}`}>
                    {term}
                  </Badge>
                ))}
                {watchRule.regions.map((region) => (
                  <Badge size="xs" icon={false} key={`region-${region}`}>
                    {region}
                  </Badge>
                ))}
                <Badge size="xs" icon={false}>
                  {t('schedule', {
                    cron: watchRule.schedule_cron,
                    zone: watchRule.schedule_timezone,
                  })}
                </Badge>
              </div>
            ) : (
              <StateNotice kind="empty" message={t('watchEmpty')} />
            )}
          </section>
        ) : null}
      </PanelCard>

      {filter === 'communication' && !communicationAvailable ? (
        <StateNotice kind="partial" message={t('communicationUnavailable')} />
      ) : groups.length === 0 ? (
        <StateNotice kind="empty" message={t(filter === 'saved' ? 'emptySaved' : 'empty')} />
      ) : (
        groups.map(([key, items]) => (
          <section key={key} className={styles.day}>
            <h3>{dayLabel(key)}</h3>
            <Card flush>
              {items.map((item) => (
                <article key={item.id} className={styles.row}>
                  <span className={styles.sourceIcon}>
                    <SaraIcon
                      name={item.source_kind === 'web' ? 'field.website' : 'field.email'}
                      size="md"
                      decorative
                    />
                  </span>
                  <div className={styles.rowBody}>
                    <div className={styles.meta}>
                      <span>{item.source_label || t(`source.${item.source_kind}`)}</span>
                      <span>
                        {formatDisplayStamp(locale, item.source_published_at ?? item.created_at, undefined, { style: STAMP.clockShort, plain: true })}
                      </span>
                      <Badge size="xs" icon={false}>
                        {t(`relevance.${item.relevance}`)}
                      </Badge>
                    </div>
                    <h4>{item.title}</h4>
                    <p>{item.summary}</p>
                    <div className={styles.actions}>
                      {publicSourceUrl(item.source_url) ? (
                        <Button
                          asChild
                          variant="neutral"
                          size="xs"
                          leadingIcon="navigation.external"
                        >
                          <a
                            href={publicSourceUrl(item.source_url) ?? undefined}
                            target="_blank"
                            rel="noreferrer"
                          >
                            {t('openArticle')}
                          </a>
                        </Button>
                      ) : item.source_kind === 'communication' ? (
                        <Button
                          variant="neutral"
                          size="xs"
                          leadingIcon="field.email"
                          disabled
                          title={t('mailUnavailable')}
                        >
                          {t('showMail')}
                        </Button>
                      ) : null}
                      <span className={styles.dispositionActions}>
                        <Button
                          variant="neutral"
                          size="xs"
                          leadingIcon="action.bookmark"
                          aria-pressed={item.disposition === 'saved'}
                          disabled={mutating === item.id}
                          onClick={() => void setDisposition(item, 'saved')}
                        >
                          {t(item.disposition === 'saved' ? 'saved' : 'save')}
                        </Button>
                        <Button
                          variant="neutral"
                          size="xs"
                          aria-pressed={item.disposition === 'not_relevant'}
                          disabled={mutating === item.id}
                          onClick={() => void setDisposition(item, 'not_relevant')}
                        >
                          {t('notRelevant')}
                        </Button>
                      </span>
                    </div>
                    {mutationFailed === item.id ? (
                      <Alert tone="danger" density="compact" description={t('mutationFailed')} />
                    ) : null}
                  </div>
                </article>
              ))}
            </Card>
          </section>
        ))
      )}
      <p className={panelStyles.note}>{t('balance')}</p>
    </section>
  )
}
