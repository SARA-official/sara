import { sql } from 'kysely'
import { chatMemoryPassOwnsKnowledge, readChatMemoryPassFlags } from './memory-pass/ChatMemoryPassTrigger'
import {readMemoryPassFallback,type MemoryPassFallback} from './memory-pass/ChatMemoryPassFallback'
import type { Kysely } from 'kysely'
import { semanticMemoryLearningAllowed } from '../../settings/semantic-memory/SemanticMemoryLearningPolicy'

import type { Database } from '../../config/database'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_IDEMPOTENCY_PREFIX,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
  CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
  type ChatAtomicUnitMaterializationDispatchResult,
} from './ChatAtomicUnitMaterializationContract'
import { createAtomicUnitProductionRollout } from '../atomic-units/AtomicUnitProductionRollout'
import type { ChatAtomicUnitSourceRegistrationService } from './ChatAtomicUnitSourceRegistrationService'

export interface ChatAtomicUnitMaterializationTriggerInput {
  readonly tenantId: string
  readonly threadId: string
  readonly turnId: string
  readonly runId: string
  readonly sessionId: string
  readonly userMessageId: string
  readonly finalMessageId: string
  readonly requestedByUserId: string | null
  readonly discoveredCompletion?: Date
  readonly discoveryGeneration?: string
}

export interface ChatAtomicUnitMaterializationTrigger {
  dispatch(
    input: Readonly<ChatAtomicUnitMaterializationTriggerInput>
  ): Promise<ChatAtomicUnitMaterializationDispatchResult>
}

export interface ChatAtomicUnitMaterializationTriggerDependencies {
  readonly sourceRegistration: Pick<ChatAtomicUnitSourceRegistrationService, 'registerExplicitTurn'>
  readonly ledger: Pick<PreparedWorkLedgerService, 'ensure'>
  readonly shouldEnqueue?: (input: {
    readonly tenantId: string
    readonly capabilityId: string
    readonly capabilityVersion: string
  }) => Promise<boolean>
}

export class ChatAtomicUnitMaterializationTriggerService implements ChatAtomicUnitMaterializationTrigger {
  private readonly shouldEnqueue: NonNullable<
    ChatAtomicUnitMaterializationTriggerDependencies['shouldEnqueue']
  >

  constructor(
    private readonly db: Kysely<Database>,
    private readonly dependencies: ChatAtomicUnitMaterializationTriggerDependencies
  ) {
    this.shouldEnqueue = dependencies.shouldEnqueue ?? (async () => true)
  }

  async dispatch(
    input: Readonly<ChatAtomicUnitMaterializationTriggerInput>
  ): Promise<ChatAtomicUnitMaterializationDispatchResult> {
    return this.dispatchSource(input)
  }

  async dispatchMemoryPassFallback(input:Readonly<ChatAtomicUnitMaterializationTriggerInput>,passJobId:string) {
    const fallback=await readMemoryPassFallback(this.db,input,passJobId)
    if (!fallback) return {status:'skipped' as const,reason:'source_policy_blocked' as const}
    return this.dispatchSource(input,fallback)
  }

