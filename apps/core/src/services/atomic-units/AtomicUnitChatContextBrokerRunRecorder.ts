/**
 * Production collaborators of `AtomicUnitChatContextSemanticSource` (AU5 C11): the subject lookup
 * and the Tool Broker run that records one chat-context resolution.
 *
 * Both are deliberately thin. The recorder never throws into the chat path -- a Broker outage must
 * not cost the user a turn -- and it never writes anything but what the source hands it, which is
 * content-free by construction (counts, statuses, reason codes, hashes).
 *
 * AU5 C13-a adds a SECOND adapter key to the same recorder rather than a second recorder: the
 * canonical-agent injection outcome is one more content-free verdict about the same turn, and it
 * belongs on the same `coverage_json` channel the chat projection already reads.
 */

import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { ChatMessageSchema, ChatThreadSchema } from '@sara/contracts'

import type { Database } from '../../config/database'
import type { ChatService } from '../ChatService'
import type { ContextType } from '../chat/types'
import { TenantAccessService } from '../TenantAccessService'
import type { AtomicSemanticClaim } from './AtomicUnitSemanticResolutionContracts'
import {
  ToolBrokerRunService,
  type ToolBrokerRunStatus,
} from '../../toolbroker/ToolBrokerRunService'
import {
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_KEY,
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_VERSION,
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
} from './AtomicUnitCanonicalAgentInjectionDisclosure'
import type {
  AtomicUnitCanonicalAgentInjectionBrokerRunInput,
  AtomicUnitChatContextBrokerRunInput,
  AtomicUnitChatContextBrokerRunRecorder,
  AtomicUnitChatOrigin,
  AtomicUnitChatOriginResolver,
  AtomicUnitChatContextSubjectResolver,
} from './AtomicUnitChatContextSemanticSource'
import { objectTypes } from './AtomicUnitProductionAdapters'
import { ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA } from './AtomicUnitSemanticResolutionContracts'

export const ATOMIC_UNIT_CHAT_CONTEXT_ADAPTER_KEY = 'atomic-units.semantic-resolution-facade'
export const ATOMIC_UNIT_CHAT_CONTEXT_ADAPTER_VERSION = '1.0.0'

const MAX_SUBJECT_REFS = 50

export class KyselyAtomicUnitChatContextSubjectResolver implements AtomicUnitChatContextSubjectResolver {
  constructor(private readonly db: Kysely<Database>) {}

  async resolve(
    input: Readonly<{ tenant_id: string; context_type: ContextType; context_id: string }>
  ): Promise<readonly string[]> {
    const rows = await this.db
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', input.tenant_id)
      .where('object_type', 'in', objectTypes(input.context_type))
      .where('object_id', '=', input.context_id)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .orderBy('id', 'asc')
      .limit(MAX_SUBJECT_REFS)
      .execute()
    return rows.map((row) => row.id)
  }
}

const stableObjectRefIdSchema = ChatMessageSchema.shape.id
const stableChatMessageIdSchema = ChatMessageSchema.shape.id
const stableChatThreadIdSchema = ChatThreadSchema.shape.id

function stableUuid(schema: typeof stableObjectRefIdSchema, value: unknown): string | null {
  const parsed = schema.safeParse(value)
  return parsed.success ? parsed.data : null
}

function isoTimestamp(value: Date): string | null {
  const timestamp = value.getTime()
  return Number.isFinite(timestamp) ? value.toISOString() : null
}

/**
 * Resolves only chat refs already returned by the governed semantic facade. Object-ref policy,
 * tenant membership and the canonical chat-thread access predicate all have to agree.
 */
export class KyselyAtomicUnitChatOriginResolver implements AtomicUnitChatOriginResolver {
  private readonly tenantAccess: TenantAccessService

  constructor(private readonly db: Kysely<Database>) {
    this.tenantAccess = new TenantAccessService({ db })
  }

