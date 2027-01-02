'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Avatar,
  Button,
} from '@/design-system'
import { SARA_PORTRAIT_SRC } from '@/lib/sara-portrait'
import {
  CompanySetupApiError,
  cancelCompanySetupRun,
  decideCompanySetupSuggestion,
  startCompanySetup,
  undoCompanySetupField,
  undoCompanySetupRun,
  type CompanySetupField,
  type CompanySetupStatus,
  type CompanySetupSuggestion,
} from '@/lib/api/company-setup'
import {
  companySetupOptions,
  companySetupSuggestionsOptions,
  type CompaniesListIdentity,
} from '@/lib/queries/companies'
import { isCompanyReadDenied } from '@/lib/queries/companies/cache-scope'
import styles from './company-setup-inline.module.css'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

export interface CompanySetupInlineModel {
  status: CompanySetupStatus | null
  suggestions: CompanySetupSuggestion[]
  loading: boolean
  pendingId: string | null
  error: string | null
  running: boolean
  start: () => Promise<void>
  decide: (suggestionId: string, decision: 'accept' | 'reject') => Promise<void>
  undoField: (field: CompanySetupField) => Promise<void>
  undoRun: () => Promise<void>
  cancel: () => Promise<void>
  retry: () => Promise<void>
}

export function useCompanySetupInline(
  identity: CompaniesListIdentity | null,
  companyId: string,
  onCompanyChanged?: () => void | Promise<void>
): CompanySetupInlineModel {
  const queryClient = useQueryClient()
  const statusOptions = useMemo(
    () => companySetupOptions(identity, companyId),
    [companyId, identity]
  )
  const suggestionsOptions = useMemo(
    () => companySetupSuggestionsOptions(identity, companyId),
    [companyId, identity]
  )
  const statusRead = useQuery(statusOptions)
  const suggestionsRead = useQuery(suggestionsOptions)
  const hasSetup = statusRead.data !== undefined && suggestionsRead.data !== undefined
  const status = hasSetup ? (statusRead.data ?? null) : null
  const suggestions = hasSetup ? (suggestionsRead.data ?? []) : []
  const readError = statusRead.error ?? suggestionsRead.error
  const loading = statusRead.isFetching || suggestionsRead.isFetching || (!hasSetup && !readError)
  const [pendingId, setPendingId] = useState<string | null>(null)
  const [actionError, setError] = useState<string | null>(null)
  const previousStatus = useRef<CompanySetupStatus['state'] | null>(null)
  const companyIdRef = useRef(companyId)
  companyIdRef.current = companyId

  useEffect(() => {
    previousStatus.current = null
    setPendingId(null)
    setError(null)
  }, [companyId, identity])

  useEffect(() => {
    if (!status) return
    const previous = previousStatus.current
    previousStatus.current = status.state
    if (status.state === 'completed' && previous !== null && previous !== 'completed') {
      void Promise.resolve(onCompanyChanged?.()).catch(() => {
        if (companyIdRef.current === companyId) setError('read_failed')
      })
    }
  }, [companyId, onCompanyChanged, status])

  const refresh = useCallback(
    async (cancelRefetch: boolean) => {
      await Promise.all([
        queryClient.invalidateQueries(
          { queryKey: statusOptions.queryKey, exact: true },
          { cancelRefetch }
        ),
        queryClient.invalidateQueries(
          { queryKey: suggestionsOptions.queryKey, exact: true },
          { cancelRefetch }
        ),
      ])
    },
    [queryClient, statusOptions, suggestionsOptions]
  )

  const retry = useCallback(async () => {
    setError(null)
    await refresh(true)
  }, [refresh])

  const running = status?.state === 'queued' || status?.state === 'running'
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => {
      setError(null)
      void refresh(false)
    }, 3000)
    return () => window.clearInterval(timer)
  }, [refresh, running])

  const start = useCallback(async () => {
    const targetCompanyId = companyId
    setPendingId('start')
    setError(null)
    try {
      const nextStatus = await startCompanySetup(targetCompanyId)
      if (companyIdRef.current !== targetCompanyId) return
      const statusKey = statusOptions.queryKey
      const suggestionsKey = suggestionsOptions.queryKey
      await Promise.all([
        queryClient.cancelQueries({ queryKey: statusKey, exact: true }),
        queryClient.cancelQueries({ queryKey: suggestionsKey, exact: true }),
      ])
      const currentStatus = queryClient.getQueryState(statusKey)
      const currentSuggestions = queryClient.getQueryState(suggestionsKey)
      if (
        currentStatus &&
        currentSuggestions &&
        !isCompanyReadDenied(currentStatus.error) &&
        !isCompanyReadDenied(currentSuggestions.error)
      ) {
        queryClient.setQueryData(statusKey, nextStatus)
        queryClient.setQueryData(suggestionsKey, [])
      }
      await retry()
    } catch (cause) {
      if (companyIdRef.current !== targetCompanyId) return
      setError(
        cause instanceof CompanySetupApiError && cause.code === 'VALIDATION_ERROR'
          ? 'start_invalid'
          : cause instanceof Error
            ? cause.message
            : 'start_failed'
      )
    } finally {
      if (companyIdRef.current === targetCompanyId) setPendingId(null)
    }
  }, [companyId, queryClient, retry, statusOptions, suggestionsOptions])

  const decide = useCallback(
    async (suggestionId: string, decision: 'accept' | 'reject') => {
      const targetCompanyId = companyId
      setPendingId(suggestionId)
      setError(null)
      try {
        await decideCompanySetupSuggestion(targetCompanyId, suggestionId, decision)
        if (companyIdRef.current !== targetCompanyId) return
        await retry()
        await onCompanyChanged?.()
      } catch (cause) {
        if (companyIdRef.current !== targetCompanyId) return
        setError(cause instanceof Error ? cause.message : 'decision_failed')
      } finally {
        if (companyIdRef.current === targetCompanyId) setPendingId(null)
      }
    },
    [companyId, onCompanyChanged, retry]
  )

  const undoField = useCallback(
    async (field: CompanySetupField) => {
      if (!status?.run) return
      const targetCompanyId = companyId
      setPendingId(`undo:${field}`)
      setError(null)
      try {
        await undoCompanySetupField(targetCompanyId, status.run.task_id, field)
        if (companyIdRef.current !== targetCompanyId) return
        await retry()
        await onCompanyChanged?.()
      } catch (cause) {
        if (companyIdRef.current !== targetCompanyId) return
        const message =
          cause instanceof CompanySetupApiError && cause.code === 'COMPANY_SETUP_UNDO_STALE'
            ? 'undo_stale'
            : cause instanceof Error
              ? cause.message
              : 'undo_failed'
        setError(message)
      } finally {
        if (companyIdRef.current === targetCompanyId) setPendingId(null)
      }
    },
    [companyId, onCompanyChanged, retry, status?.run]
  )

  const undoRun = useCallback(async () => {
    if (!status?.run) return
    const targetCompanyId = companyId
    setPendingId('undo:run')
    setError(null)
    try {
      const outcome = await undoCompanySetupRun(targetCompanyId, status.run.task_id)
      if (companyIdRef.current !== targetCompanyId) return
      await retry()
      if (outcome.skipped.length > 0) setError('undo_partial')
      await onCompanyChanged?.()
    } catch (cause) {
      if (companyIdRef.current !== targetCompanyId) return
      setError(cause instanceof Error ? cause.message : 'undo_failed')
    } finally {
      if (companyIdRef.current === targetCompanyId) setPendingId(null)
    }
  }, [companyId, onCompanyChanged, retry, status?.run])

  const cancel = useCallback(async () => {
    if (!status?.run || !running) return
    const targetCompanyId = companyId
    setPendingId('cancel')
    setError(null)
    try {
      try {
        await cancelCompanySetupRun(targetCompanyId, status.run.task_id)
      } catch (cause) {
        if (
          !(cause instanceof CompanySetupApiError) ||
          cause.status !== 409 ||
          cause.code !== 'CONFLICT'
        ) {
          throw cause
        }
        await cancelCompanySetupRun(targetCompanyId, status.run.task_id)
      }
      if (companyIdRef.current !== targetCompanyId) return
      await retry()
    } catch (cause) {
      if (companyIdRef.current !== targetCompanyId) return
      setError(cause instanceof Error ? cause.message : 'cancel_failed')
    } finally {
      if (companyIdRef.current === targetCompanyId) setPendingId(null)
    }
  }, [companyId, retry, running, status?.run])

  return {
    status,
    suggestions,
    loading,
    pendingId,
    error: actionError ?? readError?.message ?? null,
    running,
    start,
    decide,
    undoField,
    undoRun,
    cancel,
    retry,
  }
}

