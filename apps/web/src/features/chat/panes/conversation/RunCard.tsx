'use client'

/**
 * The card a handoff message shows for the run it started.
 *
 * It renders the backend's own projection of the run — its id, its status word from the frozen
 * vocabulary, and whatever counts the backend published. It does not read internal agent-run
 * storage and it does not reconstruct a run's shape from its steps (6C.4). A count the backend has
 * not sent is simply absent; it is never estimated.
 */

import { useEffect, useId, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'

import { isStatusKey, type ApiErrorParam } from '@sara/contracts'

import { Alert, Button, ListRow, Progress, StatusBadge, Textarea } from '@/design-system'
import {
  ChatApiRequestError,
  isEvidenceResearchInputRequest,
  isSafeEvidenceResearchControlVersion,
  useCurrentChatTenantId,
  type EvidenceResearchFinishNowReceipt,
  type EvidenceResearchProvideInputReceipt,
} from '@/lib/chat-queries'
import { useAuth } from '@/lib/supabase/auth-context'

import {
  useCancelEvidenceResearchRun,
  useEvidenceResearchRun,
  useFinishEvidenceResearchRun,
  useProvideEvidenceResearchInput,
  useEvidenceResearchExport,
  type EvidenceResearchIdentity,
} from '../../data/evidence-research'
import { dossierExportAvailable, toDossierSourceViews, toDossierView } from '../../data/dossier-read-model'
import type { ChatSourceView } from '../../model/read-model'
import { toTranslationValues } from '../../model/translation-values'
import { Dossier } from '../sources/Dossier'
import { evidenceResearchLifecycle } from '../sources/dossier-model'
import {
  observeRunCardView,
  dismissResearchRun,
  researchRunIsDismissed,
  RESEARCH_RUN_DISMISSED_EVENT,
  runCardDeliveryStatus,
  runCardCoverageSummary,
  type ChatRunCardView,
} from './view-models'
import styles from './RunCard.module.css'
import { formatDisplayStamp } from '@/i18n/formats'

interface PendingFinishOperation {
  key: string
  runId: string
  requestKey: string
  expectedVersion: number
}

interface PendingInputOperation {
  key: string
  runId: string
  requestKey: string
  expectedVersion: number
  inputRequestId: string
  text: string
}

interface InputDraft {
  key: string
  text: string
}

type FinishControlObservation =
  | { key: string; kind: 'acknowledged'; receipt: EvidenceResearchFinishNowReceipt }
  | { key: string; kind: 'unknown' }
  | { key: string; kind: 'stale'; expectedVersion: number }
  | { key: string; kind: 'rejected' }

type InputControlObservation =
  | { key: string; kind: 'acknowledged'; receipt: EvidenceResearchProvideInputReceipt }
  | { key: string; kind: 'unknown' }
  | { key: string; kind: 'stale'; expectedVersion: number; inputRequestId: string }
  | { key: string; kind: 'rejected' }

function isControlVersionConflict(error: unknown): boolean {
  if (!(error instanceof ChatApiRequestError) || error.status !== 409) return false
  const payload = error.payload
  if (typeof payload !== 'object' || payload === null) return false
  const nested = (payload as Record<string, unknown>).error
  return (
    typeof nested === 'object' &&
    nested !== null &&
    (nested as Record<string, unknown>).code === 'CONTROL_VERSION_CONFLICT'
  )
}

function finishOutcomeMayBeUnknown(error: unknown): boolean {
  if (!(error instanceof ChatApiRequestError)) return true
  return error.status === 408 || error.status >= 500
}

function isInputRequestConflict(error: unknown): boolean {
  if (!(error instanceof ChatApiRequestError) || error.status !== 409) return false
  const payload = error.payload
  if (typeof payload !== 'object' || payload === null) return false
  const nested = (payload as Record<string, unknown>).error
  if (typeof nested !== 'object' || nested === null) return false
  const code = (nested as Record<string, unknown>).code
  return code === 'CONTROL_VERSION_CONFLICT' || code === 'INPUT_REQUEST_STALE'
}

function inputOutcomeMayBeUnknown(error: unknown): boolean {
  if (!(error instanceof ChatApiRequestError)) return true
  return error.status === 408 || error.status >= 500
}

function createFinishRequestKey(): string {
  return globalThis.crypto.randomUUID()
}

function createInputRequestKey(): string {
  return globalThis.crypto.randomUUID()
}

export interface RunCardProps {
  run: ChatRunCardView
  /** The handoff sentence, already resolved to the reader's locale. */
  body: ReactNode
  /** Null when this build offers no way to open the run. */
  onOpenRun: ((runId: string) => void) | null
  onOpenSource?: ((source: ChatSourceView) => void) | null
}

export function RunCard({ run, body, onOpenRun, onOpenSource = null }: RunCardProps) {
  const t = useTranslations('chat')
  const tRoot = useTranslations()
  const { user } = useAuth()
  const tenantQuery = useCurrentChatTenantId()
  const identity: EvidenceResearchIdentity = {
    actorId: user?.id ?? null,
    tenantId: tenantQuery.data ?? null,
    ready: Boolean(
      user?.id && tenantQuery.data && tenantQuery.isSuccess && !tenantQuery.isFetching
    ),
  }
  const runQuery = useEvidenceResearchRun(run.runId, identity)
  const cancelRun = useCancelEvidenceResearchRun(identity)
  const finishRun = useFinishEvidenceResearchRun(identity)
  const provideInput = useProvideEvidenceResearchInput(identity)
  const exportRun = useEvidenceResearchExport()
  const actionIdentityKey = JSON.stringify([identity.actorId, identity.tenantId, run.runId])
  const runDetailMatchesIdentity = Boolean(
    identity.ready &&
    runQuery.data?.id === run.runId &&
    runQuery.data.tenant_id === identity.tenantId
  )
  const [inputOperation, setInputOperation] = useState<PendingInputOperation | null>(null)
  const [inputObservation, setInputObservation] = useState<InputControlObservation | null>(null)
  const [inputDraft, setInputDraft] = useState<InputDraft | null>(null)
  const [pendingInputKey, setPendingInputKey] = useState<string | null>(null)
  const [pendingActionKey, setPendingActionKey] = useState<string | null>(null)
  const [pendingFinishKey, setPendingFinishKey] = useState<string | null>(null)
  const [finishOperation, setFinishOperation] = useState<PendingFinishOperation | null>(null)
  const [finishObservation, setFinishObservation] = useState<FinishControlObservation | null>(null)
  const [controlObservation, setControlObservation] = useState<{
    key: string
    response: typeof cancelRun.data | null
    outcomeUnknown: boolean
  } | null>(null)
  const [dismissal, setDismissal] = useState<{ key: string; dismissed: boolean } | null>(null)
  const persistedState = runDetailMatchesIdentity ? runQuery.data?.persisted_state : null
  const displayDetail = runDetailMatchesIdentity && runQuery.data
    ? persistedState ? { ...runQuery.data, ...persistedState } : runQuery.data
    : null
  const observedRun = observeRunCardView(run, displayDetail)
  const displayStand = (value: string | null | undefined) => value && Number.isFinite(Date.parse(value))
    ? formatDisplayStamp(null, value, undefined, { style: { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }, plain: true })
    : null
  const updatedStand = displayStand(displayDetail?.updated_at)
  const progressText = (
    text: string | null | undefined,
    key: string | null | undefined,
    params: Record<string, unknown> | null | undefined
  ) => {
    if (key && tRoot.has(key)) {
      const values: Record<string, ApiErrorParam> = {}
      for (const [name, value] of Object.entries(params ?? {})) {
        if (value === null || typeof value === 'string' || typeof value === 'boolean' ||
          (typeof value === 'number' && Number.isFinite(value))) values[name] = value
      }
      // ICU select names cannot contain dots; these are lifecycle enum values, not content.
      if (key === 'chat.research.progress.workPlannerStatus' && typeof values.status === 'string') {
        values.status = values.status.replace(/\./g, '_')
      }
      return tRoot(key, toTranslationValues(values))
    }
    return text?.trim() ? text : null
  }
  const currentProgress = persistedState ? persistedState.progress_label : runDetailMatchesIdentity
    ? progressText(runQuery.data?.progress_label, runQuery.data?.progress_label_key,
        runQuery.data?.progress_label_params)
    : null
  // The endpoint orders events chronologically. Project the current step, not an internal log.
  const currentEvent = runDetailMatchesIdentity
    ? runQuery.data?.events?.slice().reverse().find((event) => event.run_id === run.runId)
    : null
  const currentStep = currentEvent
    ? progressText(currentEvent.label, currentEvent.label_key, currentEvent.label_params)
    : null
  const currentStepStand = displayStand(currentEvent?.created_at)
  const sourceReview = observedRun.sourceReview
  const lifecycle = evidenceResearchLifecycle(displayDetail)
  const deliveryStatus = runCardDeliveryStatus(runQuery.data, lifecycle.delivery)
  const restricted = displayDetail?.content_restricted
  const coverageSummary = restricted ? null : runCardCoverageSummary(observedRun)
  const dossierCoverage = runDetailMatchesIdentity
    ? (toDossierView(runQuery.data)?.coverage ?? null)
    : null
  const completedDossier =
    runDetailMatchesIdentity &&
    (displayDetail?.status === 'completed' || displayDetail?.status === 'completed_with_warnings')
      ? toDossierView(displayDetail, { includeInterim: true })
      : null
  const visibleDossier = !restricted && runDetailMatchesIdentity
    ? completedDossier ?? toDossierView(displayDetail, { includeInterim: true })
    : null
  const statusKey =
    observedRun.statusKey && isStatusKey(observedRun.statusKey) ? observedRun.statusKey : null
  // Controls still follow the backend's control projection, not a display-only persisted row.
  const isTerminal = ['completed', 'completed_with_warnings', 'failed', 'cancelled']
    .includes(runQuery.data?.status ?? run.statusKey ?? '')
  const displayIsTerminal = ['completed', 'completed_with_warnings', 'failed', 'cancelled']
    .includes(observedRun.statusKey ?? '')
  const currentControlObservation =
    controlObservation?.key === actionIdentityKey ? controlObservation : null
  const localFinishObservation =
    finishObservation?.key === actionIdentityKey ? finishObservation : null
  const persistedFinishReceipt =
    runDetailMatchesIdentity &&
    runQuery.data?.control_receipt?.kind === 'finish_now' &&
    runQuery.data.control_receipt.state === 'applied' &&
    isSafeEvidenceResearchControlVersion(runQuery.data.control_receipt.expectedVersion) &&
    isSafeEvidenceResearchControlVersion(runQuery.data.control_receipt.acceptedVersion)
      ? runQuery.data.control_receipt
      : null
  const currentFinishObservation = persistedFinishReceipt
    ? {
        key: actionIdentityKey,
        kind: 'acknowledged' as const,
        receipt: persistedFinishReceipt,
      }
    : localFinishObservation
  const currentFinishOperation = finishOperation?.key === actionIdentityKey ? finishOperation : null
  const cancelResponse = currentControlObservation?.response ?? null
  const cancelPending = pendingActionKey === actionIdentityKey
  const finishPending = pendingFinishKey === actionIdentityKey
  const controlVersion = runQuery.data?.control_version
  const controlVersionAvailable = isSafeEvidenceResearchControlVersion(controlVersion)
  const inputDetailMatchesIdentity = runDetailMatchesIdentity
  const activeInputRequest =
    inputDetailMatchesIdentity &&
    runQuery.data?.status === 'waiting_for_user' &&
    isEvidenceResearchInputRequest(runQuery.data.input_request)
      ? runQuery.data.input_request
      : null
  const inputRequestUnavailable = Boolean(
    inputDetailMatchesIdentity &&
    runQuery.data?.status === 'waiting_for_user' &&
    !activeInputRequest
  )
  const inputIdentityKey = activeInputRequest
    ? JSON.stringify([
        identity.actorId,
        identity.tenantId,
        run.runId,
        activeInputRequest.request_id,
      ])
    : null
  const currentInputOperation =
    inputIdentityKey && inputOperation?.key === inputIdentityKey ? inputOperation : null
  const currentInputObservation =
    inputIdentityKey && inputObservation?.key === inputIdentityKey ? inputObservation : null
  const currentInputDraft =
    inputIdentityKey && inputDraft?.key === inputIdentityKey ? inputDraft.text : ''
  const inputPending = pendingInputKey === inputIdentityKey
  const inputBlockedOnStaleVersion = Boolean(
    activeInputRequest &&
    currentInputObservation?.kind === 'stale' &&
    currentInputObservation.expectedVersion === controlVersion &&
    currentInputObservation.inputRequestId === activeInputRequest.request_id
  )
  const inputRequestAcknowledged = currentInputObservation?.kind === 'acknowledged'
  const inputValue =
    currentInputObservation?.kind === 'unknown' && currentInputOperation
      ? currentInputOperation.text
      : currentInputDraft
  const canSubmitInput = Boolean(
    identity.ready &&
    activeInputRequest &&
    controlVersionAvailable &&
    !inputBlockedOnStaleVersion &&
    inputValue.trim().length > 0 &&
    inputValue.length <= 4_000 &&
    !inputPending &&
    !provideInput.isPending &&
    !inputRequestAcknowledged
  )
  const inputLabelId = useId()
  const inputQuestionId = `${inputLabelId}-question`
  const finishBlockedOnStaleVersion =
    currentFinishObservation?.kind === 'stale' &&
    controlVersion === currentFinishObservation.expectedVersion
  const finishAlreadyAcknowledgedAtCurrentVersion =
    currentFinishObservation?.kind === 'acknowledged' &&
    controlVersion === currentFinishObservation.receipt.acceptedVersion
  const canOfferFinish =
    identity.ready &&
    (Boolean(currentFinishOperation && currentFinishObservation?.kind === 'unknown') ||
      (!isTerminal &&
        controlVersionAvailable &&
        !finishBlockedOnStaleVersion &&
        !finishAlreadyAcknowledgedAtCurrentVersion))

  useEffect(() => {
    if (!identity.ready || !identity.actorId || !identity.tenantId) {
      setDismissal(null)
      return
    }
    const { actorId, tenantId } = identity
    const sync = () => setDismissal({
      key: actionIdentityKey,
      dismissed: researchRunIsDismissed(actorId, tenantId, run.runId),
    })
    sync()
    window.addEventListener(RESEARCH_RUN_DISMISSED_EVENT, sync)
    window.addEventListener('storage', sync)
    return () => {
      window.removeEventListener(RESEARCH_RUN_DISMISSED_EVENT, sync)
      window.removeEventListener('storage', sync)
    }
  }, [actionIdentityKey, identity.actorId, identity.ready, identity.tenantId, run.runId])

  const dismiss = () => {
    if (identity.actorId && identity.tenantId) {
      dismissResearchRun(identity.actorId, identity.tenantId, run.runId)
    }
    setDismissal({ key: actionIdentityKey, dismissed: true })
  }

  const resultSources = visibleDossier ? toDossierSourceViews(runQuery.data) : []
  const openSource = (source: ChatSourceView) => {
    onOpenRun?.(run.runId)
    onOpenSource?.(source)
  }

  const translatedStatus = (value: string | null) => {
    if (value && isStatusKey(value)) {
      return (
        <StatusBadge
          status={value}
          size="xs"
          translate={(translationKey) => tRoot(translationKey)}
        />
      )
    }
    return <span>{t('run.stateNotObserved')}</span>
  }

  if (dismissal?.key !== actionIdentityKey || dismissal.dismissed) return null

  return (
    <section
      className={styles.root}
      aria-label={t('run.label')}
      data-run-status={statusKey}
      data-sara-chat-run={run.runId}
      tabIndex={-1}
    >
      <header className={styles.header}>
        <div className={styles.body}>{restricted || persistedState ? translatedStatus(statusKey)
          : completedDossier ? t('run.completed') : displayIsTerminal ? t('run.incomplete') : body}</div>
        {!isTerminal && identity.ready && statusKey ? (
          <>
            <span aria-hidden="true">·</span>
            <Button
              variant="ghost"
              appearance="link"
              tone="accent"
              size="md"
              flush
              disabled={cancelPending}
              onClick={() => {
                setPendingActionKey(actionIdentityKey)
                cancelRun.mutate(
                  { runId: run.runId },
                  {
                    onSuccess: (response) => {
                      setPendingActionKey((current) =>
                        current === actionIdentityKey ? null : current
                      )
                      setControlObservation({
                        key: actionIdentityKey,
                        response:
                          response.id === run.runId && response.tenant_id === identity.tenantId
                            ? response
                            : null,
                        outcomeUnknown:
                          response.id !== run.runId || response.tenant_id !== identity.tenantId,
                      })
                    },
                    onError: () => {
                      setPendingActionKey((current) =>
                        current === actionIdentityKey ? null : current
                      )
                      setControlObservation({
                        key: actionIdentityKey,
                        response: null,
                        outcomeUnknown: true,
                      })
                    },
                  }
                )
              }}
            >
              {cancelPending ? t('run.control.cancelPending') : t('run.cancel')}
            </Button>
          </>
        ) : null}
        <Button
          variant="ghost"
          size="md"
          iconOnly
          icon="action.close"
          aria-label={t('run.dismiss')}
          onClick={dismiss}
        />
      </header>

      {restricted ? (
        <>
          <Alert description={t('run.restricted')} />
          {displayDetail?.source_count != null ? (
            <p className={styles.counts}>{t('run.completedResult', { sources: displayDetail.source_count })}</p>
          ) : null}
        </>
      ) : null}

      {updatedStand ? (
        <p className={styles.counts} data-research-stand="">
          {t('run.updatedStand', { at: updatedStand })}
        </p>
      ) : null}

      {currentProgress ? (
        <p className={styles.progressText} role="status" aria-live="polite"
          aria-atomic="true" data-research-progress="">
          {currentProgress}
        </p>
      ) : null}

      {sourceReview ? (
        <section
          className={styles.state}
          aria-label={t('run.sourceReview.label')}
          data-research-source-review=""
        >
          {(['threads', 'mails', 'attachments'] as const).map((kind) => {
            const bucket = sourceReview[kind]
            const count = (value: number | null) => value ?? t('run.sourceReview.unknown')
            return (
              <p key={kind} className={styles.counts} data-source-review-kind={kind}>
                {t(bucket.reviewed !== null && bucket.discovered !== null
                  ? 'run.sourceReview.readRow' : 'run.sourceReview.row', {
                  kind: t(`run.sourceReview.${kind}`),
                  discovered: count(bucket.discovered),
                  reviewed: count(bucket.reviewed),
                  pending: count(bucket.pending),
                  unavailable: count(bucket.unavailable),
                })}
              </p>
            )
          })}
          <p className={styles.counts} data-source-review-total="">
            {t(sourceReview.total_scope_known === true
              ? 'run.sourceReview.totalKnown'
              : 'run.sourceReview.totalUnknown')}
          </p>
        </section>
      ) : null}

      {currentStep && currentStep !== currentProgress ? (
        <p className={styles.progressText} data-research-step="">
          <span className={styles.stateLabel}>{t('run.currentStep')}</span>{' '}
          {currentStepStand ? <time dateTime={currentEvent!.created_at}>{currentStepStand} · </time> : null}
          {currentStep}
        </p>
      ) : null}

      {visibleDossier ? (
        <details data-research-sources="" data-research-interim={!completedDossier || undefined}
          open={!completedDossier}>
          <summary className={styles.open}>
            {visibleDossier.report ? t(`run.reportKind.${visibleDossier.report.kind}`) : completedDossier
              ? t('run.completedResult', { sources: visibleDossier.coverage.sourceCount })
              : t('run.interimResult')}
          </summary>
          <Dossier
            dossier={visibleDossier}
            compactTitle
            interim={!completedDossier}
            onOpenSource={(ref) => {
              const source = resultSources.find((entry) => entry.id === ref.sourceId)
              if (source) openSource(source)
            }}
            onRetryGaps={null}
            onExportPdf={completedDossier && dossierExportAvailable(runQuery.data)
              ? () => exportRun.mutate({ runId: run.runId, format: 'pdf' }) : null}
            onExportMarkdown={completedDossier && dossierExportAvailable(runQuery.data)
              ? () => exportRun.mutate({ runId: run.runId, format: 'markdown' }) : null}
          />
          {resultSources.length > 0 ? (
            <ul className={styles.sourceList}>
              {resultSources.map((source) => (
                <li key={source.id}>
                  <ListRow divider="none" onClick={() => openSource(source)}>
                    <span>
                      <span>#{source.ordinal}</span> {source.title}
                    </span>
                  </ListRow>
                </li>
              ))}
            </ul>
          ) : null}
        </details>
      ) : null}

      <details>
        <summary className={styles.open}>{t('run.details')}</summary>
        <div className={styles.states}>
        <section
          className={styles.state}
          aria-label={t('run.research.label')}
          data-run-state="research"
        >
          <h3 className={styles.stateLabel}>{t('run.research.label')}</h3>
          <span className={styles.status} data-running={statusKey === 'running'}>
            {translatedStatus(statusKey)}
          </span>
        </section>

        <section
          className={styles.state}
          aria-label={t('run.control.label')}
          data-run-state="control"
        >
          <h3 className={styles.stateLabel}>{t('run.control.label')}</h3>
          <p className={styles.operationId}>
            <span>{t('run.control.operationIdLabel')}</span>
            <code>{run.runId}</code>
          </p>
          {cancelResponse ? (
            <p className={styles.stateValue} data-control-status="observed">
              {t('run.control.responseObserved')}{' '}
              {translatedStatus(
                cancelResponse.status === 'waiting_for_user' ? 'needs_input' : cancelResponse.status
              )}
            </p>
          ) : currentControlObservation?.outcomeUnknown ? (
            <p className={styles.stateValue} data-control-status="unknown">
              {t('run.control.outcomeUnknown')}
            </p>
          ) : currentFinishObservation ? null : (
            <p className={styles.stateValue} data-control-status="not_observed">
              {t('run.control.notObserved')}
            </p>
          )}
          {currentFinishObservation?.kind === 'acknowledged' ? (
            <p className={styles.stateValue} data-control-status="finish_acknowledged">
              {t('run.control.finishAcknowledged')}
            </p>
          ) : currentFinishObservation?.kind === 'unknown' ? (
            <p className={styles.stateValue} data-control-status="finish_unknown">
              {t('run.control.finishUnknown')}
            </p>
          ) : currentFinishObservation?.kind === 'stale' ? (
            <p className={styles.stateValue} data-control-status="finish_stale">
              {t('run.control.finishStale')}
            </p>
          ) : currentFinishObservation?.kind === 'rejected' ? (
            <p className={styles.stateValue} data-control-status="finish_rejected">
              {t('run.control.finishRejected')}
            </p>
          ) : null}
          {inputRequestUnavailable ? (
            <p className={styles.stateValue} data-input-status="unavailable" role="status">
              {t('run.control.inputUnavailable')}
            </p>
          ) : null}
          {activeInputRequest ? (
            <form
              className={styles.inputForm}
              aria-label={t('run.control.inputFormLabel')}
              data-input-request={activeInputRequest.request_id}
              onSubmit={(event) => {
                event.preventDefault()
                if (
                  !inputIdentityKey ||
                  !activeInputRequest ||
                  !controlVersionAvailable ||
                  !canSubmitInput
                ) {
                  return
                }
                const operation =
                  currentInputOperation && currentInputObservation?.kind === 'unknown'
                    ? currentInputOperation
                    : {
                        key: inputIdentityKey,
                        runId: run.runId,
                        requestKey: createInputRequestKey(),
                        expectedVersion: controlVersion as number,
                        inputRequestId: activeInputRequest.request_id,
                        text: inputValue,
                      }
                setInputOperation(operation)
                setInputObservation(null)
                setPendingInputKey(inputIdentityKey)
                provideInput.mutate(
                  {
                    runId: operation.runId,
                    requestKey: operation.requestKey,
                    expectedVersion: operation.expectedVersion,
                    inputRequestId: operation.inputRequestId,
                    text: operation.text,
                  },
                  {
                    onSuccess: (response) => {
                      setPendingInputKey((current) =>
                        current === inputIdentityKey ? null : current
                      )
                      setInputOperation((current) =>
                        current?.requestKey === operation.requestKey ? null : current
                      )
                      setInputDraft((current) =>
                        current?.key === inputIdentityKey ? null : current
                      )
                      setInputObservation({
                        key: inputIdentityKey,
                        kind: 'acknowledged',
                        receipt: response.control_receipt,
                      })
                    },
                    onError: (error) => {
                      setPendingInputKey((current) =>
                        current === inputIdentityKey ? null : current
                      )
                      if (isInputRequestConflict(error)) {
                        setInputOperation((current) =>
                          current?.requestKey === operation.requestKey ? null : current
                        )
                        setInputObservation({
                          key: inputIdentityKey,
                          kind: 'stale',
                          expectedVersion: operation.expectedVersion,
                          inputRequestId: operation.inputRequestId,
                        })
                      } else if (inputOutcomeMayBeUnknown(error)) {
                        // Preserve the exact ask, version, answer, and key for a safe replay.
                        setInputObservation({ key: inputIdentityKey, kind: 'unknown' })
                      } else {
                        setInputOperation((current) =>
                          current?.requestKey === operation.requestKey ? null : current
                        )
                        setInputObservation({ key: inputIdentityKey, kind: 'rejected' })
                      }
                    },
                  }
                )
              }}
            >
              <p className={styles.inputQuestion} id={inputQuestionId}>
                {activeInputRequest.question}
              </p>
              {!controlVersionAvailable ? (
                <p
                  className={styles.stateValue}
                  data-input-status="version_unavailable"
                  role="status"
                >
                  {t('run.control.inputVersionUnavailable')}
                </p>
              ) : null}
              <label className={styles.inputLabel} htmlFor={inputLabelId}>
                {t('run.control.inputLabel')}
              </label>
              <Textarea
                id={inputLabelId}
                rows={4}
                size="sm"
                aria-describedby={inputQuestionId}
                maxLength={4_000}
                value={inputValue}
                disabled={
                  inputPending ||
                  provideInput.isPending ||
                  currentInputObservation?.kind === 'unknown'
                }
                onChange={(event) =>
                  setInputDraft({ key: inputIdentityKey ?? '', text: event.currentTarget.value })
                }
              />
              {currentInputObservation?.kind === 'unknown' ? (
                <p className={styles.stateValue} data-input-status="unknown" role="status">
                  {t('run.control.inputUnknown')}
                </p>
              ) : currentInputObservation?.kind === 'stale' ? (
                <p className={styles.stateValue} data-input-status="stale" role="status">
                  {t('run.control.inputStale')}
                </p>
              ) : currentInputObservation?.kind === 'rejected' ? (
                <p className={styles.stateValue} data-input-status="rejected" role="status">
                  {t('run.control.inputRejected')}
                </p>
              ) : null}
              <Button type="submit" variant="primary" size="sm" hitArea="always" disabled={!canSubmitInput}>
                {inputPending || provideInput.isPending
                  ? t('run.control.inputPending')
                  : currentInputObservation?.kind === 'unknown'
                    ? t('run.control.inputRetry')
                    : t('run.control.inputSubmit')}
              </Button>
            </form>
          ) : null}
          {canOfferFinish ? (
            <Button
              variant="secondary"
              size="sm"
              hitArea="always"
              disabled={finishPending || finishRun.isPending}
              onClick={() => {
                if (!controlVersionAvailable && currentFinishOperation === null) return
                const operation =
                  currentFinishOperation && currentFinishObservation?.kind === 'unknown'
                    ? currentFinishOperation
                    : {
                        key: actionIdentityKey,
                        runId: run.runId,
                        requestKey: createFinishRequestKey(),
                        expectedVersion: controlVersion as number,
                      }
                setFinishOperation(operation)
                setFinishObservation(null)
                setPendingFinishKey(actionIdentityKey)
                finishRun.mutate(
                  {
                    runId: operation.runId,
                    requestKey: operation.requestKey,
                    expectedVersion: operation.expectedVersion,
                  },
                  {
                    onSuccess: (response) => {
                      setPendingFinishKey((current) =>
                        current === actionIdentityKey ? null : current
                      )
                      setFinishOperation((current) =>
                        current?.requestKey === operation.requestKey ? null : current
                      )
                      setFinishObservation({
                        key: actionIdentityKey,
                        kind: 'acknowledged',
                        receipt: response.control_receipt,
                      })
                    },
                    onError: (error) => {
                      setPendingFinishKey((current) =>
                        current === actionIdentityKey ? null : current
                      )
                      if (isControlVersionConflict(error)) {
                        setFinishOperation((current) =>
                          current?.requestKey === operation.requestKey ? null : current
                        )
                        setFinishObservation({
                          key: actionIdentityKey,
                          kind: 'stale',
                          expectedVersion: operation.expectedVersion,
                        })
                      } else if (finishOutcomeMayBeUnknown(error)) {
                        // Keep this exact key and version; a retry must replay, not create a
                        // second finish command after an ambiguous transport outcome.
                        setFinishObservation({ key: actionIdentityKey, kind: 'unknown' })
                      } else {
                        setFinishOperation((current) =>
                          current?.requestKey === operation.requestKey ? null : current
                        )
                        setFinishObservation({ key: actionIdentityKey, kind: 'rejected' })
                      }
                    },
                  }
                )
              }}
            >
              {finishPending
                ? t('run.control.finishPending')
                : currentFinishObservation?.kind === 'unknown'
                  ? t('run.control.finishRetry')
                  : t('run.control.finish')}
            </Button>
          ) : null}
        </section>

        <section
          className={styles.state}
          aria-label={t('run.delivery.label')}
          data-run-state="delivery"
        >
          <h3 className={styles.stateLabel}>{t('run.delivery.label')}</h3>
          <p className={styles.stateValue} data-delivery-status={deliveryStatus}>
            {t(`run.delivery.${deliveryStatus}`)}
          </p>
        </section>
      {!isTerminal && observedRun.progressPercent !== null ? (
        <Progress
          value={observedRun.progressPercent}
          label={t('run.progressLabel')}
          statusText={t('run.progressStatus', { percent: observedRun.progressPercent })}
          size="sm"
        />
      ) : null}

      {!isTerminal && coverageSummary ? (
        <p className={styles.counts}>
          {coverageSummary.kind === 'pending'
            ? coverageSummary.sourceCount && coverageSummary.sourceCount > 0
              ? t('run.sourcesPending', { sources: coverageSummary.sourceCount })
              : t('run.coveragePending')
            : coverageSummary.kind === 'no_sources'
              ? t('run.noSources')
              : coverageSummary.kind === 'partial'
                ? dossierCoverage?.status === 'partial'
                  ? t('dossier.coverage.partial', {
                      sources: dossierCoverage.sourceCount,
                      gaps: dossierCoverage.gapCount,
                    })
                  : null
                : coverageSummary.kind === 'sources_only'
                  ? t('run.sourcesCoverageUnknown', { sources: coverageSummary.sourceCount })
                  : t('run.counts', {
                      sources: coverageSummary.sourceCount,
                      gaps: coverageSummary.gapCount,
                    })}
        </p>
      ) : null}

        </div>
      </details>


    </section>
  )
}