  async resolve(input: Readonly<{
    tenant_id: string
    user_id: string
    claims: readonly AtomicSemanticClaim[]
  }>): Promise<readonly AtomicUnitChatOrigin[]> {
    const refsByClaim = new Map<string, string[]>()
    const requestedRefIds = new Set<string>()
    for (const claim of input.claims) {
      const ids = [...claim.source_refs, ...claim.evidence_refs]
        .map((ref) => stableUuid(stableObjectRefIdSchema, ref.object_ref))
        .filter((id): id is string => id !== null)
      const unique = [...new Set(ids)].sort()
      refsByClaim.set(claim.claim_id, unique)
      for (const id of unique) requestedRefIds.add(id)
    }
    if (requestedRefIds.size === 0) return []

    const tenant = await this.tenantAccess.resolveTenantContextForRead({
      userId: input.user_id,
      requestedTenantId: input.tenant_id,
    })
    if (tenant.tenantId !== input.tenant_id) return []

    const sourceRefs = await this.db
      .selectFrom('object_ref')
      .select(['id', 'object_type', 'object_id'])
      .where('tenant_id', '=', input.tenant_id)
      .where('id', 'in', [...requestedRefIds])
      .where('object_type', 'in', ['chat_message', 'chat_thread'])
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .execute()

    const messageIds = sourceRefs
      .filter((ref) => ref.object_type === 'chat_message')
      .map((ref) => stableUuid(stableChatMessageIdSchema, ref.object_id))
      .filter((id): id is string => id !== null)
    const messages =
      messageIds.length === 0
        ? []
        : await this.db
            .selectFrom('chat_messages as message')
            .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
            .select(['message.id', 'message.thread_id', 'message.created_at'])
            .where('message.id', 'in', messageIds)
            .where('thread.tenant_id', '=', input.tenant_id)
            .where(sql<boolean>`message.deleted_at IS NULL`)
            .execute()
    const messageById = new Map(messages.map((message) => [message.id, message]))

    const threadIds = new Set<string>()
    for (const ref of sourceRefs) {
      if (ref.object_type === 'chat_thread') {
        const threadId = stableUuid(stableChatThreadIdSchema, ref.object_id)
        if (threadId) threadIds.add(threadId)
      } else if (ref.object_type === 'chat_message') {
        const messageId = stableUuid(stableChatMessageIdSchema, ref.object_id)
        const threadId = messageId
          ? stableUuid(stableChatThreadIdSchema, messageById.get(messageId)?.thread_id)
          : null
        if (threadId) threadIds.add(threadId)
      }
    }
    if (threadIds.size === 0) return []

    // A message source inherits the privacy/no-AI state of its parent thread. RLS still applies.
    const liveThreadRefs = await this.db
      .selectFrom('object_ref')
      .select(['object_id'])
      .where('tenant_id', '=', input.tenant_id)
      .where('object_type', '=', 'chat_thread')
      .where('object_id', 'in', [...threadIds])
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .execute()
    const liveThreadIds = new Set(
      liveThreadRefs
        .map((ref) => stableUuid(stableChatThreadIdSchema, ref.object_id))
        .filter((id): id is string => id !== null)
    )

    const authorizedThreads = new Map<
      string,
      NonNullable<Awaited<ReturnType<ChatService['getThreadById']>>>
    >()
    // ChatService also reaches the canonical runtime through upload preparation. Loading it
    // during runtime composition would re-enter this adapter before its classes are initialized.
    const { ChatService } = await import('../ChatService')
    const chat = new ChatService(this.db)
    await Promise.all(
      [...liveThreadIds].map(async (threadId) => {
        const thread = await chat.getThreadById(threadId, input.tenant_id, input.user_id)
        if (thread) authorizedThreads.set(threadId, thread)
      })
    )

    const sourceById = new Map(sourceRefs.map((ref) => [ref.id, ref]))
    const origins: AtomicUnitChatOrigin[] = []
    for (const claim of input.claims) {
      for (const objectRefId of refsByClaim.get(claim.claim_id) ?? []) {
        const sourceRef = sourceById.get(objectRefId)
        if (!sourceRef) continue
        if (sourceRef.object_type === 'chat_message') {
          const messageId = stableUuid(stableChatMessageIdSchema, sourceRef.object_id)
          const message = messageId ? messageById.get(messageId) : null
          const threadId = stableUuid(stableChatThreadIdSchema, message?.thread_id)
          const thread = threadId ? authorizedThreads.get(threadId) : null
          if (!messageId || !message || !threadId || !thread) continue
          origins.push({
            claim_id: claim.claim_id,
            unit_ref: claim.unit_ref,
            source_object_ref_id: objectRefId,
            chat_thread_id: threadId,
            chat_message_id: messageId,
            chat_title: thread.title,
            origin_at: isoTimestamp(message.created_at),
          })
          continue
        }
        if (sourceRef.object_type === 'chat_thread') {
          const threadId = stableUuid(stableChatThreadIdSchema, sourceRef.object_id)
          const thread = threadId ? authorizedThreads.get(threadId) : null
          if (!threadId || !thread) continue
          origins.push({
            claim_id: claim.claim_id,
            unit_ref: claim.unit_ref,
            source_object_ref_id: objectRefId,
            chat_thread_id: threadId,
            chat_message_id: null,
            chat_title: thread.title,
            origin_at: isoTimestamp(thread.created_at),
          })
        }
      }
    }
    return origins.sort((left, right) =>
      left.claim_id.localeCompare(right.claim_id) ||
      left.source_object_ref_id.localeCompare(right.source_object_ref_id)
    )
  }
}

