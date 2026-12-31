'use client'

import { useCallback, useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { usePlatformAdminCapability } from '@/lib/hooks/usePlatformAdminCapability'
import {
  getProcessCatalog,
  ProcessCatalogError,
  type ProcessCatalogGroup,
  type ProcessCatalogResponse,
} from '@/lib/api/process-catalog'
import { CostLimitCard } from './CostLimitCard'
import { ChartExportSettingsSection } from '@/features/artifacts/chart/ExportPanel'
import { ProcessCard } from './ProcessCard'
import { TodayEditorialCard } from './TodayEditorialCard'
import { Alert, Skeleton, StateNotice, cn } from '@/design-system'
import styles from './processes.module.css'

const GROUP_ORDER: ProcessCatalogGroup[] = [
  'guardrails',
  'proposals',
  'functions',
  'background',
  'automations',
]

type LoadState =
  | { kind: 'loading' }
  | { kind: 'forbidden' }
  | { kind: 'error' }
  | { kind: 'ready'; catalog: ProcessCatalogResponse }

/**
 * The list of built-in processes on `/automations`. `onCount` reports the number of entries to the
 * window top bar once they are known.
 */
export function ProcessesSection({ onCount }: { onCount?: (count: number | null) => void }) {
  const t = useTranslations('settings.processesPage')
  const { isPlatformAdmin } = usePlatformAdminCapability()
  const [state, setState] = useState<LoadState>({ kind: 'loading' })
  // `/automations?process=<id>` opens that entry. Read from the location after mount so the page
  // needs no search-params boundary.
  const [focusId, setFocusId] = useState<string | null>(null)

  useEffect(() => {
    setFocusId(new URLSearchParams(window.location.search).get('process'))
  }, [])

  const load = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const catalog = await getProcessCatalog(signal)
        setState({ kind: 'ready', catalog })
        onCount?.(catalog.entries.length)
      } catch (error) {
        if (signal?.aborted) return
        onCount?.(null)
        setState({
          kind:
            error instanceof ProcessCatalogError && error.status === 403 ? 'forbidden' : 'error',
        })
      }
    },
    [onCount]
  )

  useEffect(() => {
    const controller = new AbortController()
    void load(controller.signal)
    return () => controller.abort()
  }, [load])

  if (state.kind === 'loading') {
    return (
      <div className={styles.list} data-processes-section="loading">
        <div role="status" aria-busy="true" aria-label={t('status.loading')}>
          {Array.from({ length: 8 }, (_, index) => (
            <div key={index} className={styles.loadingRows}>
              <Skeleton size="md" />
            </div>
          ))}
        </div>
      </div>
    )
  }

  if (state.kind !== 'ready') {
    return (
      <div className={styles.list} data-processes-section={state.kind}>
        <StateNotice kind={state.kind} message={t(`status.${state.kind}`)} />
      </div>
    )
  }

  const { entries, warnings } = state.catalog

  return (
    <div className={styles.list} data-processes-section="ready">
      {isPlatformAdmin ? (
        <p className={styles.scope}>
          <Link href="/admin/runtime">
            Gleichzeitige Hintergrundaufträge einstellen (Plattform)
          </Link>
        </p>
      ) : null}
      <div className={cn(styles.columns, styles.head)} aria-hidden="true">
        <span>{t('columns.name')}</span>
        <span>{t('columns.state')}</span>
        <span className={styles.optional}>{t('columns.trigger')}</span>
        <span className={styles.optional}>{t('columns.executor')}</span>
        <span className={styles.optional}>{t('columns.model')}</span>
        <span className={styles.optional}>{t('columns.lastRun')}</span>
      </div>
      {warnings.length > 0 ? (
        <Alert
          tone="warning"
          density="compact"
          icon="status.warning"
          role="status"
          className={styles.notice}
        >
          {t('status.partial', { sources: warnings.map((warning) => warning.source).join(', ') })}
        </Alert>
      ) : null}
      {GROUP_ORDER.map((group) => {
        const groupEntries = entries.filter((entry) => entry.group === group)
        if (groupEntries.length === 0) return null
        return (
          <section key={group} aria-label={t(`groups.${group}`)} data-process-group={group}>
            <h2 className={styles.section}>
              <span>{t(`groups.${group}`)}</span>
              <span className={styles.sectionCount}>{groupEntries.length}</span>
            </h2>
            {group === 'proposals' ? <p className={styles.scope}>{t('proposalScope')}</p> : null}
            {groupEntries.map((entry) =>
              entry.id === 'ai.cost_limit' ? (
                <CostLimitCard key={entry.id} entry={entry} />
              ) : (
                <ProcessCard
                  key={entry.id}
                  entry={entry}
                  focused={entry.id === focusId}
                  onChanged={() => void load()}
                />
              )
            )}
          </section>
        )
      })}
      <section aria-label={t('today.group')} data-process-group="today">
        <h2 className={styles.section}>
          <span>{t('today.group')}</span>
        </h2>
        <TodayEditorialCard />
      </section>
      <div className={styles.lastBlock}>
        <ChartExportSettingsSection />
      </div>
    </div>
  )
}
