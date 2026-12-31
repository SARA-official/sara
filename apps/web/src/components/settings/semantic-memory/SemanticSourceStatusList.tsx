'use client'

import { useFormatter, useTranslations } from 'next-intl'
import { useCallback, useEffect, useRef, useState } from 'react'

import {
  Alert,
  Button,
  Card,
  EmptyState,
  Skeleton,
  StateNotice,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  cn,
} from '@/design-system'
import { SettingsGroup } from '@/components/settings/shared/SettingsControls'
import {
  getSourceStatus,
  getSourceStatusPerFamily,
  isForbidden,
  type SemanticMemorySourceStatusAggregate,
  type SemanticMemorySourceStatusEntry,
} from '@/lib/api/settings-semantic-memory'

import styles from '../AiSettings.module.css'
import {
  formatDateTime,
  limitationLabel,
  SETTINGS_SEMANTIC_MEMORY_NAMESPACE,
  sourceFamilyLabel,
  type SemanticMemoryTranslator,
} from './messages'
import { SourceStatusBadge } from './SourceStatusBadge'

/**
 * Per-family Semantic Memory source status (C6 groundwork).
 *
 * Renders exactly what the checkpoints recorded: named states, bounded limitation codes, and
 * timestamps — no counts, no cost figures, no simulated activity. A source that is off says
 * "off"; a degraded aggregate says so in its own banner; an unknown code renders raw instead of
 * being hidden. Both loaders are injected so the component can be exercised with fixtures.
 */

function errorMessage(caught: unknown, t: SemanticMemoryTranslator): string {
  return caught instanceof Error && caught.message.trim().length > 0
    ? caught.message
    : t('state.error')
}

/** A cancelled request is not a failure, so it must never reach the error state. */
function isAbortError(caught: unknown): boolean {
  return (
    typeof caught === 'object' &&
    caught !== null &&
    (caught as { name?: unknown }).name === 'AbortError'
  )
}

export interface SemanticSourceStatusListProps {
  loadSources?: typeof getSourceStatusPerFamily
  loadAggregate?: typeof getSourceStatus
}