export interface AtomicUnitChatContextBrokerRunTelemetry {
  warn(fields: Record<string, unknown>, message: string): void
}

/**
 * The statuses a run can still be moved out of. The Broker's own terminal set is closed, so this is
 * its complement: exactly the states in which a run is still, as far as the table is concerned, in
 * flight -- which is precisely the state a half-written run is stuck in.
 */
const NON_TERMINAL_RUN_STATUSES: ToolBrokerRunStatus[] = [
  'created',
  'planning',
  'executing',
  'waiting_for_provider',
  'paginating',
  'cancel_requested',
]

/**
 * The error code written into a run whose outcome could not be recorded.
 *
 * It is deliberately NOT one of the injection's own fallback reasons: a reader must be able to tell
 * "the injection did not run, and here is why" from "the injection ran and we failed to write down
 * what it did". The second is a defect in this recorder, not a verdict about the turn.
 */
export const ATOMIC_UNIT_BROKER_RUN_OUTCOME_NOT_RECORDED_CODE = 'BROKER_RUN_OUTCOME_NOT_RECORDED'

/** The name a caught value reports, without assuming it is an Error. */
function errorName(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown'
}

/**
 * The driver-level code of a caught value, when it has one.
 *
 * A PostgreSQL rejection arrives as `name: 'error'` and carries everything that identifies it in
 * `code` -- so a report that logs only the name says "error" and names nothing. That is how a
 * constraint violation on this exact path stayed invisible: see issue 0951.
 */
function errorCode(error: unknown): string | null {
  if (typeof error !== 'object' || error === null) return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : null
}

/**
 * Explicit silence, for a caller that has its own reporting. Never the production default: a
 * recorder that swallows its failure into a no-op is a disclosure with no receiver, and the
 * Broker run it failed to write is exactly the record nobody can go looking for afterwards.
 */
const silentTelemetry: AtomicUnitChatContextBrokerRunTelemetry = {
  warn() {
    /* no-op */
  },
}

/**
 * The production sink. Same shape as the canonical loop's own failure report
 * (`loopLifecycle.ts:reportCanonicalAgentAtomicContextHostFailure`): one structured `console.warn`
 * carrying identifiers and an error NAME, never an error message, a payload, or item text.
 */
export const consoleAtomicUnitChatContextBrokerRunTelemetry: AtomicUnitChatContextBrokerRunTelemetry =
  {
    warn(fields, message) {
      console.warn(message, fields)
    },
  }

/** Broker-status of the run: `partial`/`completed`/`failed` are all terminal in the Broker. */
function brokerRunStatus(status: AtomicUnitChatContextBrokerRunInput['status']) {
  return status
}

export class ToolBrokerAtomicUnitChatContextRunRecorder implements AtomicUnitChatContextBrokerRunRecorder {
  constructor(
    private readonly runs: Pick<
      ToolBrokerRunService,
      'create' | 'transition' | 'attachAgentSessionRun'
    >,
    private readonly telemetry: AtomicUnitChatContextBrokerRunTelemetry = silentTelemetry
  ) {}

  /**
   * The composition production uses (`AtomicUnitProductionRuntime.composeAtomicUnitProductionRuntime`).
   * It defaults to the CONSOLE sink, not to silence: this factory is the only place the production
   * recorder is built, and until AU5 C13-a it handed the constructor `undefined`, which fell
   * through to `silentTelemetry` -- so every failed chat-context and injection run was dropped
   * without a line anywhere. Pass a telemetry explicitly to route it elsewhere or to silence it.
   */
  static forDatabase(
    db: Kysely<Database>,
    telemetry: AtomicUnitChatContextBrokerRunTelemetry = consoleAtomicUnitChatContextBrokerRunTelemetry
  ): ToolBrokerAtomicUnitChatContextRunRecorder {
    return new ToolBrokerAtomicUnitChatContextRunRecorder(
      new ToolBrokerRunService(db as Kysely<any>),
      telemetry
    )
  }