  private async dispatchSource(input:Readonly<ChatAtomicUnitMaterializationTriggerInput>,fallback?:MemoryPassFallback):Promise<ChatAtomicUnitMaterializationDispatchResult> {
    if (!input.requestedByUserId) return { status: 'skipped', reason: 'missing_actor' }
    if (
      !(await this.shouldEnqueue({
        tenantId: input.tenantId,
        capabilityId: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
        capabilityVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
      }))
    ) {
      return { status: 'skipped', reason: 'capability_disabled' }
    }

    if (!(await semanticMemoryLearningAllowed(this.db, input.tenantId, 'chat_statements'))) {
      return { status: 'skipped', reason: 'capability_disabled' }
    }
    const registration = await this.dependencies.sourceRegistration.registerExplicitTurn({
      tenantId: input.tenantId,
      threadId: input.threadId,
      turnId: input.turnId,
      runId: input.runId,
      finalMessageId: input.finalMessageId,
      userMessageId: input.userMessageId,
      ...(input.discoveredCompletion ? { discovery: {
        requestedByUserId: input.requestedByUserId,
        sessionId: input.sessionId,
        completedAt: input.discoveredCompletion,
        pendingGeneration: input.discoveryGeneration,
      } } : {}),
    })
    if (!registration.ok) {
      return { status: 'skipped', reason: registration.reason ?? 'source_not_registered' }
    }
    if (!registration.delivery.eligible_user_message_ids.includes(input.userMessageId)) {
      return { status: 'skipped', reason: 'source_not_registered' }
    }

    const source = await this.db
      .selectFrom('object_ref')
      .select([
        'id',
        'source_hash',
        'source_version',
        'no_ai_usage',
        'deleted_at',
        'creator_user_id',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', 'chat_message')
      .where('object_id', '=', input.userMessageId)
      .executeTakeFirst()
    if (!source || source.creator_user_id !== input.requestedByUserId) {
      return { status: 'skipped', reason: 'source_not_registered' }
    }
    if (source.no_ai_usage || source.deleted_at) {
      return { status: 'skipped', reason: 'source_policy_blocked' }
    }

    const passFlags = await readChatMemoryPassFlags(this.db, input.tenantId)
    if (!fallback && chatMemoryPassOwnsKnowledge(passFlags)) return {status:'skipped',reason:'memory_pass_owns_knowledge'}
    const envelope = await this.dependencies.ledger.ensure({
      ...(!fallback && passFlags.enabled ? { runAfter: new Date(Date.now() + 45_000) } : {}),
      tenantId: input.tenantId,
      objectRefId: source.id,
      // An agent-session run is trace context, not a Tool Broker run. The
      // parent column has a tenant-scoped FK to tool_broker_run and must stay
      // null unless work was actually spawned by a broker run.
      parentBrokerRunId: null,
      sourceJobTable: 'chat_turn',
      sourceJobId: input.turnId,
      lane: 'prepared.atomic_unit',
      requirementKey: 'atomic_units',
      requirementProfileKey: 'chat',
      requirementVariant: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
      requirementDependencyKeys: [],
      sourceHash: source.source_hash,
      sourceVersion: source.source_version,
      processingRevision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
      jobVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
      idempotencyKey: `${CHAT_ATOMIC_UNIT_MATERIALIZATION_IDEMPOTENCY_PREFIX}${source.id}:${source.source_version}:${CHAT_ATOMIC_UNIT_PROCESSING_REVISION}${fallback?`:memory-pass-fallback:${fallback.pass_job_id}`:''}`,
      priorityClass: 'p2',
      maxAttempts: 3,
      traceId: input.runId,
      metrics: {
        schema: 'sara.chat.atomic-unit-materialization-job.v1',
        capability_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
        capability_version: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
        profile_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
        source_version: source.source_version,
        processing_revision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
        tenant_id: input.tenantId,
        thread_id: input.threadId,
        turn_id: input.turnId,
        run_id: input.runId,
        session_id: input.sessionId,
        user_message_id: input.userMessageId,
        final_message_id: input.finalMessageId,
        requested_by_user_id: input.requestedByUserId,
        // Persist the pass's server-selected identities alongside its existing fallback receipt.
        ...(fallback?{memory_pass_fallback:{...fallback,
          ...(fallback.candidate_unit_ids ? {candidate_unit_ids:[...fallback.candidate_unit_ids]} : {})}}:{}),
      },
    })

    if (passFlags.enabled && !fallback) {
      // The pass may have finished before this extraction job was enqueued.
      await this.db.updateTable('prepared_job').set({run_after: new Date()})
        .where('tenant_id','=',input.tenantId).where('id','=',envelope.id)
        .where('status','in',['pending','retry_scheduled'])
        .where(sql<boolean>`exists (select 1 from prepared_job pass where pass.tenant_id=${input.tenantId}::uuid
          and pass.source_job_table='chat_turn' and pass.source_job_id=${input.turnId}::text
          and pass.job_version='chat_memory_pass' and pass.status in ('completed','skipped','permanent_error'))`).execute()
    }
    return {
      status: 'queued',
      preparedJobId: envelope.id,
      idempotent: envelope.attempt > 0,
    }
  }
}

export function createChatAtomicUnitMaterializationTrigger(
  db: Kysely<Database>,
  sourceRegistration: Pick<ChatAtomicUnitSourceRegistrationService, 'registerExplicitTurn'>
) {
  const rollout = createAtomicUnitProductionRollout(db)
  return new ChatAtomicUnitMaterializationTriggerService(db, {
    sourceRegistration,
    ledger: new PreparedWorkLedgerService(db),
    shouldEnqueue: ({ tenantId, capabilityId, capabilityVersion }) =>
      rollout.isExecutionAllowed(
        {
          tenant_id: tenantId,
          capability_id: capabilityId,
          capability_version: capabilityVersion,
        },
        'materializer'
      ),
  })
}