export function SemanticSourceStatusList({
  loadSources = getSourceStatusPerFamily,
  loadAggregate = getSourceStatus,
}: SemanticSourceStatusListProps) {
  const t = useTranslations(SETTINGS_SEMANTIC_MEMORY_NAMESPACE)
  const format = useFormatter()
  const [sources, setSources] = useState<readonly SemanticMemorySourceStatusEntry[] | null>(null)
  const [aggregate, setAggregate] = useState<SemanticMemorySourceStatusAggregate | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<unknown>(null)

  /* Only the newest request may write state; an obsolete answer can never overwrite a newer one. */
  const loadRequest = useRef<AbortController | null>(null)

  const load = useCallback(async () => {
    loadRequest.current?.abort()
    const controller = new AbortController()
    loadRequest.current = controller
    setLoading(true)
    setError(null)
    try {
      const [loadedSources, loadedAggregate] = await Promise.all([
        loadSources(controller.signal),
        loadAggregate(controller.signal),
      ])
      if (loadRequest.current !== controller) return
      setSources(loadedSources)
      setAggregate(loadedAggregate)
    } catch (caught) {
      if (loadRequest.current !== controller || isAbortError(caught)) return
      setError(caught)
    } finally {
      if (loadRequest.current === controller) setLoading(false)
    }
  }, [loadAggregate, loadSources])

  useEffect(() => {
    void load()
    return () => {
      loadRequest.current?.abort()
    }
  }, [load])

  /* A forbidden state must not offer the action it forbids: no retry. */
  if (isForbidden(error)) {
    return (
      <EmptyState
        state="forbidden"
        icon="action.lock"
        title={t('state.forbidden')}
        description={t('state.forbiddenDescription')}
      />
    )
  }

  if (loading && !sources) {
    return (
      <Card>
        <div className={styles.stack}>
          <StateNotice kind="loading" message={t('state.loading')} />
          <Skeleton size="sm" />
          <Skeleton size="lg" />
          <Skeleton size="lg" />
        </div>
      </Card>
    )
  }

  const errorAlert = error ? (
    <Alert tone="danger" icon="status.error">
      <div className={styles.between}>
        <span>{errorMessage(error, t)}</span>
        <Button variant="neutral" size="sm" leadingIcon="action.retry" onClick={() => void load()}>
          {t('state.errorRetry')}
        </Button>
      </div>
    </Alert>
  ) : null

  if (!sources) {
    return errorAlert
  }

  /* The aggregate said degraded, so this surface says degraded — never a quiet "complete". */
  const degradedBanner =
    aggregate && (aggregate.force_partial || aggregate.stale) ? (
      <Alert tone="warning" icon="status.warning">
        <div className={styles.stackTight}>
          <p>{t('state.degraded')}</p>
          {aggregate.stale ? <p>{t('state.stale')}</p> : null}
          {aggregate.limitations.length > 0 ? (
            <p className={styles.help}>
              {t('limitation.heading')}:{' '}
              {aggregate.limitations.map((code) => limitationLabel(t, code)).join(' · ')}
            </p>
          ) : null}
        </div>
      </Alert>
    ) : null

  return (
    <div className={styles.sections}>
      {errorAlert}
      {degradedBanner}

      <SettingsGroup
        padded={sources.length === 0}
        title={t('status.heading')}
      >
        {sources.length === 0 ? (
          <StateNotice kind="empty" message={t('state.empty')} />
        ) : (
          <Table appearance="quiet" className={styles.wideTable} aria-label={t('status.heading')}>
            <TableHeader>
              <TableRow>
                <TableHead>{t('status.column.source')}</TableHead>
                <TableHead>{t('status.column.status')}</TableHead>
                <TableHead>{t('history.startAt')}</TableHead>
                <TableHead>{t('history.coveredUntil')}</TableHead>
                <TableHead>{t('history.updatedAt')}</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody
              emptyColumnCount={5}
              emptyState={{ state: 'empty', title: t('state.empty'), description: null }}
            >
              {sources.map((entry) => (
                <TableRow key={entry.source_family}>
                  <TableCell>
                    <span className={styles.name}>{sourceFamilyLabel(t, entry.source_family)}</span>
                    <span className={styles.fact}>{t(`adapter.state.${entry.adapter_state}`)}</span>
                  </TableCell>
                  <TableCell>
                    {entry.admission_enabled ? (
                      <SourceStatusBadge
                        coverageState={entry.coverage_state}
                        controlState={entry.control_state}
                      />
                    ) : (
                      /* Off is rendered truthfully as off, never as a simulated state. */
                      <span className={styles.help}>
                        {t(
                          entry.updated_at === null
                            ? 'admission.offNeverActivated'
                            : 'admission.off'
                        )}
                      </span>
                    )}
                    {entry.limitation_codes.length > 0 ? (
                      <ul className={cn(styles.help, styles.plainList)}>
                        {entry.limitation_codes.map((code) => (
                          <li key={code}>{limitationLabel(t, code)}</li>
                        ))}
                      </ul>
                    ) : null}
                    {entry.admission_revision !== null ? (
                      <span className={styles.fact}>
                        {t('admission.revision', { value: entry.admission_revision })}
                      </span>
                    ) : null}
                  </TableCell>
                  <TableCell>
                    {formatDateTime(format, entry.history_start_at) ?? t('history.notRecorded')}
                  </TableCell>
                  <TableCell>
                    {formatDateTime(format, entry.history_end_at) ?? t('history.notRecorded')}
                  </TableCell>
                  <TableCell>
                    {formatDateTime(format, entry.updated_at) ?? t('history.notRecorded')}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </SettingsGroup>
    </div>
  )
}