  async record(input: Readonly<AtomicUnitChatContextBrokerRunInput>): Promise<string | null> {
    return this.recordRun({
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      agent_session_id: input.agent_session_id,
      agent_session_run_id: input.agent_session_run_id,
      capability_id: input.capability_id,
      capability_version: input.capability_version,
      idempotency_prefix: 'atomic-chat-context',
      adapter_key: ATOMIC_UNIT_CHAT_CONTEXT_ADAPTER_KEY,
      adapter_version: ATOMIC_UNIT_CHAT_CONTEXT_ADAPTER_VERSION,
      normalized_schema_version: ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
      status: brokerRunStatus(input.status),
      status_message: `atomic semantic resolution ${input.coverage.status}`,
      intent: input.intent,
      coverage: input.coverage as unknown as Record<string, unknown>,
      metrics: {
        returned_count: input.coverage.returned_count,
        examined_count: input.coverage.examined_count,
        omitted_count: input.coverage.omitted_count,
      },
      error: input.coverage.fallback_reason
        ? {
            code: input.coverage.fallback_reason,
            message: 'Atomic semantic resolution fell back to legacy chat context.',
          }
        : null,
      failure_message: 'atomic chat-context Broker run could not be recorded',
    })
  }

  /**
   * AU5 C13-a: one run per turn carrying the canonical-agent injection envelope.
   *
   * The metrics mirror the three counts a reader is shown, so an operator reading `metrics_json`
   * sees the same numbers as the person reading the turn. `error_json` is written only for a real
   * fallback -- a governed `disabled` decision is an outcome, not an error.
   */
  async recordCanonicalAgentInjection(
    input: Readonly<AtomicUnitCanonicalAgentInjectionBrokerRunInput>
  ): Promise<string | null> {
    return this.recordRun({
      tenant_id: input.tenant_id,
      user_id: input.user_id,
      agent_session_id: input.agent_session_id,
      agent_session_run_id: input.agent_session_run_id,
      capability_id: input.capability_id,
      capability_version: input.capability_version,
      idempotency_prefix: 'atomic-canonical-agent-injection',
      adapter_key: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_KEY,
      adapter_version: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_VERSION,
      normalized_schema_version: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
      status: input.status,
      status_message: input.status_message,
      intent: input.intent,
      coverage: input.coverage as unknown as Record<string, unknown>,
      metrics: {
        included_unit_count: input.coverage.included_unit_count,
        omitted_item_count: input.coverage.omitted_item_count,
        omitted_unit_count: input.coverage.omitted_unit_count,
        prompt_budget_cap_chars: input.coverage.prompt_budget_cap_chars,
      },
      error: input.coverage.fallback_reason
        ? {
            code: input.coverage.fallback_reason,
            message: 'Atomic canonical-agent context injection did not run.',
          }
        : null,
      failure_message: 'atomic canonical-agent injection Broker run could not be recorded',
    })
  }