function sourceHost(value: string | null): string | null {
  if (!value) return null
  try {
    return new URL(value).hostname
  } catch {
    return null
  }
}

function elapsedMinutes(startedAt: string): number | null {
  const started = Date.parse(startedAt)
  if (!Number.isFinite(started)) return null
  return Math.max(0, Math.floor((Date.now() - started) / 60_000))
}

export function CompanySetupAction({ model }: { model: CompanySetupInlineModel }) {
  const t = useTranslations('crm.companiesWorkspace.setupInline')
  if (model.running || model.status?.state === 'failed') return null
  const previous = model.status?.run?.started_at
  const lastRun = previous
    ? t('lastRun', {
        datetime: formatDisplayStamp(null, previous, undefined, { style: STAMP.medium, plain: true }),
      })
    : undefined
  return (
    <span className={styles.action}>
      <Button
        variant="ghost"
        size="xs"
        leadingIcon="action.companySetup"
        onClick={() => void model.start()}
        loading={model.pendingId === 'start'}
        disabled={model.loading || model.pendingId !== null}
        disabledLook="dimmed"
        title={lastRun}
      >
        {previous ? t('runAgain') : t('start')}
      </Button>
      {lastRun ? <small>{lastRun}</small> : null}
    </span>
  )
}

export function CompanySetupBanner({
  model,
  onJumpToReview,
}: {
  model: CompanySetupInlineModel
  onJumpToReview?: () => void
}) {
  const t = useTranslations('crm.companiesWorkspace.setupInline')
  const status = model.status
  const run = status?.run
  const pending = model.suggestions.filter((item) => item.status === 'pending').length
  const coverage = run?.source_progress.web
  const showCoverage =
    coverage && (coverage.coverage_quality !== 'complete' || coverage.reason_codes.length > 0)
  if (!status || status.state === 'none') {
    if (!model.error) return null
  } else if (!model.error && status.state === 'completed' && pending === 0) {
    return null
  }

  const sentence: string[] = []
  if (model.error === 'undo_partial') sentence.push(t('undoPartial'))
  else if (model.error === 'undo_stale') sentence.push(t('undoStale'))
  else if (model.error === 'start_invalid') sentence.push(t('startInvalid'))
  else if (model.error) sentence.push(t('readFailed'))
  else if (model.running && run) {
    const minutes = elapsedMinutes(run.started_at)
    sentence.push(t('running'))
    sentence.push(t('sourceWebsite'))
    if (run.pages_read && run.pages_read > 0)
      sentence.push(t('pagesRead', { count: run.pages_read }))
    if (minutes !== null) sentence.push(t('sinceMinutes', { count: minutes }))
  } else if (status?.state === 'failed') {
    sentence.push(t(`failure.${run?.failure_code ?? 'COMPANY_SETUP_FAILED'}`))
  } else if (status?.state === 'completed') {
    sentence.push(t('completed'))
    if (status.summary.fields_filled > 0) {
      sentence.push(t('fieldsFilled', { count: status.summary.fields_filled }))
    }
    if (pending > 0) sentence.push(t('toReview', { count: pending }))
  }

  return (
    <Alert
      tone="warning"
      density="compact"
      role="status"
      aria-live="polite"
      className={styles.bannerSlot}
    >
      <div className={styles.banner}>
        <Avatar label="SARA" name="SARA" size="chat" src={SARA_PORTRAIT_SRC ?? undefined} />
        <span className={styles.bannerText}>{sentence.join(' · ')}</span>
        {pending > 0 && onJumpToReview ? (
          <Button variant="ghost" tone="amber" size="xs" onClick={onJumpToReview}>
            {t('jumpToReview')}
          </Button>
        ) : null}
        {model.running ? (
          <Button
            variant="ghost"
            tone="amber"
            size="xs"
            onClick={() => void model.cancel()}
            loading={model.pendingId === 'cancel'}
            disabled={model.pendingId !== null}
          >
            {t('cancel')}
          </Button>
        ) : null}
        {status?.state === 'failed' ? (
          <Button
            variant="ghost"
            tone="amber"
            size="xs"
            onClick={() => void model.start()}
            disabled={model.loading}
          >
            {t('retry')}
          </Button>
        ) : null}
        {model.error ? (
          <Button variant="ghost" tone="amber" size="xs" onClick={() => void model.retry()}>
            {t('retryRead')}
          </Button>
        ) : null}
        {status?.state === 'completed' && pending > 0 && showCoverage ? (
          <div className={styles.coverage}>
            <Accordion type="single" collapsible variant="plain">
              <AccordionItem value="coverage">
                <AccordionTrigger>{t('websiteIncomplete')}</AccordionTrigger>
                <AccordionContent>{t('websiteDetails')}</AccordionContent>
              </AccordionItem>
            </Accordion>
          </div>
        ) : null}
      </div>
    </Alert>
  )
}

