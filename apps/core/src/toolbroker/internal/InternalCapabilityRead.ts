/* ---------------------------------------------------------------------------
 * Internal capability read — Broker lifecycle for a capability we own.
 *
 * This is the same durable sequence the provider path runs — rollout gate,
 * capability-graph pin, run row, session linkage, cancellation, progress,
 * terminal transition, session enrichment — with the provider request replaced
 * by a `ToolBrokerInternalCapabilityExecutor`. The ordering is the contract
 * CHAT-010 rests on and is asserted as an ordered collaborator log in
 * ToolBrokerService.internal-read.test.ts.
 *
 * It lives here rather than on `ToolBrokerService` because it changes for
 * different reasons than provider-adapter resolution does: adding an internal
 * capability, or changing how one is pinned and projected, must not require
 * editing the largest file in the subsystem. `ToolBrokerService` keeps
 * ownership of the durable machinery and passes it in explicitly below, so the
 * dependencies of an internal read are enumerated rather than implied by
 * `this`.
 *
 * Two steps of the provider path are absent, because the ARTIFACT does not
 * exist rather than because it was skipped:
 *   - no adapter-manifest pin: `snapshot.adapter_manifests` is built only from
 *     provider adapters (`CapabilityGraphService.ts:477-484`) and never holds a
 *     `sara.*` entry, so the capability card in `input_versions` is the pin;
 *   - no provider execution snapshot: `ToolBrokerExecutionSnapshotV2` requires
 *     a connection, a resource and an HTTP request. Internal reads may still
 *     attach a narrow immutable source-authorization descriptor; it authorizes
 *     reopening and does not pretend a provider request existed.
 * ------------------------------------------------------------------------- */

