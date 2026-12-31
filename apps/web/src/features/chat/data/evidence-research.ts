'use client'

/**
 * Query bindings for the evidence-research run behind the dossier card.
 *
 * `lib/chat-queries.ts` is the preserved transport and stays read-only (D-5), so it carries the
 * request functions but no hooks for them. These are those hooks, and they are the only reason this
 * module exists: no request is issued here, the transport function is called, and the cache key
 * comes from the feature's own key factory so a run read from two turns is read once.
 */

import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'

import {
  cancelEvidenceResearchRun,
  createEvidenceResearchExport,
  finishEvidenceResearchRun,
  getEvidenceResearchRun,
  isSafeEvidenceResearchControlVersion,
  provideEvidenceResearchInput,
  type EvidenceResearchExportResult,
  type EvidenceResearchFinishNowResult,
  type EvidenceResearchProvideInputResult,
  type EvidenceResearchRunDetail,
} from '@/lib/chat-queries'

import { chatScreenQueryKeys } from '../model/query-keys'

/** A live run and a bounded terminal delivery grace are observable without hammering Core. */
export const RUN_POLL_INTERVAL_MS = 2_000
export const TERMINAL_DELIVERY_GRACE_OBSERVATIONS = 30

/** Client-cache partition only. Core continues to derive tenant and actor authority from auth. */
export interface EvidenceResearchIdentity {
  tenantId: string | null
  actorId: string | null
  ready: boolean
}

const TERMINAL_RUN_STATUSES = new Set<EvidenceResearchRunDetail['status']>([
  'completed',
  'completed_with_warnings',
  'failed',
  'cancelled',
])

export function evidenceResearchRunIsTerminal(
  run: EvidenceResearchRunDetail | null | undefined
): boolean {
  return Boolean(run && TERMINAL_RUN_STATUSES.has(run.persisted_state?.status ?? run.status))
}

export function evidenceResearchRunRefetchInterval(
  run: EvidenceResearchRunDetail | null | undefined,
  terminalDeliveryObservationCount = 0
): number | false {
  if (!evidenceResearchRunIsTerminal(run)) return RUN_POLL_INTERVAL_MS
  return evidenceResearchRunHasDeliveryPending(run) &&
    terminalDeliveryObservationCount < TERMINAL_DELIVERY_GRACE_OBSERVATIONS
    ? RUN_POLL_INTERVAL_MS
    : false
}