  /**
   * The one create-then-transition both adapters share. Never throws into the chat path.
   *
   * The two calls are caught SEPARATELY, because their failures are not the same event. A failed
   * create leaves nothing behind and nothing to go looking for. A failed transition leaves a row
   * that exists, sits in a non-terminal status, and carries an empty `coverage_json` -- which is
   * indistinguishable, to every reader of that table, from a run that is still in flight. Issue
   * 0951 is exactly that state, three times over, with no trace anywhere.
   *
   * So a failed transition is answered twice: once to telemetry, naming the run id and the stage,
   * and once INTO THE ROW, which is the only place a reader who was not watching the log will ever
   * look. If that second write fails too, it is reported rather than dropped.
   */
  private async recordRun(
    input: Readonly<{
      tenant_id: string
      user_id: string | null
      agent_session_id: string | null
      agent_session_run_id: string | null
      capability_id: string
      capability_version: string
      idempotency_prefix: string
      adapter_key: string
      adapter_version: string
      normalized_schema_version: string
      status: 'completed' | 'partial' | 'failed'
      status_message: string
      intent: Record<string, unknown>
      coverage: Record<string, unknown>
      metrics: Record<string, unknown>
      error: { code: string; message: string } | null
      failure_message: string
    }>
  ): Promise<string | null> {
    let runId: string
    try {
      const run = await this.runs.create({
        tenantId: input.tenant_id,
        requestedBy: input.user_id,
        agentSessionId: input.agent_session_id,
        agentSessionRunId: input.agent_session_run_id,
        idempotencyKey: `${input.idempotency_prefix}:${randomUUID()}`,
        surface: 'chat',
        capabilityId: input.capability_id,
        capabilityVersion: input.capability_version,
        adapterKey: input.adapter_key,
        adapterVersion: input.adapter_version,
        normalizedSchemaVersion: input.normalized_schema_version,
        intent: input.intent,
      })
      runId = run.id
    } catch (error) {
      this.telemetry.warn(
        {
          tenant_id: input.tenant_id,
          capability_id: input.capability_id,
          adapter_key: input.adapter_key,
          stage: 'create',
          error_name: errorName(error),
          error_code: errorCode(error),
        },
        input.failure_message
      )
      return null
    }

    try {
      await this.runs.transition({
        tenantId: input.tenant_id,
        runId,
        from: ['created'],
        to: input.status,
        statusMessage: input.status_message,
        coverage: input.coverage,
        metrics: input.metrics,
        // Only ever an OBJECT or absent, never an explicit `null`.
        //
        // `ToolBrokerRunService.transition` distinguishes the three: `undefined` leaves
        // `error_json` alone, an object writes it, and `null` is routed through `boundedJsonb`,
        // which renders a JS null as the jsonb literal `'null'` rather than as SQL NULL. The
        // `tool_broker_run_error_object` check constraint accepts SQL NULL or a jsonb object and
        // rejects a jsonb null, so passing `error: null` -- which this recorder did on every turn
        // the injection ran without a fallback reason -- made the transition raise 23514 and the
        // run stayed at `created`. Issue 0951; measured against a real store, not inferred.
        ...(input.error ? { error: input.error } : {}),
      })
      return runId
    } catch (error) {
      this.telemetry.warn(
        {
          tenant_id: input.tenant_id,
          capability_id: input.capability_id,
          adapter_key: input.adapter_key,
          broker_run_id: runId,
          stage: 'transition',
          intended_status: input.status,
          error_name: errorName(error),
          error_code: errorCode(error),
        },
        input.failure_message
      )
      await this.markRunOutcomeNotRecorded({
        tenant_id: input.tenant_id,
        capability_id: input.capability_id,
        adapter_key: input.adapter_key,
        run_id: runId,
        intended_status: input.status,
      })
      return null
    }
  }

  /**
   * Put the recorder's own failure into the run row, so the table stops lying by omission.
   *
   * The run is driven to `failed` from whatever non-terminal status it is stuck in, with an
   * `error_json` code that says the OUTCOME was not recorded -- not that the injection failed. The
   * coverage stays empty on purpose: this recorder has just proven it cannot write coverage, and a
   * half-believable one would be worse than none.
   */
  private async markRunOutcomeNotRecorded(
    input: Readonly<{
      tenant_id: string
      capability_id: string
      adapter_key: string
      run_id: string
      intended_status: 'completed' | 'partial' | 'failed'
    }>
  ): Promise<void> {
    try {
      await this.runs.transition({
        tenantId: input.tenant_id,
        runId: input.run_id,
        from: NON_TERMINAL_RUN_STATUSES,
        to: 'failed',
        statusMessage: `broker run outcome not recorded (intended ${input.intended_status})`,
        error: {
          code: ATOMIC_UNIT_BROKER_RUN_OUTCOME_NOT_RECORDED_CODE,
          message: 'The Broker run was created but its outcome could not be persisted.',
        },
      })
    } catch (error) {
      this.telemetry.warn(
        {
          tenant_id: input.tenant_id,
          capability_id: input.capability_id,
          adapter_key: input.adapter_key,
          broker_run_id: input.run_id,
          stage: 'mark_not_recorded',
          error_name: errorName(error),
          error_code: errorCode(error),
        },
        'atomic Broker run could not be marked as unrecorded either'
      )
    }
  }

  async attachAgentSessionRun(
    input: Readonly<{
      tenant_id: string
      broker_run_id: string
      agent_session_id: string | null
      agent_session_run_id: string
    }>
  ): Promise<void> {
    try {
      await this.runs.attachAgentSessionRun({
        tenantId: input.tenant_id,
        runId: input.broker_run_id,
        agentSessionId: input.agent_session_id,
        agentSessionRunId: input.agent_session_run_id,
      })
    } catch (error) {
      this.telemetry.warn(
        {
          tenant_id: input.tenant_id,
          broker_run_id: input.broker_run_id,
          stage: 'attach',
          error_name: errorName(error),
          error_code: errorCode(error),
        },
        'atomic chat-context Broker run could not be attached to its agent run'
      )
    }
  }
}