import { randomUUID } from 'node:crypto'
import { withDatabaseConnectionScope } from '../../config/database-connection-scope'
import { collectBrokerEmailReadTimings, markStepTiming, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'

import { getRuntimeBuildMetadata } from '../../services/RuntimeInstanceHeartbeatService'
import { hashCapabilityGraphValue } from '../capabilities/CapabilityGraphContracts'
import type { CapabilityGraphSnapshotService, InternalReadPin } from '../capabilities/CapabilityGraphSnapshotService'
import {
  toolBrokerRolloutUnavailableReason,
  toToolBrokerRolloutPolicyEvidence,
  type ToolBrokerRolloutService,
} from '../rollout/ToolBrokerRolloutService'
import {
  normalizeToolBrokerError,
  replayStoredToolBrokerError,
  ToolBrokerError,
} from '../errors/ToolBrokerError'
import type { BrokerRunAbortRegistry } from '../BrokerRunAbortRegistry'
import { freshReceiptKeys, toolBrokerRereadNotice } from '../ToolBrokerFreshReplay'
import { parseToolBrokerSourceSetAuthorization } from '../ToolBrokerStoredSourceAuthorization'
import {
  resolveToolBrokerServerRunLineage,
  type ToolBrokerAgentRunProvenance,
  type ToolBrokerRunService,
} from '../ToolBrokerRunService'
import {
  REUSABLE_SESSION_STATUSES,
  type ToolBrokerSessionService,
} from '../ToolBrokerSessionService'
import type { ToolBrokerExecutionSnapshotV2 } from '../replay/HistoricalReplayContracts'
// Type-only, so this is erased at runtime: the single runtime edge is
// ToolBrokerService -> this module, not a cycle.
import type { ExecuteToolBrokerReadInput, ExecuteToolBrokerReadOutput } from '../ToolBrokerService'
import type { ToolBrokerIntent } from '../types'
import {
  buildInternalReadResult,
  internalIdempotencyKey,
  SARA_INTERNAL_PROVIDER,
  TOOL_BROKER_INTERNAL_NORMALIZED_SCHEMA,
  WORKSPACE_READ_CAPABILITY_ID,
  WORKSPACE_READ_CAPABILITY_VERSION,
  type ToolBrokerInternalCapabilityExecutor,
  type ToolBrokerInternalExecution,
  type ToolBrokerInternalExecutionInput,
} from './InternalCapabilityExecutors'

/** Numeric await boundaries distinguish concurrent work from the post-reader critical path. */
async function timeInternalReadAwait<T>(key: string, work: () => Promise<T>): Promise<T> {
  markStepTiming(`${key}_started_offset_ms`)
  try {
    return await timeStepAwait(key, work)
  } finally {
    markStepTiming(`${key}_finished_offset_ms`)
  }
}

/** Reuse H2 for a finite DB phase, never for a reader, provider or progress callback. */
function timeInternalReadDatabaseAwait<T>(key: string, work: () => Promise<T>): Promise<T> {
  return timeInternalReadAwait(key, () => withDatabaseConnectionScope(work))
}

/**
 * The calendar read mode, when the request has one.
 *
 * Calendar and contact always declare one; email declares it only to ask for a message's content,
 * and its other shapes are still selected from the answer contract. So the key can be present and
 * unset, which is not the same as absent and must not be echoed as the string "undefined".
 */
function workspaceReadModeOf(intent: ToolBrokerIntent): string | null {
  const workspace = intent.workspace
  if (!workspace || !('read_mode' in workspace)) return null
  return workspace.read_mode ?? null
}

/**
 * Persisted capability graphs are the user/disclosure projection. At a shadow
 * rollout that projection correctly says unavailable even though the
 * server-owned evaluator is allowed to execute. Treat only that exact
 * projection as role-relative; physical coverage/readiness failures retain
 * their distinct reason and remain fail-closed.
 */
function isShadowUserProjectionOnlyUnavailable(input: {
  executionRole: ExecuteToolBrokerReadInput['executionRole']
  effectiveRollout: Awaited<
    ReturnType<InternalCapabilityReadDependencies['rollout']['assertExecutionAllowed']>
  >
  unavailableReason: string | null
}): boolean {
  const { effectiveRollout } = input
  if (
    input.executionRole !== 'shadow' ||
    effectiveRollout.managed !== true ||
    effectiveRollout.stage !== 'shadow' ||
    effectiveRollout.execution_allowed !== true ||
    effectiveRollout.emergency_disabled
  ) {
    return false
  }

  return (
    input.unavailableReason ===
    toolBrokerRolloutUnavailableReason({
      ...effectiveRollout,
      execution_allowed: false,
    })
  )
}

/**
 * The durable machinery an internal read borrows from `ToolBrokerService`.
 *
 * Deliberately the SAME objects and the same private helpers the provider path
 * uses — not a parallel implementation. If session semantics, run-row
 * transitions or cancellation change, both paths change together, which is the
 * property the ordered-log characterization is there to protect.
 */
export interface InternalCapabilityReadDependencies {
  rollout: Pick<ToolBrokerRolloutService, 'assertExecutionAllowed'>
  capabilityGraphs: Pick<CapabilityGraphSnapshotService, 'getCurrentSnapshot'> &
    Partial<Pick<CapabilityGraphSnapshotService, 'getSnapshotById' | 'getWorkspaceReadPin'>>
  /**
   * `createOrReplay` and not `create`, because this path needs the answer `create` throws away:
   * whether the insert or the conflict produced the row. See the guard below.
   */
  runs: Pick<ToolBrokerRunService, 'createOrReplay' | 'transition'> &
    Partial<Pick<ToolBrokerRunService, 'resolvePersistedResult'>> & {
      isCancellationRequested?: ToolBrokerRunService['isCancellationRequested']
    }
  sessions: Pick<ToolBrokerSessionService, 'markBrokerRunActive'> &
    Partial<Pick<ToolBrokerSessionService, 'getStatus'>>
  aborts: Pick<BrokerRunAbortRegistry, 'register' | 'release'>
  shouldCancel(input: ExecuteToolBrokerReadInput, runId: string): Promise<boolean>
  startDurableCancellationMonitor(input: { tenantId: string; runId: string; agentSessionRunId?: string | null }): () => void
  reportProgress(
    input: ExecuteToolBrokerReadInput,
    event: Parameters<ToolBrokerRunService['appendEvent']>[0],
    label: string
  ): Promise<void>
  /** Show a phase to a caller that watches. It stores nothing: the run row holds status, plan, times, metrics and coverage. */
  showPhase(input: ExecuteToolBrokerReadInput, runId: string, eventType: string, label: string): Promise<void>
  finalizeFailure(input: {
    tenantId: string
    runId: string
    cancelled: boolean
    payload: Record<string, unknown>
  }): Promise<void>
  releaseFailedSession(input: {
    input: ExecuteToolBrokerReadInput
    runId: string
    cancelled: boolean
    payload: Record<string, unknown>
  }): Promise<void>
  attachSessionResult(input: {
    input: ExecuteToolBrokerReadInput
    run: { id: string }
    adapter: { provider: string }
    intent: ToolBrokerIntent
    output: ExecuteToolBrokerReadOutput
    statePatch: Record<string, unknown>
    includeRecordRefs?: boolean
  }): Promise<void>
  /**
   * One read of the `agent_session_run` row, answering both questions the broker asks of it: the
   * snapshot's agent provenance and the run row's release provenance. They used to be two SELECTs
   * against the same row with two column lists.
   */
  loadAgentSessionRunFacts(
    tenantId: string,
    agentSessionRunId: string | null
  ): Promise<{
    agent_runtime: ToolBrokerExecutionSnapshotV2['agent_runtime']
    run_provenance: ToolBrokerAgentRunProvenance | null
  }>
  errorPayload(error: unknown): Record<string, unknown>
}

function storedSourceAuthorization(value: unknown): unknown {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return (value as Record<string, unknown>).source_authorization ?? null
}

export async function authorizeInternalSourceSet(input: {
  executor: ToolBrokerInternalCapabilityExecutor
  tenantId: string
  requestedBy: string | null
  intent: ToolBrokerIntent
  sourceAuthorization: unknown
}): Promise<boolean> {
  const authorize = input.executor.authorizeSourceAuthorization?.bind(input.executor)
  if (!authorize) return false
  const parsed = parseToolBrokerSourceSetAuthorization(input.sourceAuthorization)
  if (!parsed) return false
  try {
    return await authorize({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy,
      intent: input.intent,
      sourceAuthorization: parsed,
    })
  } catch {
    return false
  }
}

/** An ordinary rollback closes admission; an explicit emergency stop still revokes in-flight work. */
async function assertRolloutForAcceptedInternalRead(input: {
  rollout: InternalCapabilityReadDependencies['rollout']
  tenantId: string
  executor: ToolBrokerInternalCapabilityExecutor
  executionRole: ExecuteToolBrokerReadInput['executionRole']
}): Promise<void> {
  try {
    await input.rollout.assertExecutionAllowed(
      input.tenantId,
      input.executor.capability_id,
      input.executor.capability_version,
      { executionRole: input.executionRole ?? 'user' }
    )
  } catch (error) {
    const details = error instanceof ToolBrokerError ? error.safe_details : null
    const ordinaryWorkspaceRollback =
      input.executor.capability_id === WORKSPACE_READ_CAPABILITY_ID &&
      input.executor.capability_version === WORKSPACE_READ_CAPABILITY_VERSION &&
      error instanceof ToolBrokerError &&
      error.code === 'TOOL_DISABLED' &&
      details?.capability_id === WORKSPACE_READ_CAPABILITY_ID &&
      details.capability_version === WORKSPACE_READ_CAPABILITY_VERSION &&
      (details.rollout_stage === 'disabled' || details.rollout_stage === 'shadow') &&
      details.emergency_disabled === false &&
      typeof details.rollout_decision_id === 'string'
    if (!ordinaryWorkspaceRollback) throw error
  }
}

// One loop invocation owns the key. Only pending continuation work is shared; no result cache.
const pendingContinuations = new WeakMap<
  NonNullable<ExecuteToolBrokerReadInput['toolBrokerRunConstants']>,
  Map<string, Promise<ExecuteToolBrokerReadOutput>>
>()

function cloneContinuationPage(output: ExecuteToolBrokerReadOutput): ExecuteToolBrokerReadOutput {
  const copy = structuredClone(output)
  const receiptKey = freshReceiptKeys.get(output)
  if (receiptKey) freshReceiptKeys.set(copy, receiptKey)
  return copy
}

export async function executeInternalCapabilityRead(
  deps: InternalCapabilityReadDependencies,
  input: ExecuteToolBrokerReadInput,
  executor: ToolBrokerInternalCapabilityExecutor
): Promise<ExecuteToolBrokerReadOutput> {
  const execute = () => executeInternalCapabilityReadAttempt(deps, input, executor, {
    allowFreshFallback: true,
    storedResultNotReused: false,
  })
  const scope = input.toolBrokerRunConstants
  const continuation = Object.entries(input.intent.workspace ?? {}).some(([field, value]) =>
    (field.endsWith('_cursor') || field === 'continuation_token') && typeof value === 'string' && value.length > 0)
  if (!scope?.matches(input) || !input.requestedBy || !input.toolBrokerSessionId ||
      executor.capability_id !== WORKSPACE_READ_CAPABILITY_ID || !continuation) return execute()

  // Explicit authority plus the entire intent: an idempotency override alone is not equivalence.
  const key = hashCapabilityGraphValue({
    tenantId: input.tenantId, requestedBy: input.requestedBy,
    agentSessionId: input.agentSessionId, agentSessionRunId: input.agentSessionRunId,
    toolBrokerSessionId: input.toolBrokerSessionId, chatThreadId: input.chatThreadId,
    capabilityGraphSnapshotId: input.capabilityGraphSnapshotId,
    surface: input.surface, executionRole: input.executionRole,
    capability: [executor.capability_id, executor.capability_version],
    idempotencyKey: input.idempotencyKey?.trim() || null, intent: input.intent,
  })
  let pending = pendingContinuations.get(scope)
  if (!pending) {
    pending = new Map()
    pendingContinuations.set(scope, pending)
  }
  const existing = pending.get(key)
  if (existing) {
    input.signal?.throwIfAborted()
    if (await input.shouldCancel?.()) throw new ToolBrokerError({
      code: 'CANCELLED', message: 'The Tool Broker read was cancelled.', retryable: false,
    })
    const output = await existing
    input.signal?.throwIfAborted()
    if (await input.shouldCancel?.()) throw new ToolBrokerError({
      code: 'CANCELLED', message: 'The Tool Broker read was cancelled.', retryable: false,
    })
    return cloneContinuationPage(output)
  }
  const work = execute()
  pending.set(key, work)
  try {
    return cloneContinuationPage(await work)
  } finally {
    pending.delete(key)
  }
}

interface InternalCapabilityReadAttempt {
  allowFreshFallback: boolean
  storedResultNotReused: boolean
}

async function executeInternalCapabilityReadAttempt(
  deps: InternalCapabilityReadDependencies,
  input: ExecuteToolBrokerReadInput,
  executor: ToolBrokerInternalCapabilityExecutor,
  attempt: InternalCapabilityReadAttempt
): Promise<ExecuteToolBrokerReadOutput> {
  markStepTiming('broker.internal_entered_offset_ms')
  const emailTimings: Record<string, number> | undefined =
    executor.capability_id === WORKSPACE_READ_CAPABILITY_ID && input.intent.workspace?.domain === 'email' ? {} : undefined
  const receivedAt = emailTimings ? performance.now() : 0
  // Run facts do not depend on rollout. Observe rejection immediately and keep rollout
  // denial authoritative; no run or retrieval starts before admission succeeds.
  const agentRunFactsTask = timeInternalReadDatabaseAwait('broker.run_facts_ms', () => deps.loadAgentSessionRunFacts(
    input.tenantId,
    input.agentSessionRunId ?? null
  )).then(value => ({ ok: true, value }) as const, error => ({ ok: false, error }) as const)
  let effectiveRollout: Awaited<ReturnType<typeof deps.rollout.assertExecutionAllowed>>
  let intent: ReturnType<typeof executor.validateIntent>
  try {
    effectiveRollout = await timeInternalReadDatabaseAwait('broker.rollout_ms', () => deps.rollout.assertExecutionAllowed(
      input.tenantId,
      executor.capability_id,
      executor.capability_version,
      { executionRole: input.executionRole ?? 'user' }
    ))
    intent = executor.validateIntent(input.intent)
  } catch (error) {
    await agentRunFactsTask
    throw error
  }

  /*
   * `getSnapshotById` is optional on the injected port and both resolvers can
   * answer null, so the result is typed nullable and narrowed once. The provider
   * path assigns straight into a non-nullable binding and carries a grandfathered
   * TS2322 for it in the diagnostic baseline; a new file must not inherit that,
   * and writing it this way is also clearer about the three ways a snapshot can
   * fail to arrive. Behaviour is unchanged: a throw, a null and a missing
   * resolver all become the same typed CAPABILITY_SNAPSHOT_UNAVAILABLE.
   */
  let resolvedSnapshot:
    | InternalReadPin
    | null
    | undefined
  try {
    resolvedSnapshot = await timeInternalReadDatabaseAwait('broker.pinned_graph_ms', async () => {
      if (!input.capabilityGraphSnapshotId && (input.executionRole ?? 'user') === 'user' &&
          executor.capability_id === WORKSPACE_READ_CAPABILITY_ID &&
          executor.capability_version === WORKSPACE_READ_CAPABILITY_VERSION &&
          deps.capabilityGraphs.getWorkspaceReadPin) {
        const wave = input.toolBrokerRunConstants && input.agentSessionRunId && input.requestedBy
          ? { loop: input.toolBrokerRunConstants, runId: input.agentSessionRunId, actorId: input.requestedBy }
          : undefined
        return deps.capabilityGraphs.getWorkspaceReadPin(input.tenantId, effectiveRollout, wave)
      }
      const load = () => input.capabilityGraphSnapshotId
        ? deps.capabilityGraphs.getSnapshotById?.(input.tenantId, input.capabilityGraphSnapshotId) ?? Promise.resolve(undefined)
        : deps.capabilityGraphs.getCurrentSnapshot(input.tenantId)
      return input.toolBrokerRunConstants
        ? input.toolBrokerRunConstants.pinnedGraph(input, load)
        : load()
    })
  } catch {
    resolvedSnapshot = null
  }
  const agentRunFactsResult = await timeInternalReadAwait('broker.run_facts_wait_ms', () => agentRunFactsTask)
  // The graph build may serve other readers. Cancellation applies to this caller only.
  input.signal?.throwIfAborted()
  if (!resolvedSnapshot) {
    throw new ToolBrokerError({
      code: 'CAPABILITY_SNAPSHOT_UNAVAILABLE',
      message:
        'The current capability graph could not be prepared, so this internal semantic read was not started.',
      retryable: true,
      provider: SARA_INTERNAL_PROVIDER,
      entity: executor.entity,
    })
  }
  const graphSnapshot = resolvedSnapshot

  const cardPin = resolvePinnedInternalCapabilityCard(graphSnapshot, executor)
  const availability = executor.readAvailability(graphSnapshot.snapshot, intent)
  if (
    !availability.available &&
    !isShadowUserProjectionOnlyUnavailable({
      executionRole: input.executionRole,
      effectiveRollout,
      unavailableReason: availability.unavailable_reason,
    })
  ) {
    throw new ToolBrokerError({
      code: 'TOOL_DISABLED',
      message:
        availability.unavailable_reason ??
        'The internal capability is unavailable in the captured capability graph.',
      retryable: false,
      provider: SARA_INTERNAL_PROVIDER,
      entity: executor.entity,
      safe_details: {
        capability_id: executor.capability_id,
        capability_version: executor.capability_version,
        capability_graph_snapshot_id: graphSnapshot.reference.id,
      },
    })
  }

  // One read of the agent_session_run row, feeding both the plan's agent provenance and the run
  // row's release provenance below. These were two SELECTs against the same row.
  if (!agentRunFactsResult.ok) throw agentRunFactsResult.error
  const agentRunFacts = agentRunFactsResult.value

  const plan = {
    operation: 'read',
    execution: 'internal_capability',
    ...(input.workspaceReadRequest ? { request_scope: 'composer', member_results: 'result.records', member_events: 'workspace.member.read' } : {}),
    provider: SARA_INTERNAL_PROVIDER,
    adapter_id: cardPin.adapter.id,
    adapter_version: cardPin.adapter.version,
    capability_card_schema: cardPin.schema,
    capability_graph_snapshot_id: graphSnapshot.reference.id,
    capability_graph_manifest_hash: graphSnapshot.reference.manifest_hash,
    input_versions_hash: hashCapabilityGraphValue(graphSnapshot.input_versions),
    runtime_build: getRuntimeBuildMetadata(),
    agent_runtime: agentRunFacts.agent_runtime,
    request: {
      entity: intent.entity,
      mode: intent.mode,
      query_shape: intent.query_shape ?? null,
      domain: intent.workspace?.domain ?? null,
      read_mode: workspaceReadModeOf(intent) ?? null,
      time_range_supplied: Boolean(intent.time_range),
      date_range_supplied: Boolean(intent.date_range),
      // The query itself stays out of the plan; only its shape is recorded.
      query_term_count: String(intent.query ?? '')
        .split(/\s+/u)
        .filter(Boolean).length,
      count: intent.count ?? null,
      coverage_goal: intent.coverage_goal ?? 'bounded',
    },
    result_level: intent.result_level,
    raw_bodies_included: false,
    provider_payloads_included: false,
  }
  const policyDecision = {
    decision: 'read_allowed',
    mutation_allowed: false,
    execution_role: input.executionRole ?? 'user',
    rollout: toToolBrokerRolloutPolicyEvidence(effectiveRollout),
  }

  markStepTiming('broker.before_create_offset_ms')
  const { run, fresh } = await timeInternalReadDatabaseAwait('broker.create_or_replay_ms', () => deps.runs.createOrReplay({
    tenantId: input.tenantId,
    agentRunProvenance: agentRunFacts.run_provenance,
    // Created straight into `planning`, the state the very next statement used to move it to. The
    // transition carried nothing this insert cannot: the plan is already here, and the insert
    // stamps `started_at` the same way. One fewer round trip before the read even begins.
    initialStatus: 'planning',
    initialStatusMessage: 'Resolving the internal capability.',
    semanticProgressAt: new Date(),
    requestedBy: input.requestedBy ?? null,
    agentSessionId: input.agentSessionId ?? null,
    agentSessionRunId: input.agentSessionRunId ?? null,
    serverRunLineage: resolveToolBrokerServerRunLineage(input),
    toolBrokerSessionId: input.toolBrokerSessionId ?? null,
    idempotencyKey: internalIdempotencyKey(input, executor),
    surface: input.surface ?? 'chat',
    capabilityId: executor.capability_id,
    capabilityVersion: executor.capability_version,
    adapterKey: cardPin.adapter.id,
    adapterVersion: cardPin.adapter.version,
    normalizedSchemaVersion: cardPin.normalized_schema_version,
    capabilityGraphSnapshotId: graphSnapshot.reference.id,
    intent: intent as unknown as Record<string, unknown>,
    plan,
    policyDecision,
  }))
  markStepTiming('broker.run_created_offset_ms')
  const acceptedAt = emailTimings ? performance.now() : 0

  const runRequester = typeof run.requested_by === 'string' ? run.requested_by : null
  if (!fresh && runRequester !== (input.requestedBy ?? null)) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message: 'The idempotency key is already bound to a different Tool Broker requester.',
      retryable: false,
      provider: SARA_INTERNAL_PROVIDER,
      entity: executor.entity,
      safe_details: { broker_run_id: run.id },
    })
  }

  if (run.status === 'completed' || run.status === 'partial') {
    if (!attempt.allowFreshFallback) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'The fresh internal read key unexpectedly resolved to an existing terminal run.',
        retryable: true,
        provider: SARA_INTERNAL_PROVIDER,
        entity: executor.entity,
        safe_details: { broker_run_id: run.id },
      })
    }
    const authorizeSourceAuthorization = executor.authorizeSourceAuthorization?.bind(executor)
    const sourceAuthorization = storedSourceAuthorization(run.execution_snapshot_json)
    const sourceCurrentlyAuthorized =
      run.result_json && authorizeSourceAuthorization
        ? await authorizeInternalSourceSet({
            executor,
            tenantId: input.tenantId,
            requestedBy: input.requestedBy ?? null,
            intent,
            sourceAuthorization,
          })
        : false
    const resolved =
      sourceCurrentlyAuthorized && deps.runs.resolvePersistedResult
        ? await deps.runs.resolvePersistedResult({
            tenantId: input.tenantId,
            runId: run.id,
            requestedBy: input.requestedBy ?? null,
            serverRunLineage: resolveToolBrokerServerRunLineage(input),
            binding: {
              capability_id: executor.capability_id,
              capability_version: executor.capability_version,
              adapter_key: cardPin.adapter.id,
              adapter_version: cardPin.adapter.version,
              normalized_schema_version: cardPin.normalized_schema_version,
              intent: intent as unknown as Record<string, unknown>,
            },
            authorizeBeforeBackingRead: (stored: unknown) =>
              authorizeInternalSourceSet({
                executor,
                tenantId: input.tenantId,
                requestedBy: input.requestedBy ?? null,
                intent,
                sourceAuthorization: stored,
              }),
          })
        : null
    if (resolved) {
      const cached = resolved as ExecuteToolBrokerReadOutput
      await deps.attachSessionResult({
        input,
        run,
        adapter: { provider: SARA_INTERNAL_PROVIDER },
        intent,
        output: cached,
        /*
         * Deliberately NO `matched`. That slot is a single value on a session shared across every
         * Broker call in a chat thread, and `connected_result_read` treats it as the sole authority on
         * which record refs may be expanded (`toolBrokerTools.ts:349-355`). Claiming it here would
         * make every connector record read earlier in the thread fail expansion with a
         * non-retryable SCHEMA_VALIDATION_FAILED -- and an internal capability could never be the
         * beneficiary anyway, because it has no `${provider}:${entity}:` ref namespace.
         * `EvidenceResearchBrokerService` already attaches its state the same way.
         */
        statePatch: {
          internal_capability: {
            id: executor.capability_id,
            version: executor.capability_version,
            entity: intent.entity,
            mode: intent.mode,
            query_shape: intent.query_shape ?? null,
            domain: intent.workspace?.domain ?? null,
            read_mode: workspaceReadModeOf(intent) ?? null,
          },
        },
        /*
         * Internal candidate refs are `object_ref:<uuid>` / `atomic_unit:<uuid>` and can never
         * satisfy the expand guard. Adding them to the expandable set would only turn a later
         * expand into a non-retryable "cannot safely expand" that invites a retry loop nothing can
         * satisfy.
         */
        includeRecordRefs: false,
      })
      return cached
    }

    const receiptKey = `toolbroker:fresh:${randomUUID()}`
    const output = await executeInternalCapabilityReadAttempt(
      deps,
      { ...input, idempotencyKey: receiptKey },
      executor,
      { allowFreshFallback: false, storedResultNotReused: true }
    )
    freshReceiptKeys.set(output, receiptKey)
    return output
  }
  /*
   * `!fresh` and NOT `status !== 'created'`.
   *
   * This is the "somebody else already owns this idempotency key" guard, and the only honest
   * answer to that comes from the insert: `createOrReplay` reports `fresh` when the
   * `ON CONFLICT DO NOTHING ... RETURNING` insert produced the row, and `!fresh` when the
   * conflict fallback SELECT did. Reading `status` instead was a proxy that held only while
   * every fresh row was born in `created` -- and this path now asks to be born in `planning`,
   * so every first attempt read its OWN just-inserted row as a stranger's active run and threw
   * RUN_ALREADY_ACTIVE with its own id in `safe_details`.
   *
   * The primary fact is also strictly stronger than the proxy ever was: a genuine same-key
   * sibling that had not yet left `created` used to read as fresh here and be executed twice.
   */
  // A program that reaches its wall limit cancels its unfinished page. The page position stays
  // pending and its key is derived from it, so replaying that key could never succeed. The read
  // has no side effect: run it again under a fresh receipt, with every current authorization check.
  if (!fresh && run.status === 'cancelled' && input.workspaceReadDeadline && attempt.allowFreshFallback) {
    input.signal?.throwIfAborted()
    const receiptKey = `toolbroker:fresh:${randomUUID()}`
    const output = await executeInternalCapabilityReadAttempt(
      deps,
      { ...input, idempotencyKey: receiptKey },
      executor,
      { allowFreshFallback: false, storedResultNotReused: false }
    )
    freshReceiptKeys.set(output, receiptKey)
    return output
  }
  if (!fresh) {
    const error =
      (run.status === 'failed' ? replayStoredToolBrokerError(run.error_json) : null) ??
      new ToolBrokerError({
        code:
          run.status === 'failed' || run.status === 'cancelled' || run.status === 'timed_out'
            ? 'PRIOR_RUN_TERMINAL'
            : 'RUN_ALREADY_ACTIVE',
        message:
          run.status === 'failed' || run.status === 'cancelled' || run.status === 'timed_out'
            ? `The idempotent Tool Broker attempt already ended with status ${run.status}.`
            : 'The same Tool Broker request is already running.',
        retryable: run.status !== 'failed',
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
        safe_details: { broker_run_id: run.id, status: run.status },
      })
    await deps.releaseFailedSession({
      input,
      runId: run.id,
      cancelled: run.status === 'cancelled' || run.status === 'cancel_requested',
      payload: deps.errorPayload(error),
    })
    throw error
  }

  /*
   * Past this point the run row is OURS -- this call inserted it. Claiming the session,
   * registering the abort and starting the cancellation monitor all happen OUTSIDE the try/catch
   * that terminalizes the run, so until now anything that threw in that window abandoned the row
   * in a non-terminal status forever. `beginOwnedInternalRun` closes that window.
   */
  const { abortSignal, stopCancellationMonitor } = await timeInternalReadAwait('broker.ownership_ms', () =>
    beginOwnedInternalRun(deps, input, intent.entity, run.id))
  markStepTiming('broker.ownership_ready_offset_ms')
  const ownerReadyAt = emailTimings ? performance.now() : 0
  let postCancellation: Promise<{ ok: true; value: boolean } | { ok: false; error: unknown }> | undefined
  let resolvingProgress: Promise<PromiseSettledResult<void>> | undefined
  let readerStartedProgress: Promise<PromiseSettledResult<void>> | undefined
  let normalizingProgress: Promise<void> | undefined
  try {
    resolvingProgress = Promise.allSettled([timeInternalReadAwait('broker.resolving_progress_ms', () => deps.showPhase(
      input, run.id, 'capability.resolving', 'Resolving the internal capability.'
    ))]).then(([result]) => result!)

    // Both checks are fresh reads. Observe both rejections immediately and retain rollout
    // error precedence; neither the durable transition nor the reader starts before both pass.
    const cancellation = timeInternalReadAwait('broker.pre_cancel_ms', () => deps.shouldCancel(input, run.id))
      .then(value => ({ ok: true, value }) as const, error => ({ ok: false, error }) as const)
    await timeInternalReadDatabaseAwait('broker.pre_rollout_ms', () => assertRolloutForAcceptedInternalRead({
      rollout: deps.rollout,
      tenantId: input.tenantId,
      executor,
      executionRole: input.executionRole,
    }))
    const cancelled = await timeInternalReadAwait('broker.pre_cancel_wait_ms', () => cancellation)
    if (!cancelled.ok) throw cancelled.error
    if (cancelled.value) {
      throw new ToolBrokerError({
        code: 'CANCELLED',
        message: 'Tool Broker read was cancelled before internal execution.',
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
      })
    }

    const transitionStartedAt = emailTimings ? performance.now() : 0
    await timeInternalReadDatabaseAwait('broker.waiting_transition_ms', () => deps.runs.transition({
      tenantId: input.tenantId,
      runId: run.id,
      from: ['planning'],
      to: 'waiting_for_provider',
      statusMessage: 'Reading the internal capability.',
      plan,
      semanticProgressAt: new Date(),
    }))
    const resolvingWaitStartedAt = emailTimings ? performance.now() : 0
    const resolvedProgress = await timeInternalReadAwait('broker.resolving_progress_wait_ms', () => resolvingProgress!)
    if (resolvedProgress.status === 'rejected') throw resolvedProgress.reason
    readerStartedProgress = Promise.allSettled([timeInternalReadAwait('broker.reader_started_progress_ms', () => deps.showPhase(
      input, run.id, 'provider.read.started', 'Reading the internal capability.'
    ))]).then(([result]) => result!)

    // Byte planning and actual delivery share this exact Broker projection and real receipt ids.
    const projectExecution = (execution: ToolBrokerInternalExecution): ExecuteToolBrokerReadOutput => {
      const normalized = buildInternalReadResult({
        intent,
        execution,
        traceId: run.trace_id,
        adapter: cardPin.adapter,
        resource: executor.resource,
      })
      const freshReexecution = attempt.storedResultNotReused
        ? toolBrokerRereadNotice(normalized.freshness.fetched_at)
        : undefined
      return {
        broker_run_id: run.id,
        trace_id: run.trace_id,
        capability: {
          id: executor.capability_id,
          version: executor.capability_version,
          adapter_id: cardPin.adapter.id,
          adapter_version: cardPin.adapter.version,
        },
        result: normalized,
        // Internal reads have no connector source. Real refs live on result.provenance.
        suggested_sources: [],
        ...(freshReexecution ? { fresh_reexecution: freshReexecution } : {}),
      }
    }

    abortSignal.throwIfAborted()
    markStepTiming('reader_started_offset_ms')
    const startedAt = Date.now()
    // A deadline can retain the adapter promise for continuation after this executor returns.
    // Only the active Broker run can receive progress from that promise.
    let readerActive = true
    const reportCurrentStatePart: ToolBrokerInternalExecutionInput['reportCurrentStatePart'] =
      input.surface === 'chat' && intent.workspace?.domain === 'current_state' &&
      intent.workspace.read_mode === 'open_and_new' && intent.workspace.continuation_token === undefined
        ? async (part, outcome) => {
          if (!readerActive || abortSignal.aborted) return
          await deps.reportProgress(input, {
            tenantId: input.tenantId,
            runId: run.id,
            category: 'semantic_progress',
            eventType: `current_state.part.${part}`,
            phase: 'waiting_for_provider',
            status: 'running',
            safeDetail: { part, outcome: outcome.status, reason_code: outcome.reason_code ?? null },
          }, 'Reading the internal capability.').catch(() => undefined)
        }
        : undefined
    const adapterStartedAt = emailTimings ? performance.now() : 0
    const executeReader = () => timeInternalReadAwait('reader_ms', () => executor.execute({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      agentSessionRunId: input.agentSessionRunId ?? null,
      chatThreadId: input.chatThreadId ?? null,
      ...(input.toolBrokerRunConstants?.compactReader && input.toolBrokerRunConstants.matches(input)
        ? { compactReader: input.toolBrokerRunConstants.compactReader } : {}),
      surface: input.surface,
      intent,
      traceId: run.trace_id,
      brokerRunId: run.id,
      brokerAdapter: cardPin.adapter,
      ...(input.workspaceReadDeadline ? { workspaceReadDeadline: input.workspaceReadDeadline } : {}),
      ...(reportCurrentStatePart ? { reportCurrentStatePart } : {}),
      ...(input.deliveredMail ? { deliveredMail: input.deliveredMail } : {}),
      signal: abortSignal,
      ...(input.workspaceResultFits ? { resultFits: (candidate: ToolBrokerInternalExecution) =>
        input.workspaceResultFits!(projectExecution(candidate)) } : {}),
    }))
    const execution = await (emailTimings ? collectBrokerEmailReadTimings(emailTimings, executeReader) : executeReader())
      .finally(() => { readerActive = false })
    markStepTiming('reader_returned_offset_ms')
    const executionLatencyMs = Date.now() - startedAt
    if (emailTimings) {
      const completedAt = performance.now()
      const queryMs = execution.read_adapter_meta?.stage_timings?.query_ms
      Object.assign(emailTimings, {
        'email_read.request_to_accept_ms': acceptedAt - receivedAt,
        'email_read.accept_to_ownership_ms': ownerReadyAt - acceptedAt,
        'email_read.pre_adapter_checks_ms': transitionStartedAt - ownerReadyAt,
        'email_read.waiting_transition_ms': resolvingWaitStartedAt - transitionStartedAt,
        'email_read.resolving_progress_wait_ms': adapterStartedAt - resolvingWaitStartedAt,
        'email_read.accept_to_adapter_done_ms': completedAt - acceptedAt,
        'email_read.adapter_ms': completedAt - adapterStartedAt,
        ...(typeof queryMs === 'number' ? { 'email_read.provider_minus_query_ms': executionLatencyMs - queryMs } : {}),
      })
    }

    postCancellation = timeInternalReadAwait('post_cancel', () => deps.shouldCancel(input, run.id))
      .then(value => ({ ok: true, value }) as const, error => ({ ok: false, error }) as const)
    await timeInternalReadDatabaseAwait('post_rollout', () => assertRolloutForAcceptedInternalRead({
      rollout: deps.rollout,
      tenantId: input.tenantId,
      executor,
      executionRole: input.executionRole,
    }))
    const postCancelled = await timeInternalReadAwait('broker.post_cancel_wait_ms', () => postCancellation!)
    if (!postCancelled.ok) throw postCancelled.error
    if (postCancelled.value) {
      throw new ToolBrokerError({
        code: 'CANCELLED',
        message: 'Tool Broker read was cancelled while the internal capability was running.',
        provider: SARA_INTERNAL_PROVIDER,
        entity: intent.entity,
      })
    }

    const readingProgress = await timeInternalReadAwait('broker.reader_started_progress_wait_ms', () => readerStartedProgress!)
    if (readingProgress.status === 'rejected') throw readingProgress.reason

    // The canonical progress callback is best effort. Start it alongside normalization and
    // durable completion, but join it before returning so its step writes cannot arrive late.
    normalizingProgress = timeInternalReadAwait('normalizing_progress', () => deps.showPhase(
      input, run.id, 'provider.response.normalizing', 'Normalizing the internal capability result.'
    )).catch(() => undefined)

    const output = projectExecution(execution)
    const normalized = output.result
    const metrics: Record<string, unknown> = {
      /*
       * Stage timings from inside the domain read, named by that read: for the email gateway
       * `pool_wait_ms`, `resolution_ms`, `query_ms`. Without them a slow read is one number here
       * and the seconds inside it are unattributed, which is how a 940x plan regression stayed
       * invisible on the run row for as long as it did. Spread first so a domain can never shadow
       * a fixed key below by naming a stage after one.
       */
      ...(execution.read_adapter_meta?.stage_timings ?? {}),
      ...emailTimings,
      provider_latency_ms: executionLatencyMs,
      provider_record_count: execution.returned_count,
      provider_page_count: 1,
      /*
       * Structurally zero, not a placeholder. An internal capability makes no connector call, so
       * `BrokerConnectorRetry` has nothing to wrap here and `retries_json` on an internal run is
       * empty by construction rather than by omission. Contrast `ToolBrokerService.read()`, where
       * this metric is `retries.length`.
       */
      provider_retry_count: 0,
      ...(execution.read_adapter_meta?.read_outcome ? { read_outcome: execution.read_adapter_meta.read_outcome } : {}),
      normalized_record_count: normalized.records.length,
      internal_examined_count: execution.examined_count,
      internal_omitted_count: execution.omitted_count,
      internal_has_more: execution.has_more,
      internal_order_by: execution.order_by,
      internal_negative_claims_allowed: execution.negative_claims_allowed,
      internal_limitations: execution.limitations,
      query_shape: input.workspaceReadRequest ? 'workspace.request' : execution.read_adapter_meta?.query_shape ?? intent.query_shape ?? null,
      domain: input.workspaceReadRequest ? 'workspace_request' : intent.workspace?.domain ?? null,
      read_mode: workspaceReadModeOf(intent) ?? null,
      replay_capture_status: execution.sourceAuthorization
        ? 'source_authorization_captured'
        : 'internal_capability_replay_unsupported',
    }
    if (
      execution.sourceAuthorization &&
      !(await timeInternalReadAwait('source_authorization', () => authorizeInternalSourceSet({
        executor,
        tenantId: input.tenantId,
        requestedBy: input.requestedBy ?? null,
        intent,
        sourceAuthorization: execution.sourceAuthorization,
      })))
    ) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message:
          'The internal result source authority changed before terminal publication; the result was not published.',
        retryable: false,
        provider: SARA_INTERNAL_PROVIDER,
        entity: executor.entity,
        safe_details: { broker_run_id: run.id },
      })
    }
    abortSignal.throwIfAborted()
    await timeInternalReadDatabaseAwait('terminal_transition', () => deps.runs.transition({
      tenantId: input.tenantId,
      runId: run.id,
      from: ['waiting_for_provider'],
      to: normalized.status === 'partial' ? 'partial' : 'completed',
      statusMessage:
        normalized.status === 'partial'
          ? 'Internal capability read completed with partial coverage.'
          : 'Internal capability read completed.',
      result: output as unknown as Record<string, unknown>,
      ...(intent.sdk_collection_read ? { inlineResultOnly: true } : {}),
      coverage: normalized.coverage as unknown as Record<string, unknown>,
      metrics,
      ...(execution.sourceAuthorization
        ? { sourceAuthorization: execution.sourceAuthorization }
        : {}),
    }))
    // No session success may precede the durable terminal transition. That transition already says that the read
    // completed, with its metrics and coverage, so no event repeats it. Only a failure is an event of its own.
    await Promise.all([
      normalizingProgress,
      timeInternalReadDatabaseAwait('attach_session', () => deps.attachSessionResult({
        input,
        run,
        adapter: { provider: SARA_INTERNAL_PROVIDER },
        intent,
        output,
        /*
         * Deliberately NO `matched`. That slot is a single value on a session shared across every
         * Broker call in a chat thread, and `connected_result_read` treats it as the sole authority on
         * which record refs may be expanded (`toolBrokerTools.ts:349-355`). Claiming it here would
         * make every connector record read earlier in the thread fail expansion with a
         * non-retryable SCHEMA_VALIDATION_FAILED -- and an internal capability could never be the
         * beneficiary anyway, because it has no `${provider}:${entity}:` ref namespace.
         * `EvidenceResearchBrokerService` already attaches its state the same way.
         */
        statePatch: {
          internal_capability: {
            id: executor.capability_id,
            version: executor.capability_version,
            entity: intent.entity,
            mode: intent.mode,
          },
        },
        /*
         * Internal candidate refs are `object_ref:<uuid>` / `atomic_unit:<uuid>` and can never
         * satisfy the expand guard. Adding them to the expandable set would only turn a later
         * expand into a non-retryable "cannot safely expand" that invites a retry loop nothing can
         * satisfy.
         */
        includeRecordRefs: false,
      })),
    ])

    return output
  } catch (error) {
    await Promise.all([resolvingProgress, readerStartedProgress, normalizingProgress, postCancellation])
    const normalizedError = normalizeToolBrokerError(error, {
      aborted: abortSignal.aborted,
      provider: SARA_INTERNAL_PROVIDER,
      entity: intent.entity,
    })
    const payload = deps.errorPayload(normalizedError)
    const cancelled = normalizedError.code === 'CANCELLED'
    await deps.finalizeFailure({
      tenantId: input.tenantId,
      runId: run.id,
      cancelled,
      payload,
    })
    await deps.releaseFailedSession({ input, runId: run.id, cancelled, payload })
    throw normalizedError
  } finally {
    stopCancellationMonitor()
    deps.aborts.release(run.id)
  }
}