function hasBackendId(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function evidenceResearchIdentityIsReady(identity: EvidenceResearchIdentity): boolean {
  return identity.ready && hasBackendId(identity.tenantId) && hasBackendId(identity.actorId)
}

export function evidenceResearchRunHasDeliveryPending(
  run: EvidenceResearchRunDetail | null | undefined
): boolean {
  const status = run?.persisted_state?.status ?? run?.status
  return Boolean(
    run &&
    (status === 'completed' || status === 'completed_with_warnings') &&
    hasBackendId(run.thread_id) &&
    hasBackendId(run.handoff_message_id) &&
    !hasBackendId(run.final_message_id)
  )
}

export function evidenceResearchRunRefetchOnWindowFocus(
  run: EvidenceResearchRunDetail | null | undefined
): boolean {
  return !evidenceResearchRunIsTerminal(run) || evidenceResearchRunHasDeliveryPending(run)
}

export function evidenceResearchRunStaleTime(
  run: EvidenceResearchRunDetail | null | undefined
): number {
  return evidenceResearchRunIsTerminal(run) && !evidenceResearchRunHasDeliveryPending(run)
    ? Infinity
    : 0
}

/**
 * Keeps a newer receipt already written by a control POST when an older in-flight GET completes.
 * All ordinary run fields still come from the GET; this only prevents its missing/older receipt
 * projection from erasing an acknowledgement in the same run and tenant cache partition.
 */
export function preserveNewestEvidenceResearchControlReceipt(
  fetched: EvidenceResearchRunDetail,
  cached: EvidenceResearchRunDetail | undefined
): EvidenceResearchRunDetail {
  if (
    !cached ||
    fetched.id !== cached.id ||
    fetched.tenant_id !== cached.tenant_id ||
    !cached.control_receipt ||
    !isSafeEvidenceResearchControlVersion(cached.control_receipt.acceptedVersion)
  ) {
    return fetched
  }

  const fetchedReceipt = fetched.control_receipt
  if (
    fetchedReceipt &&
    isSafeEvidenceResearchControlVersion(fetchedReceipt.acceptedVersion) &&
    fetchedReceipt.acceptedVersion > cached.control_receipt.acceptedVersion
  ) {
    return fetched
  }

  return { ...fetched, control_receipt: cached.control_receipt }
}

export interface EvidenceResearchDeliveryObservationState {
  runId: string | null
  lastDataUpdatedAt: number
  terminalDeliveryObservationCount: number
  finalDeliveryInvalidated: boolean
  terminalFailureInvalidated: boolean
}

export interface EvidenceResearchDeliveryObservation {
  refetchInterval: number | false
  invalidateMessagesQuery: {
    queryKey: readonly unknown[]
    exact: true
  } | null
}

export function createEvidenceResearchDeliveryObservationState(): EvidenceResearchDeliveryObservationState {
  return {
    runId: null,
    lastDataUpdatedAt: 0,
    terminalDeliveryObservationCount: 0,
    finalDeliveryInvalidated: false,
    terminalFailureInvalidated: false,
  }
}

const deliveryObservationStateByClient = new WeakMap<
  QueryClient,
  Map<string, EvidenceResearchDeliveryObservationState>
>()

function deliveryObservationStateForRun(
  queryClient: QueryClient,
  identity: EvidenceResearchIdentity,
  runId: string
): EvidenceResearchDeliveryObservationState {
  let statesByRunId = deliveryObservationStateByClient.get(queryClient)
  if (!statesByRunId) {
    statesByRunId = new Map()
    deliveryObservationStateByClient.set(queryClient, statesByRunId)
  }
  const identityBoundRunKey = JSON.stringify([identity.tenantId, identity.actorId, runId])
  const existing = statesByRunId.get(identityBoundRunKey)
  if (existing) return existing
  const created = createEvidenceResearchDeliveryObservationState()
  created.runId = runId
  statesByRunId.set(identityBoundRunKey, created)
  return created
}

export function evidenceResearchMessagesInvalidation(threadId: string) {
  return {
    queryKey: chatScreenQueryKeys.messages(threadId),
    exact: true as const,
  }
}

/**
 * Observes successful run reads, not option callback evaluations. React Query may reevaluate an
 * interval callback several times for one cache value, so `(run.id, dataUpdatedAt)` is the fence
 * that keeps one successful response equal to one grace observation.
 */
export function observeEvidenceResearchDelivery(
  run: EvidenceResearchRunDetail | null | undefined,
  dataUpdatedAt: number,
  state: EvidenceResearchDeliveryObservationState
): EvidenceResearchDeliveryObservation {
  if (run && state.runId !== run.id) {
    Object.assign(state, createEvidenceResearchDeliveryObservationState(), { runId: run.id })
  }

  let invalidateMessagesQuery: EvidenceResearchDeliveryObservation['invalidateMessagesQuery'] = null
  const isNewSuccessfulObservation = Boolean(
    run && dataUpdatedAt > 0 && state.lastDataUpdatedAt !== dataUpdatedAt
  )
  if (run && isNewSuccessfulObservation) {
    state.lastDataUpdatedAt = dataUpdatedAt
    const threadId = hasBackendId(run.thread_id) ? run.thread_id : null

    if (evidenceResearchRunHasDeliveryPending(run)) {
      state.terminalDeliveryObservationCount = Math.min(
        state.terminalDeliveryObservationCount + 1,
        TERMINAL_DELIVERY_GRACE_OBSERVATIONS
      )
      invalidateMessagesQuery = threadId ? evidenceResearchMessagesInvalidation(threadId) : null
    } else if (threadId && hasBackendId(run.final_message_id) && !state.finalDeliveryInvalidated) {
      state.finalDeliveryInvalidated = true
      invalidateMessagesQuery = evidenceResearchMessagesInvalidation(threadId)
    } else if (
      threadId &&
      ['failed', 'cancelled'].includes(run.persisted_state?.status ?? run.status) &&
      !state.terminalFailureInvalidated
    ) {
      state.terminalFailureInvalidated = true
      invalidateMessagesQuery = evidenceResearchMessagesInvalidation(threadId)
    }
  }

  return {
    refetchInterval: evidenceResearchRunRefetchInterval(
      run,
      state.terminalDeliveryObservationCount
    ),
    invalidateMessagesQuery,
  }
}

/**
 * Reads one evidence-research run. No request or cached data is exposed until both the authenticated
 * actor and active tenant are resolved; old in-flight reads remain in their original cache partition.
 */
export function useEvidenceResearchRun(runId: string | null, identity: EvidenceResearchIdentity) {
  const queryClient = useQueryClient()
  const identityReady = evidenceResearchIdentityIsReady(identity)
  const readableRunId = hasBackendId(runId) ? runId : null
  const cacheTenantId = identityReady ? identity.tenantId : null
  const cacheActorId = identityReady ? identity.actorId : null
  const queryKey = chatScreenQueryKeys.evidenceResearchRun(
    cacheTenantId,
    cacheActorId,
    readableRunId ?? ''
  )
  const observationState =
    identityReady && readableRunId
      ? deliveryObservationStateForRun(queryClient, identity, readableRunId)
      : null

  const query = useQuery({
    queryKey,
    queryFn: async () => {
      const fetched = await getEvidenceResearchRun(readableRunId ?? '')
      const cached = queryClient.getQueryData<EvidenceResearchRunDetail>(queryKey)
      return preserveNewestEvidenceResearchControlReceipt(fetched, cached)
    },
    enabled: identityReady && Boolean(readableRunId),
    staleTime: (query) => evidenceResearchRunStaleTime(query.state.data),
    refetchInterval: (query) => {
      if (!observationState) return evidenceResearchRunRefetchInterval(query.state.data)
      const observation = observeEvidenceResearchDelivery(
        query.state.data,
        query.state.dataUpdatedAt,
        observationState
      )
      if (observation.invalidateMessagesQuery) {
        void queryClient.invalidateQueries(observation.invalidateMessagesQuery)
      }
      return observation.refetchInterval
    },
    refetchIntervalInBackground: false,
    refetchOnWindowFocus: (query) => evidenceResearchRunRefetchOnWindowFocus(query.state.data),
  })

  return identityReady && readableRunId ? query : { ...query, data: undefined }
}

export interface CancelEvidenceResearchRunVariables {
  runId: string
}

interface CancelEvidenceResearchRunContext {
  identity: EvidenceResearchIdentity
}

function assertActionResponseMatchesRun(
  detail: EvidenceResearchRunDetail,
  runId: string,
  identity: EvidenceResearchIdentity
): void {
  if (detail.id !== runId || detail.tenant_id !== identity.tenantId) {
    throw new Error('Evidence research action response did not match the requested run.')
  }
}

/** Cancels one exact run and reconciles its identity-bound detail after any outcome. */
export function useCancelEvidenceResearchRun(identity: EvidenceResearchIdentity) {
  const queryClient = useQueryClient()

  return useMutation<
    EvidenceResearchRunDetail,
    Error,
    CancelEvidenceResearchRunVariables,
    CancelEvidenceResearchRunContext
  >({
    mutationFn: async ({ runId }) => {
      if (!evidenceResearchIdentityIsReady(identity)) {
        throw new Error('Evidence research identity is not ready.')
      }
      const detail = await cancelEvidenceResearchRun(runId)
      assertActionResponseMatchesRun(detail, runId, identity)
      return detail
    },
    onMutate: () => ({ identity: { ...identity } }),
    onSuccess: (detail, { runId }, context) => {
      const scope = context.identity
      if (!evidenceResearchIdentityIsReady(scope)) return
      queryClient.setQueryData(
        chatScreenQueryKeys.evidenceResearchRun(scope.tenantId, scope.actorId, runId),
        detail
      )
    },
    onSettled: (_detail, _error, { runId }, context) => {
      const scope = context?.identity
      if (!scope || !evidenceResearchIdentityIsReady(scope)) return
      return queryClient.invalidateQueries({
        queryKey: chatScreenQueryKeys.evidenceResearchRun(scope.tenantId, scope.actorId, runId),
        exact: true,
      })
    },
  })
}

export interface FinishEvidenceResearchRunVariables {
  runId: string
  requestKey: string
  expectedVersion: number
}

interface FinishEvidenceResearchRunContext {
  identity: EvidenceResearchIdentity
}

/**
 * Finishes one exact run through the persisted control protocol. The identity is only a cache
 * partition; Core derives tenant and actor authority from the authenticated request.
 */
export function useFinishEvidenceResearchRun(identity: EvidenceResearchIdentity) {
  const queryClient = useQueryClient()

  return useMutation<
    EvidenceResearchFinishNowResult,
    Error,
    FinishEvidenceResearchRunVariables,
    FinishEvidenceResearchRunContext
  >({
    retry: false,
    mutationFn: async ({ runId, requestKey, expectedVersion }) => {
      if (!evidenceResearchIdentityIsReady(identity)) {
        throw new Error('Evidence research identity is not ready.')
      }
      if (!requestKey.trim() || !isSafeEvidenceResearchControlVersion(expectedVersion)) {
        throw new Error('Evidence research control request is not valid.')
      }
      const result = await finishEvidenceResearchRun({ runId, requestKey, expectedVersion })
      assertActionResponseMatchesRun(result, runId, identity)
      return result
    },
    onMutate: () => ({ identity: { ...identity } }),
    onSuccess: (result, { runId }, context) => {
      const scope = context.identity
      if (!evidenceResearchIdentityIsReady(scope)) return
      queryClient.setQueryData(
        chatScreenQueryKeys.evidenceResearchRun(scope.tenantId, scope.actorId, runId),
        result
      )
    },
    onSettled: (_result, _error, { runId }, context) => {
      const scope = context?.identity
      if (!scope || !evidenceResearchIdentityIsReady(scope)) return
      return queryClient.invalidateQueries({
        queryKey: chatScreenQueryKeys.evidenceResearchRun(scope.tenantId, scope.actorId, runId),
        exact: true,
      })
    },
  })
}

export interface ProvideEvidenceResearchInputVariables {
  runId: string
  requestKey: string
  expectedVersion: number
  inputRequestId: string
  text: string
}

interface ProvideEvidenceResearchInputContext {
  identity: EvidenceResearchIdentity
}

/** Answers one exact current ask and reconciles only the initiating identity's run cache. */
export function useProvideEvidenceResearchInput(identity: EvidenceResearchIdentity) {
  const queryClient = useQueryClient()

  return useMutation<
    EvidenceResearchProvideInputResult,
    Error,
    ProvideEvidenceResearchInputVariables,
    ProvideEvidenceResearchInputContext
  >({
    retry: false,
    mutationFn: async ({ runId, requestKey, expectedVersion, inputRequestId, text }) => {
      if (!evidenceResearchIdentityIsReady(identity)) {
        throw new Error('Evidence research identity is not ready.')
      }
      if (
        !requestKey.trim() ||
        !inputRequestId.trim() ||
        !text.trim() ||
        text.length > 4_000 ||
        !isSafeEvidenceResearchControlVersion(expectedVersion)
      ) {
        throw new Error('Evidence research input response is not valid.')
      }
      const result = await provideEvidenceResearchInput({
        runId,
        requestKey,
        expectedVersion,
        inputRequestId,
        text,
      })
      assertActionResponseMatchesRun(result, runId, identity)
      return result
    },
    onMutate: () => ({ identity: { ...identity } }),
    onSuccess: (result, { runId }, context) => {
      const scope = context.identity
      if (!evidenceResearchIdentityIsReady(scope)) return
      queryClient.setQueryData(
        chatScreenQueryKeys.evidenceResearchRun(scope.tenantId, scope.actorId, runId),
        result
      )
    },
    onSettled: (_result, _error, { runId }, context) => {
      const scope = context?.identity
      if (!scope || !evidenceResearchIdentityIsReady(scope)) return
      return queryClient.invalidateQueries({
        queryKey: chatScreenQueryKeys.evidenceResearchRun(scope.tenantId, scope.actorId, runId),
        exact: true,
      })
    },
  })
}

export type EvidenceResearchExportFormat = 'markdown' | 'pdf'

export interface EvidenceResearchExportVariables {
  runId: string
  format: EvidenceResearchExportFormat
}

/** Exports one run as a note or a PDF. One format per request, one affordance per format. */
export function useEvidenceResearchExport() {
  return useMutation<EvidenceResearchExportResult, Error, EvidenceResearchExportVariables>({
    mutationFn: ({ runId, format }) => createEvidenceResearchExport(runId, [format]),
  })
}