export function CompanySetupFieldReview({
  field,
  model,
}: {
  field: CompanySetupField
  model: CompanySetupInlineModel
}) {
  const t = useTranslations('crm.companiesWorkspace.setupInline')
  const suggestions = model.suggestions.filter(
    (item) => item.field === field && item.status === 'pending'
  )
  const filled = model.status?.run?.filled_fields.find(
    (item) => item.field === field && item.undone_at === null
  )

  if (suggestions.length === 0 && !filled) return null
  return (
    <>
      {suggestions.map((suggestion) => {
        const sourceUrl = suggestion.source.url
        const host = sourceHost(sourceUrl)
        return (
          <div className={styles.fieldReview} data-setup-review-field={field} key={suggestion.id}>
            <strong className={styles.fieldName}>{t(`field.${field}`)}</strong>
            <div className={styles.reviewValues}>
              <span>
                <small>{t('current')}</small>
                <strong>{suggestion.current_value || t('empty')}</strong>
              </span>
              <span>
                <small>{t('proposed')}</small>
                <strong>
                  {suggestion.review_available ? suggestion.proposed_value : t('unavailable')}
                </strong>
              </span>
            </div>
            {host && sourceUrl ? (
              <a
                href={sourceUrl}
                target="_blank"
                rel="noopener noreferrer"
                className={styles.provenance}
              >
                {t('source', { host })}
              </a>
            ) : null}
            <div className={styles.reviewActions}>
              <Button
                type="button"
                size="sm"
                variant="secondary"
                disabled={model.pendingId !== null || !suggestion.review_available}
                onClick={() => void model.decide(suggestion.id, 'reject')}
              >
                {t('keep')}
              </Button>
              <Button
                type="button"
                size="sm"
                disabled={model.pendingId !== null || !suggestion.review_available}
                onClick={() => void model.decide(suggestion.id, 'accept')}
              >
                {t('accept')}
              </Button>
            </div>
          </div>
        )
      })}
      {filled ? (
        <span className={styles.filledMeta}>
          {sourceHost(filled.source_url) && filled.source_url ? (
            <a href={filled.source_url} target="_blank" rel="noopener noreferrer">
              {t('source', { host: sourceHost(filled.source_url)! })}
            </a>
          ) : (
            <span>{t('source', { host: '?' })}</span>
          )}
          {filled.can_undo ? (
            <Button
              variant="ghost"
              appearance="link"
              size="xs"
              flush
              onClick={() => void model.undoField(field)}
              disabled={model.pendingId !== null}
            >
              {t('undo')}
            </Button>
          ) : null}
        </span>
      ) : null}
    </>
  )
}

export function CompanySetupFactActions({
  model,
  showStart,
}: {
  model: CompanySetupInlineModel
  showStart: boolean
}) {
  const t = useTranslations('crm.companiesWorkspace.setupInline')
  const canUndoRun = Boolean(model.status?.run?.filled_fields.some((item) => item.can_undo))
  if (!showStart && !canUndoRun) return null
  return (
    <span className={styles.factActions}>
      {showStart ? <CompanySetupAction model={model} /> : null}
      {canUndoRun ? (
        <Button
          variant="ghost"
          size="xs"
          onClick={() => void model.undoRun()}
          disabled={model.pendingId !== null}
        >
          {t('undoRun')}
        </Button>
      ) : null}
    </span>
  )
}

export function setupFieldHasReview(field: CompanySetupField, model: CompanySetupInlineModel) {
  return model.suggestions.some((item) => item.field === field && item.status === 'pending')
}

export function activeFilledCount(model: CompanySetupInlineModel) {
  return model.status?.run?.filled_fields.filter((item) => item.undone_at === null).length ?? 0
}