/**
 * Take ownership of a run row this call just inserted: claim the Broker session for it, register
 * its abort and start its durable cancellation monitor.
 *
 * All three happen before the caller's own try/catch exists, so a throw here used to strand the
 * row in a non-terminal status with no error on it and nothing left that would ever move it --
 * exactly the `planning` orphans the RUN_ALREADY_ACTIVE self-collision was leaving behind. Any
 * escape now writes the run to `failed` with the error first, and only then rethrows.
 *
 * The write keeps `transition`'s own `WHERE status IN (from)` guard, so the session-unavailable
 * branch inside -- which already terminalizes with a more specific message -- is never overwritten:
 * its row has left the `from` set by then and the outer write matches nothing.
 */
async function beginOwnedInternalRun(
  deps: InternalCapabilityReadDependencies,
  input: ExecuteToolBrokerReadInput,
  entity: string,
  runId: string
): Promise<{ abortSignal: AbortSignal; stopCancellationMonitor: () => void }> {
  try {
    if (input.toolBrokerSessionId) {
      try {
        await timeInternalReadDatabaseAwait('broker.session_active_ms', () => deps.sessions.markBrokerRunActive({
          tenantId: input.tenantId,
          sessionId: input.toolBrokerSessionId,
          brokerRunId: runId,
          agentSessionRunId: input.agentSessionRunId ?? null,
        }))
      } catch {
        const sessionStatus =
          (await deps.sessions
            .getStatus?.(input.tenantId, input.toolBrokerSessionId)
            .catch(() => null)) ?? null
        const terminal = sessionStatus !== null && !REUSABLE_SESSION_STATUSES.has(sessionStatus)
        const normalizedError = new ToolBrokerError({
          code: 'INVALID_EXECUTION_CONTEXT',
          message: terminal
            ? `The Tool Broker session for this turn is already ${sessionStatus} and cannot accept further reads.`
            : 'The Tool Broker session is unavailable for this internal semantic read.',
          retryable: !terminal,
          provider: SARA_INTERNAL_PROVIDER,
          entity,
          safe_details: {
            tool_broker_session_id: input.toolBrokerSessionId,
            session_status: sessionStatus,
          },
        })
        await deps.runs
          .transition({
            tenantId: input.tenantId,
            runId,
            // `planning` because the run is now created in that state; `created` stays in the set
            // so a run made by any other path still fails cleanly through here.
            from: ['created', 'planning'],
            to: 'failed',
            statusMessage: terminal
              ? `The Tool Broker session was already ${sessionStatus} before internal execution.`
              : 'The Tool Broker session was unavailable before internal execution.',
            error: deps.errorPayload(normalizedError),
          })
          .catch(() => undefined)
        throw normalizedError
      }
    }

    const abortSignal = deps.aborts.register(runId, input.signal)
    const stopCancellationMonitor = deps.startDurableCancellationMonitor({
      tenantId: input.tenantId,
      runId,
      agentSessionRunId: input.agentSessionRunId ?? null,
    })
    return { abortSignal, stopCancellationMonitor }
  } catch (error) {
    await deps.runs
      .transition({
        tenantId: input.tenantId,
        runId,
        from: ['created', 'planning'],
        to: 'failed',
        statusMessage: 'The internal semantic read failed before execution started.',
        error: deps.errorPayload(error),
      })
      .catch(() => undefined)
    // The abort may have been registered before the monitor failed to start; releasing a run that
    // was never registered is a no-op.
    deps.aborts.release(runId)
    throw error
  }
}

/**
 * The internal equivalent of `resolvePinnedAdapterManifest`. Internal cards
 * are recorded in `input_versions.capability_cards[]`, which is covered by the
 * snapshot's `source_fingerprint` and `manifest_hash`, so this is a real pin
 * and not a constant read back to itself. Failing closed here is deliberate: a
 * run whose adapter identity is unknown cannot be attributed later.
 */

function resolvePinnedInternalCapabilityCard(
  graphSnapshot: InternalReadPin,
  executor: ToolBrokerInternalCapabilityExecutor
): {
  schema: string
  normalized_schema_version: string
  adapter: { id: string; version: string }
} {
  const cards = (graphSnapshot.input_versions as { capability_cards?: unknown })?.capability_cards
  const pinned = Array.isArray(cards)
    ? (cards as Array<Record<string, unknown>>).find(
        (card) =>
          card?.id === executor.capability_id && card?.version === executor.capability_version
      )
    : undefined
  const adapter = pinned?.adapter as { id?: unknown; version?: unknown } | undefined
  if (!pinned || typeof adapter?.id !== 'string' || typeof adapter?.version !== 'string') {
    throw new ToolBrokerError({
      code: 'ADAPTER_MANIFEST_UNAVAILABLE',
      message:
        'The captured capability graph does not pin the internal capability card required for this read.',
      retryable: true,
      provider: SARA_INTERNAL_PROVIDER,
      entity: executor.entity,
      safe_details: {
        capability_id: executor.capability_id,
        capability_version: executor.capability_version,
        capability_graph_snapshot_id: graphSnapshot.reference.id,
      },
    })
  }
  return {
    schema: typeof pinned.schema === 'string' ? pinned.schema : 'unknown',
    normalized_schema_version:
      typeof pinned.normalized_schema_version === 'string'
        ? pinned.normalized_schema_version
        : TOOL_BROKER_INTERNAL_NORMALIZED_SCHEMA,
    adapter: { id: adapter.id, version: adapter.version },
  }
}
