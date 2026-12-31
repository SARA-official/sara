import { readCorrectedUnitSourcesPage } from '../../db/repositories/atomicUnitCorrectedSources'
import { emailMessageCorrespondencePredicate } from '../MailIdentityService'
import { randomUUID } from 'node:crypto'
import {
  providerBudgetSourceFields, providerBudgetSourceFromJob,
  withProviderBudgetSource,
} from '../../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { Kysely, sql } from 'kysely'
import { isEmbeddingRuntimeMissing } from '../../ai-runtime/ModelRuntimeAccessor'
import { getDatabase } from '../../config/database'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { mailboxReadSourcePredicate } from '../MailboxReadAccess'
import { readMailRetrievalReadmissionRevision } from '../email-index/EmailVerdict'
import { artifactRenderBackingExclusionPredicate } from '../../artifacts/assetBackingScope'
import { ownerChatTopicSourcePredicate } from '../ProactivePrivacy'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import {
  mailAttachmentAssetAccessPredicate,
  resolvePreparedObjectMailboxAccess,
} from '../prepared-metadata/PreparedObjectReadService'
import type { Database, PreparedJobPriorityClass } from '../../config/database'
import { PreparedChunkService, assertPreparedSourceCurrent, EMAIL_SPEAKER_CHUNKER, readPreparedEmailSpeakerGeneration } from './PreparedChunkService'
import {
  preparedNativeTextQuery,
  withPreparedSourceStatementTimeout,
} from './PreparedSourceVisibility'
import {
  PreparedAtomicUnitRepresentationService,
  ATOMIC_REPRESENTATION_JOB_VERSION,
  PreparedWorkerDrainYield,
  isPreparedWorkerDrainYield,
} from './PreparedAtomicUnitRepresentationService'
import { EMAIL_SOURCE_EMBEDDING_VERSION, PreparedEmbeddingService } from './PreparedEmbeddingService'
import {
  PREPARED_RETRIEVAL_INDEX_VERSION,
  PreparedRetrievalIndexService,
} from './PreparedRetrievalIndexService'
import {
  getPreparationLaneOperationalPolicy,
  type PreparationLaneId,
  type PreparationRequirementKey,
  PREPARATION_LANE_REGISTRY_HASH,
} from './PreparationLaneRegistry'
import { PreparedObjectReadinessService } from './PreparedObjectReadinessService'
import { preparationFingerprint } from './PreparationRequirementPlanner'
import { TENANT_WORKSPACE_KEY } from '../atomic-units/AtomicUnitStoreDomain'
import { DOOR_REPRESENTATION_DELIVERY, requireKnowledgeDoorMembership, requireDoorDeliverySource } from '../../db/repositories/atomicUnitPrepared'
import { PreparedWorkLedgerService, type PreparedWorkEnvelopeV1 } from './PreparedWorkLedgerService'
import { ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION } from './PreparedAtomicUnitCorrectionRepresentation'

import {
  isAfterBackgroundProcessingCutoff,
  resolveBackgroundProcessingCutoff,
} from '../../workers/processingCutoff'
import { PREPARED_ADVANCE_ARRIVAL_DISPATCH_PREFIX } from '../../heartbeat/preparedAdvanceRefill'

const CHUNK_JOB_VERSION = 'prepared-chunker.v2.complete'
export const EMBEDDING_JOB_VERSION = 'prepared-embedding.v1'

export type PreparedRetrievalArrivalInput = {
  tenantId: string
  userId: string
  /** Explicit repair replay may revive the exact cancelled job, under the existing ledger fence. */
  reactivateCancelled?: boolean
} & (
  | { objectType: 'asset'; objectId: string; assetVersionId: string }
  | { objectType: 'email_message'; objectId: string }
  | { objectType: 'chat_message'; objectId: string; recoverTopicSearchSource?: true }
)

export interface PreparedRetrievalArrivalResult {
  outcome: 'queued' | 'unchanged' | 'blocked' | 'not_ready' | 'source_changed'
  preparedJobId: string | null
  reason?: string
}

/** Only a dispatcher hint: the background worker still owns discovery, scope and claims. */
export async function wakePreparedAdvanceAfterArrival(): Promise<void> {
  if (getCapturedRuntimeEnvironmentIfPresent() !== 'demo') return
  try {
    const cutoff = process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    resolveBackgroundProcessingCutoff({ cutoff, required: true })
    const { createHeartbeatHealthStore } = await import('../../heartbeat/healthStore')
    const tick = await createHeartbeatHealthStore(getDatabase()).getLatestTick()
    // Core and the chat worker deliberately have HEARTBEAT_ENABLED=false. Attribute the hint
    // to the real background scheduler, rather than enabling a scheduler in either producer.
    if (!tick || tick.config.enabled !== true ||
      !Array.isArray(tick.config.enabled_lanes) ||
      !tick.config.enabled_lanes.includes('prepared.advance') ||
      !isAfterBackgroundProcessingCutoff(tick.started_at, cutoff)) return
    const { enqueueHeartbeatDispatchTask } = await import('../../heartbeat/tickJob')
    await enqueueHeartbeatDispatchTask({
      worker_id: tick.worker_id,
      tick_number: tick.tick_number,
      tick_started_at: tick.started_at.toISOString(),
      task: 'prepared.advance',
      // Reuse refill accounting for supplemental batches, including dispatcher failure paths.
      trigger: 'executor_capacity_refill',
    }, `${PREPARED_ADVANCE_ARRIVAL_DISPATCH_PREFIX}${randomUUID()}`)
  } catch {
    // Arrival is already durable; a missing tick/queue must not turn its commit into a failure.
    console.warn('[prepared-work] Arrival wakeup unavailable; the minute tick will recover')
  }
}

/** The first memory pass runs outside the prepared executor. Signal its
 * committed dependencies as one arrival, including reused pending jobs. */
export async function wakePendingMemoryRepresentations(
  db: Kysely<Database>,
  input: { tenantId: string; preparedJobIds: readonly string[] },
): Promise<void> {
  if (!input.preparedJobIds.length) return
  try {
    if (getCapturedRuntimeEnvironmentIfPresent() !== 'demo') return
    const due = await db.selectFrom('prepared_job').select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('id', 'in', [...new Set(input.preparedJobIds)])
      .where('lane', '=', 'prepared.embedding')
      .where('job_version', '=', ATOMIC_REPRESENTATION_JOB_VERSION)
      .where('requirement_id', 'is', null)
      .where('status', '=', 'pending')
      .where('run_after', '<=', new Date())
      .limit(1).executeTakeFirst()
    if (due) await wakePreparedAdvanceAfterArrival()
  } catch {
    // Discovery owns all claims and retries even if this optional hint fails.
    console.warn('[prepared-work] Memory representation wakeup unavailable; the minute tick will recover')
  }
}

function arrivalError(error: unknown): PreparedRetrievalArrivalResult {
  const reason = error instanceof Error ? error.message : ''
  if (reason === 'STALE_SOURCE_HASH' || reason === 'STALE_SOURCE_IDENTITY') {
    return { outcome: 'source_changed', preparedJobId: null, reason }
  }
  if (reason === 'POLICY_SOURCE_UNAVAILABLE' || reason === 'POLICY_TENANT_MISMATCH') {
    return { outcome: 'blocked', preparedJobId: null, reason }
  }
  throw error
}

/** Durable retrieval-only arrival; no inline embedding or semantic materialization. */
export async function ensurePreparedRetrievalArrival(
  input: PreparedRetrievalArrivalInput
): Promise<PreparedRetrievalArrivalResult> {
  const context = getDatabaseTenantContext()
  if (context?.tenantId && context.tenantId !== input.tenantId) {
    return { outcome: 'blocked', preparedJobId: null, reason: 'POLICY_TENANT_MISMATCH' }
  }
  if (context?.userId && context.userId !== input.userId) {
    return { outcome: 'blocked', preparedJobId: null, reason: 'POLICY_ACTOR_MISMATCH' }
  }
  const result = await runWithDatabaseTenantContext(
    { ...context, tenantId: input.tenantId, userId: input.userId },
    () => new PreparedRetrievalPipelineService(getDatabase()).ensureArrival(input)
  ).catch(arrivalError)
  if (result.outcome === 'queued' && result.preparedJobId) {
    await wakePreparedAdvanceAfterArrival()
  }
  return result
}

/** Current private, ordinary conversation sources available to this owner's topic search. */
export function ownerChatTopicSourceQuery(
  db: Kysely<Database>, input: { tenantId: string; userId: string }, category?: 'dev_control'
) {
  return db.selectFrom('chat_messages as message')
    .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
    .where(ownerChatTopicSourcePredicate({ ...input, threadAlias: 'thread', messageAlias: 'message', category }))
}

export type PreparedRetrievalPipelineLane =
  | 'prepared.chunk'
  | 'prepared.embedding'
  | 'prepared.retrieval_index'

export interface PreparedRetrievalPipelineExecutionResult {
  preparedJobId: string
  lane: PreparedRetrievalPipelineLane
  completed: boolean
  nextPreparedJobId: string | null
  metrics: Record<string, unknown>
}

function isPipelineLane(value: string): value is PreparedRetrievalPipelineLane {
  return ['prepared.chunk', 'prepared.embedding', 'prepared.retrieval_index'].includes(value)
}

export class PreparedRetrievalPipelineService {
  private readonly ledger: PreparedWorkLedgerService
  private readonly chunker: PreparedChunkService
  private readonly embeddings: PreparedEmbeddingService
  private readonly retrievalIndex: PreparedRetrievalIndexService
  private readonly readiness: PreparedObjectReadinessService

  constructor(private readonly db: Kysely<Database>) {
    this.ledger = new PreparedWorkLedgerService(db)
    this.chunker = new PreparedChunkService(db)
    this.embeddings = new PreparedEmbeddingService(db)
    this.retrievalIndex = new PreparedRetrievalIndexService(db)
    this.readiness = new PreparedObjectReadinessService(db)
  }

  private correctionUnitId(metrics: Record<string, unknown>): string {
    const value = metrics.atomic_correction_unit_id
    if (typeof value !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value))
      throw new Error('ATOMIC_CORRECTION_REPRESENTATION_SCOPE_REQUIRED')
    return value
  }

  /** Explicit current-unit indexing; does not satisfy source embeddings or materialize units. */
  async ensureRepresentations(input: {
    tenantId: string
    objectRefId: string
    operationId?: string
    doorActorId?: string
    sourceHash?: string
    correctionUnitId?: string
    priorityClass?: PreparedJobPriorityClass
  }) {
    const current = await new PreparedAtomicUnitRepresentationService(this.db).generation(input)
    if (!current.hasCurrentHeads) return null
    const runtime = await this.embeddings.resolveRuntimeForObject(input)
    const identity = [
      input.correctionUnitId ? ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION : ATOMIC_REPRESENTATION_JOB_VERSION,
      input.operationId ?? 'current-generation',
      input.objectRefId,
      current.source.source_hash,
      current.source.source_identity,
      current.generation,
      runtime.provider,
      runtime.model,
      runtime.version,
    ].join(':')
    return this.ledger.ensure({
      ...input,
      lane: 'prepared.embedding',
      requirementKey: null,
      sourceHash: current.source.source_hash,
      jobVersion: input.correctionUnitId ? ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION : ATOMIC_REPRESENTATION_JOB_VERSION,
      idempotencyKey: identity,
      priorityClass: input.priorityClass ?? 'p3',
      maxAttempts: getPreparationLaneOperationalPolicy('prepared.embedding').retry.maxAttempts,
      metrics: {
        source_identity: current.source.source_identity,
        atomic_unit_generation: current.generation,
        ...(input.doorActorId ? {
          door_actor_id: input.doorActorId,
          door_provider: runtime.provider, door_model: runtime.model, door_model_version: runtime.version,
        } : {}),
        ...providerBudgetSourceFields(input.tenantId),
        ...(input.correctionUnitId ? {
          atomic_correction_unit_id: input.correctionUnitId,
          reason: 'explicit_user_correction',
        } : {}),
      },
    })
  }

  /** Bounded replay and post-commit arrival share the canonical exact-unit indexing path. */
  async ensureCorrectedUnitRepresentation(input: { tenantId: string; unitId: string }) {
    const context = getDatabaseTenantContext()
    if (context?.tenantId && context.tenantId !== input.tenantId) throw new Error('POLICY_TENANT_MISMATCH')
    const lineage = await collectRepositoryPages(after => readCorrectedUnitSourcesPage(this.db, input, after))
    const jobs = []
    for (const source of lineage.rows) {
      if (context?.userId && context.userId !== source.actor_user_id)
        throw new Error('POLICY_CORRECTION_ACTOR_MISMATCH')
      const job = await runWithDatabaseTenantContext({ ...context, tenantId: input.tenantId,
        userId: source.actor_user_id }, () => this.ensureRepresentations({
        tenantId: input.tenantId, objectRefId: source.object_ref_id, correctionUnitId: input.unitId,
      }))
      if (job) jobs.push(job)
    }
    return jobs
  }

  async ensureArrival(
    input: PreparedRetrievalArrivalInput
  ): Promise<PreparedRetrievalArrivalResult> {
    const context = getDatabaseTenantContext()
    if (context?.tenantId && context.tenantId !== input.tenantId) {
      return { outcome: 'blocked', preparedJobId: null, reason: 'POLICY_TENANT_MISMATCH' }
    }
    if (context?.userId && context.userId !== input.userId) {
      return { outcome: 'blocked', preparedJobId: null, reason: 'POLICY_ACTOR_MISMATCH' }
    }
    const actor = await this.db
      .selectFrom('user_profiles')
      .select('user_id')
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .executeTakeFirst()
    if (!actor) return { outcome: 'blocked', preparedJobId: null, reason: 'POLICY_ACTOR_UNAVAILABLE' }
    if (input.objectType === 'chat_message') {
      return this.ensureChatArrival(input).catch(arrivalError)
    }
    const access = await resolvePreparedObjectMailboxAccess(this.db, { ...input, use: 'processing' })
    let ownerUserId: string | null
    let sourceProvider: string | null = null
    let sourceAccountId: string | null = null
    let sourceExternalId: string | null = null
    let sourcePayload: Record<string, unknown>
    if (input.objectType === 'asset') {
      const asset = await this.db
        .selectFrom('assets as asset')
        .innerJoin('asset_versions as version', (join) =>
          join
            .onRef('version.asset_id', '=', 'asset.id')
            .onRef('version.version_number', '=', 'asset.current_version')
        )
        .select([
          'asset.owner_id',
          'asset.title',
          'asset.current_version',
          'asset.mime',
          'version.id as version_id',
          'version.checksum',
        ])
        .where('asset.tenant_id', '=', input.tenantId)
        .where('asset.id', '=', input.objectId)
        .where('asset.deleted_at', 'is', null)
        .where('asset.status', '!=', 'deleted')
        .where('version.status', '!=', 'deleted')
        .where('asset.no_ai_usage', '=', false)
        .where('asset.work_capture_id', 'is', null)
        .where('version.deleted_at', 'is', null)
        .where(artifactRenderBackingExclusionPredicate('asset.id'))
        .where(
          mailAttachmentAssetAccessPredicate(
            { tenantId: 'asset.tenant_id', assetId: 'asset.id' },
            access
          )
        )
        .executeTakeFirst()
      if (!asset) return { outcome: 'blocked', preparedJobId: null }
      if (asset.version_id !== input.assetVersionId)
        return { outcome: 'source_changed', preparedJobId: null }
      ownerUserId = asset.owner_id
      sourcePayload = {
        current_version: asset.current_version,
        current_asset_version_id: asset.version_id,
        current_checksum: asset.checksum,
        title: asset.title,
        mime: asset.mime,
      }
    } else {
      const message = await this.db
        .selectFrom('email_message as message')
      .where(emailMessageCorrespondencePredicate('message'))
        .select([
          'message.user_id',
          'message.source_provider',
          'message.source_account_id',
          'message.source_object_id',
          'message.body_hash',
          'message.subject',
          'message.thread_id',
          'message.received_at',
          'message.sent_at',
        ])
        .where('message.tenant_id', '=', input.tenantId)
        .where('message.id', '=', input.objectId)
        .where('message.deleted_at', 'is', null)
        .where(
          mailboxReadSourcePredicate(
            {
              tenantId: 'message.tenant_id',
              ownerUserId: 'message.user_id',
              sourceAccountId: 'message.source_account_id',
            },
            input.userId
          )
        )
        .executeTakeFirst()
      if (!message) return { outcome: 'blocked', preparedJobId: null }
      ownerUserId = message.user_id
      sourceProvider = message.source_provider
      sourceAccountId = message.source_account_id
      sourceExternalId = message.source_object_id
      sourcePayload = {
        body_hash: message.body_hash,
        subject: message.subject,
        thread_id: message.thread_id,
        received_at: message.received_at?.toISOString() ?? null,
        sent_at: message.sent_at?.toISOString() ?? null,
      }
    }
    // Insert-only canonical reference creation never calls enrichment/atomic registration.
    const ref = await new PreparedObjectMetadataService(this.db).createObjectRefIfMissing({
      tenantId: input.tenantId,
      objectType: input.objectType,
      objectId: input.objectId,
      sourceKind: sourceProvider ? 'provider_synced' : 'user_created',
      sourceProvider,
      sourceAccountId,
      sourceExternalId,
      ownerUserId,
      sourcePayload,
    })
    const source = await assertPreparedSourceCurrent(this.db, { use: 'processing',
      tenantId: input.tenantId,
      objectRefId: ref.objectRefId,
    })
    if (
      input.objectType === 'asset' &&
      source.source_identity?.split(':')[0] !== input.assetVersionId
    ) {
      return { outcome: 'source_changed', preparedJobId: null }
    }
    if (
      !(await this.hasNativeText(
        input.tenantId,
        ref.objectRefId,
        input.objectType === 'asset' ? input.assetVersionId : undefined
      ))
    ) {
      return { outcome: 'not_ready', preparedJobId: null }
    }
    const next = await this.ensureNext({
      tenantId: input.tenantId,
      objectRefId: ref.objectRefId,
      expectedSourceIdentity: source.source_identity,
      reactivateCancelled: input.reactivateCancelled,
    })
    return { outcome: next ? 'queued' : 'unchanged', preparedJobId: next?.id ?? null }
  }

  private async ensureChatArrival(input: Extract<PreparedRetrievalArrivalInput, { objectType: 'chat_message' }>)
    : Promise<PreparedRetrievalArrivalResult> {
    const { registerCanonicalChatMessageSource } = await import('../chat/ChatAtomicUnitSourceRegistrationService')
    const registered = await registerCanonicalChatMessageSource(this.db, {
      tenantId: input.tenantId, userId: input.userId, messageId: input.objectId,
      ...(input.recoverTopicSearchSource ? { recoverTopicSearchSource: true } : {}),
    })
    if (!registered.ok) return { outcome: 'blocked', preparedJobId: null, reason: registered.issue }
    const source = await assertPreparedSourceCurrent(this.db, { use: 'processing',
      tenantId: input.tenantId, objectRefId: registered.objectRefId, sourceHash: registered.sourceHash,
    })
    if (!(await this.hasNativeText(input.tenantId, registered.objectRefId))) {
      return { outcome: 'not_ready', preparedJobId: null, reason: 'CHAT_NATIVE_TEXT_UNAVAILABLE' }
    }
    const next = await this.ensureNext({
      tenantId: input.tenantId, objectRefId: registered.objectRefId,
      expectedSourceHash: registered.sourceHash, expectedSourceIdentity: source.source_identity,
      ...(input.reactivateCancelled ? { reactivateCancelled: true } : {}),
    })
    return { outcome: next ? 'queued' : 'unchanged', preparedJobId: next?.id ?? null }
  }

  private async hasNativeText(
    tenantId: string,
    objectRefId: string,
    assetVersionId?: string
  ): Promise<boolean> {
    const result = await withPreparedSourceStatementTimeout(
      this.db,
      { tenantId, objectRefId, check: 'native_text' },
      (db) => preparedNativeTextQuery(db, { tenantId, objectRefId, assetVersionId }).executeTakeFirst()
    )
    return Boolean(result)
  }

  async discoverRunnable(input: {
    tenantIds?: string[] | null
    limit: number
    now?: Date
  }): Promise<
    Array<{
      id: string
      tenantId: string
      objectRefId: string
      lane: PreparedRetrievalPipelineLane
    }>
  > {
    if (input.tenantIds?.length === 0) return []
    let query = this.db
      .selectFrom('prepared_job as job')
      .innerJoin('prepared_object_requirement as requirement', (join) =>
        join
          .onRef('requirement.tenant_id', '=', 'job.tenant_id')
          .onRef('requirement.id', '=', 'job.requirement_id')
      )
      .innerJoin('object_ref as object_ref', (join) =>
        join
          .onRef('object_ref.tenant_id', '=', 'job.tenant_id')
          .onRef('object_ref.id', '=', 'job.object_ref_id')
      )
      .select(['job.id', 'job.tenant_id', 'job.object_ref_id', 'job.lane'])
      .where('job.lane', 'in', ['prepared.chunk', 'prepared.embedding', 'prepared.retrieval_index'])
      .where('job.status', 'in', ['pending', 'retry_scheduled'])
      .where('job.run_after', '<=', input.now ?? new Date())
      .where('requirement.is_current', '=', true)
      .where('requirement.state', '=', 'pending')
      .where('requirement.policy_status', '=', 'allowed')
      .where('object_ref.deleted_at', 'is', null)
      .where('object_ref.no_ai_usage', '=', false)
      .whereRef('object_ref.source_hash', '=', 'job.source_hash')
      .orderBy('job.priority_class', 'asc')
      .orderBy('job.created_at', 'asc')
      .limit(Math.max(1, Math.min(input.limit, 100)))
    if (input.tenantIds?.length) {
      query = query.where('job.tenant_id', 'in', input.tenantIds)
    }
    const rows = await query.execute()
    return rows
      .filter(
        (
          row
        ): row is typeof row & {
          object_ref_id: string
          lane: PreparedRetrievalPipelineLane
        } => Boolean(row.object_ref_id && isPipelineLane(row.lane))
      )
      .map((row) => ({
        id: row.id,
        tenantId: row.tenant_id,
        objectRefId: row.object_ref_id,
        lane: row.lane,
      }))
  }

  async ensureNext(input: {
    tenantId: string
    objectRefId: string
    priorityClass?: PreparedJobPriorityClass
    parentBrokerRunId?: string | null
    traceId?: string | null
    expectedSourceIdentity?: string | null
    expectedSourceHash?: string
    reactivateCancelled?: boolean
  }): Promise<PreparedWorkEnvelopeV1 | null> {
    const objectRef = await this.db
      .selectFrom('object_ref')
      .select(['source_hash', 'no_ai_usage', 'deleted_at'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectRefId)
      .executeTakeFirstOrThrow()
    if (objectRef.deleted_at || objectRef.no_ai_usage) return null
    if (input.expectedSourceHash && input.expectedSourceHash !== objectRef.source_hash) return null

    const states = await this.db
      .selectFrom('prepared_object_requirement')
      .select([
        'requirement_key',
        'state',
        'readiness_status',
        'config_fingerprint',
        'lane_variant',
        'output_fingerprint',
        'output_verified_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRefId)
      .where('is_current', '=', true)
      .where('source_hash', '=', objectRef.source_hash)
      .where('registry_hash', '=', PREPARATION_LANE_REGISTRY_HASH)
      .execute()
    const ready = (key: PreparationRequirementKey, variant?: string, config?: string) =>
      states.some(
        (state) =>
          state.requirement_key === key &&
          state.state === 'satisfied' &&
          state.readiness_status === 'ready' &&
          Boolean(state.output_fingerprint && state.output_verified_at) &&
          (!config || state.config_fingerprint === preparationFingerprint({ version: config })) &&
          (!variant || state.lane_variant === variant)
      )
    const source = await assertPreparedSourceCurrent(this.db, { use: 'processing',
      ...input,
      sourceHash: objectRef.source_hash,
    })
    const sourceIdentity = source.source_identity
    const speakerGeneration = source.object_type === 'email_message'
      ? await readPreparedEmailSpeakerGeneration(this.db, { use: 'processing', tenantId: input.tenantId,
          emailId: source.object_id, sourceOwnerUserId: source.owner_user_id ?? source.creator_user_id })
      : null
    const readmissionRevision = source.object_type === 'email_message'
      ? await readMailRetrievalReadmissionRevision(this.db, input.tenantId, source.object_id)
      : null
    const chunkJobVersion = speakerGeneration ? EMAIL_SPEAKER_CHUNKER : CHUNK_JOB_VERSION
    // Refresh mail chunks as well, so the new embedding generation cannot reuse invisible chunks.
    const configFor = (version: string) => `${version}:${sourceIdentity ?? 'canonical'}${speakerGeneration ? `:speaker:${speakerGeneration}:email-embedding.v${EMAIL_SOURCE_EMBEDDING_VERSION}` : ''}${readmissionRevision ? `:mail-admission:${readmissionRevision}` : ''}`
    // Current verified chunks subsume text readiness. Source identity/no-AI/deletion have
    // already been checked above; no need to re-read every possible native source family.
    const chunksReady = ready('chunks', 'default', configFor(chunkJobVersion))
    const textReady = ready('text')
    const nativeText = Boolean(speakerGeneration) || (!chunksReady && !textReady
      ? await this.hasNativeText(input.tenantId, input.objectRefId)
      : false)
    if (!chunksReady && !textReady && !nativeText) return null

    if (!chunksReady) {
      return this.ensureLane({
        ...input,
        sourceHash: objectRef.source_hash,
        lane: 'prepared.chunk',
        requirementKey: 'chunks',
        variant: 'default',
        jobVersion: chunkJobVersion,
        configVersion: configFor(chunkJobVersion),
        sourceIdentity,
        // Native source text exists now; no extraction job or fictitious text completion is needed.
        requirementDependencyKeys: nativeText ? [] : undefined,
      })
    }
    const embeddingRuntime = await this.embeddings.resolveRuntimeForObject({
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
      sourceHash: objectRef.source_hash,
      sourceChunks: true,
    })
    const embeddingVariant = `${embeddingRuntime.provider}:${embeddingRuntime.model}@${embeddingRuntime.version}`
    if (!ready('embeddings', embeddingVariant, configFor(EMBEDDING_JOB_VERSION))) {
      return this.ensureLane({
        ...input,
        sourceHash: objectRef.source_hash,
        lane: 'prepared.embedding',
        requirementKey: 'embeddings',
        variant: embeddingVariant,
        jobVersion: EMBEDDING_JOB_VERSION,
        configVersion: configFor(EMBEDDING_JOB_VERSION),
        // This stage is emitted only after the exact upstream generation is verified above.
        requirementDependencyKeys: [],
        sourceIdentity,
        modelVersion: `${embeddingRuntime.model}@${embeddingRuntime.version}`,
        providerKey: embeddingRuntime.provider,
        modelKey: embeddingRuntime.model,
      })
    }
    const indexVariant = `${PREPARED_RETRIEVAL_INDEX_VERSION}:${embeddingVariant}:${chunkJobVersion}`
    if (!ready('retrieval_index', indexVariant, configFor(PREPARED_RETRIEVAL_INDEX_VERSION))) {
      return this.ensureLane({
        ...input,
        sourceHash: objectRef.source_hash,
        lane: 'prepared.retrieval_index',
        requirementKey: 'retrieval_index',
        variant: indexVariant,
        jobVersion: PREPARED_RETRIEVAL_INDEX_VERSION,
        configVersion: configFor(PREPARED_RETRIEVAL_INDEX_VERSION),
        requirementDependencyKeys: [],
        sourceIdentity,
        providerKey: embeddingRuntime.provider,
        modelKey: embeddingRuntime.model,
      })
    }
    return null
  }

  async execute(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
  }): Promise<PreparedRetrievalPipelineExecutionResult> {
    const row = await this.db
      .selectFrom('prepared_job')
      .select(['lane'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.preparedJobId)
      .executeTakeFirstOrThrow()
    if (!isPipelineLane(row.lane)) throw new Error(`UNSUPPORTED_PREPARED_LANE: ${row.lane}`)
    const policy = getPreparationLaneOperationalPolicy(row.lane)
    const claim = await this.ledger.claim({
      tenantId: input.tenantId,
      preparedJobId: input.preparedJobId,
      workerId: input.workerId,
      leaseSeconds: policy.timeoutSeconds,
    })
    if (!claim.claimed || !claim.envelope) {
      throw new Error(`PREPARED_JOB_NOT_CLAIMED: ${claim.reason}`)
    }
    return this.executeClaimed({
      tenantId: input.tenantId,
      preparedJobId: input.preparedJobId,
      workerId: input.workerId,
      leaseGeneration: claim.envelope.leaseGeneration,
    })
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedRetrievalPipelineExecutionResult> {
    const job = await this.db
      .selectFrom('prepared_job')
      .select([
        'lane',
        'source_job_table',
        'source_job_id',
        'job_version',
        'object_ref_id',
        'source_hash',
        'priority_class',
        'parent_broker_run_id',
        'metrics_json',
        'source_version',
        'processing_revision',
        'created_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.preparedJobId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.workerId)
      .where('lease_generation', '=', String(input.leaseGeneration))
      .executeTakeFirstOrThrow()
    const { object_ref_id: objectRefId, lane } = job
    if (!objectRefId || !isPipelineLane(lane)) {
      throw new Error(`UNSUPPORTED_PREPARED_LANE: ${lane}`)
    }
    const isCorrectionRepresentation = job.job_version === ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION
    const isRepresentation = lane === 'prepared.embedding' &&
      (isCorrectionRepresentation || job.job_version === ATOMIC_REPRESENTATION_JOB_VERSION)

    const isDelivery = job.job_version === DOOR_REPRESENTATION_DELIVERY
    const actor = job.metrics_json.door_actor_id
    const withDoorActor = async <T>(execute: () => Promise<T>): Promise<T> => {
      if (!isDelivery && actor === undefined) return execute()
      if (typeof actor !== 'string' || !actor || lane !== 'prepared.embedding' ||
          (!isDelivery && !isRepresentation)) throw new Error('KNOWLEDGE_DOOR_DELIVERY_SCOPE_INVALID')
      // Never inherit a platform worker's privileges or a cached request decision.
      const tenantId = input.tenantId
      return runWithDatabaseTenantContext({ tenantId, userId: actor }, async () => {
        const tenantRole = await requireKnowledgeDoorMembership(this.db, tenantId, actor)
        return runWithDatabaseTenantContext({ tenantId, userId: actor, tenantRole }, execute)
      })
    }

    // This exact job's first admission owns its budget source, including worker successors.
    const origin = providerBudgetSourceFromJob(input.tenantId, job.metrics_json)
    const result: PreparedRetrievalPipelineExecutionResult = await withProviderBudgetSource(origin, async () => {
      const expectedSourceIdentity =
        typeof job.metrics_json.source_identity === 'string'
          ? job.metrics_json.source_identity
          : undefined
      const renewLease = async (db: Kysely<Database> = this.db) => {
        const ledger = db === this.db ? this.ledger : new PreparedWorkLedgerService(db)
        if (
          !(await ledger.hasActiveLease(input)) ||
          !(await ledger.extendLease({
            ...input,
            leaseSeconds: getPreparationLaneOperationalPolicy(lane)
              .timeoutSeconds,
          }))
        )
          throw new Error('PREPARED_LEASE_LOST')
      }
      try {
        if (isDelivery) {
          const operationId = job.source_job_id
          if (!operationId || job.source_job_table !== 'atomic_unit_outbox' ||
              job.metrics_json.door_workspace_key !== TENANT_WORKSPACE_KEY || typeof actor !== 'string')
            throw new Error('KNOWLEDGE_DOOR_DELIVERY_SCOPE_INVALID')
          const deliver = async (db: Kysely<Database>) => {
            await requireDoorDeliverySource(db, input.tenantId, operationId, objectRefId)
            const pipeline = new PreparedRetrievalPipelineService(db)
            const next = await pipeline.ensureRepresentations({
              tenantId: input.tenantId, objectRefId, doorActorId: actor,
              sourceHash: job.source_hash, priorityClass: job.priority_class,
            })
            const metrics = next
              ? { representation_job_id: next.id }
              : { delivery_outcome: 'no_current_admitted_units' }
            if (!await pipeline.ledger.complete({ ...input, metrics }))
              throw new Error('PREPARED_COMPLETION_FENCE_REJECTED')
            return { preparedJobId: input.preparedJobId, lane, completed: true,
              nextPreparedJobId: next?.id ?? null, metrics }
          }
          return await withDoorActor(() => this.db.isTransaction
            ? deliver(this.db) : this.db.transaction().execute(deliver))
        }
        let metrics: Record<string, unknown>
        if (lane === 'prepared.chunk') {
          const result = await this.chunker.prepare({
            tenantId: input.tenantId,
            objectRefId,
            sourceHash: job.source_hash,
            expectedSourceIdentity,
            onProgress: renewLease,
          })
          metrics = {
            chunk_count: result.chunkCount,
            source_chars: result.sourceChars,
            artifact_fingerprint: result.outputFingerprint,
          }
          if (result.chunkCount === 0) {
            const skipped = await this.ledger.skipClaimed({
              ...input,
              reason: 'NO_VISIBLE_TEXT',
              code: 'NO_VISIBLE_TEXT',
            })
            if (!skipped) throw new Error('PREPARED_COMPLETION_FENCE_REJECTED')
            return {
              preparedJobId: input.preparedJobId,
              lane,
              completed: false,
              nextPreparedJobId: null,
              metrics: { ...metrics, skipped: true, skip_reason: 'NO_VISIBLE_TEXT' },
            }
          }
        } else if (isRepresentation) {
          const provider = job.metrics_json.door_provider
          const model = job.metrics_json.door_model
          const version = job.metrics_json.door_model_version
          const expectedRuntime = typeof provider === 'string' && typeof model === 'string' && typeof version === 'number'
            ? { provider, model, version } : undefined
          if (actor !== undefined && !expectedRuntime) throw new Error('KNOWLEDGE_DOOR_RUNTIME_INVALID')
          const result = await withDoorActor(() => new PreparedAtomicUnitRepresentationService(this.db).prepare({
            ...(typeof actor === 'string' ? { expectedActorUserId: actor, expectedRuntime } : {}),
            tenantId: input.tenantId,
            objectRefId,
            sourceHash: job.source_hash,
            expectedSourceIdentity,
            expectedGeneration:
              typeof job.metrics_json.atomic_unit_generation === 'string'
                ? job.metrics_json.atomic_unit_generation
                : undefined,
            ...(isCorrectionRepresentation ? {
              correctionUnitId: this.correctionUnitId(job.metrics_json),
            } : {}),
            onProgress: renewLease,
          }))
          metrics = {
            atomic_representation_indexed_count: result.indexedCount,
            atomic_representation_unavailable: result.unavailable,
            output_scope: 'current_admitted_atomic_units',
          }
        } else if (lane === 'prepared.embedding') {
          const result = await this.embeddings.prepare({
            tenantId: input.tenantId,
            objectRefId,
            sourceHash: job.source_hash,
            expectedSourceIdentity,
            representationFenceEnabled: true,
            onProgress: renewLease,
          })
          metrics = {
            embedding_count: result.embeddingCount,
            embedding_dimensions: result.dimensions,
            token_count: result.tokenCount,
            embedding_provider: result.provider,
            embedding_model: result.model,
            artifact_fingerprint: result.outputFingerprint,
          }
        } else {
          const result = await this.retrievalIndex.prepare({
            tenantId: input.tenantId,
            objectRefId,
            sourceHash: job.source_hash,
            expectedSourceIdentity,
          })
          metrics = {
            sparse_chunk_count: result.sparseChunkCount,
            dense_embedding_count: result.denseEmbeddingCount,
            embedding_provider: result.provider,
            embedding_model: result.model,
            artifact_fingerprint: result.outputFingerprint,
          }
        }

        const completed = await this.ledger.complete({
          tenantId: input.tenantId,
          preparedJobId: input.preparedJobId,
          workerId: input.workerId,
          leaseGeneration: input.leaseGeneration,
          metrics,
        })
        if (!completed) throw new Error('PREPARED_COMPLETION_FENCE_REJECTED')
        const next =
          (job.job_version === ATOMIC_REPRESENTATION_JOB_VERSION ||
            job.job_version === ATOMIC_CORRECTION_REPRESENTATION_JOB_VERSION)
            ? null
            : await this.ensureNext({
                tenantId: input.tenantId,
                objectRefId,
                priorityClass: job.priority_class,
                parentBrokerRunId: job.parent_broker_run_id,
                expectedSourceIdentity,
                expectedSourceHash: job.source_hash,
              }).catch((error: unknown) => {
                // This step is done. Without a key the next one waits for EmbeddingCatchUp instead of failing it.
                if (lane === 'prepared.chunk' && isEmbeddingRuntimeMissing(error)) return null
                throw error
              })
        return {
          preparedJobId: input.preparedJobId,
          lane,
          completed: true,
          nextPreparedJobId: next?.id ?? null,
          metrics,
        }
      } catch (error) {
        if (
          isRepresentation &&
          error instanceof Error &&
          error.message === 'ATOMIC_REPRESENTATION_GENERATION_CHANGED'
        ) {
          const reason = 'ATOMIC_REPRESENTATION_GENERATION_SUPERSEDED'
          // Commit the fenced skip and successor together so a failed enqueue cannot strand the source.
          const supersede = async (pipeline: PreparedRetrievalPipelineService) => {
            const skipped = await pipeline.ledger.skipClaimed({
              ...input,
              reason,
              code: 'ATOMIC_REPRESENTATION_GENERATION_CHANGED',
            })
            if (!skipped) throw new Error('PREPARED_COMPLETION_FENCE_REJECTED')
            return pipeline.ensureRepresentations({
              tenantId: input.tenantId,
              objectRefId,
              ...(typeof actor === 'string' ? { doorActorId: actor, priorityClass: job.priority_class } : {}),
              correctionUnitId: isCorrectionRepresentation
                ? this.correctionUnitId(job.metrics_json)
                : undefined,
            })
          }
          const next = await withDoorActor(() => this.db.isTransaction
            ? supersede(this)
            : this.db.transaction().execute((trx) =>
                supersede(new PreparedRetrievalPipelineService(trx))
              ))
          return {
            preparedJobId: input.preparedJobId,
            lane,
            completed: false,
            nextPreparedJobId: next?.id ?? null,
            metrics: { skipped: true, skip_reason: reason },
          }
        }
        if (isRepresentation && isPreparedWorkerDrainYield(error)) {
          // A worker swap is waiting: hand the job back at its old place with the attempt
          // refunded. Finished Units are stored one by one and are skipped on resume.
          const previous = job.metrics_json
          const metrics = {
            worker_drain_yield: true,
            worker_drain_yield_count: Number(previous.worker_drain_yield_count ?? 0) + 1,
            worker_drain_yield_indexed_count:
              Number(previous.worker_drain_yield_indexed_count ?? 0) +
              (error instanceof PreparedWorkerDrainYield ? error.indexedCount : 0),
          }
          if (
            await this.ledger.yieldCheckpoint({
              tenantId: input.tenantId,
              preparedJobId: input.preparedJobId,
              workerId: input.workerId,
              leaseGeneration: input.leaseGeneration,
              sourceHash: job.source_hash,
              sourceVersion: job.source_version === null ? null : Number(job.source_version),
              processingRevision: job.processing_revision,
              expectedCheckpointVersion: Number(previous.checkpoint_version ?? 0),
              metrics,
              runAfter: job.created_at,
            })
          ) {
            return {
              preparedJobId: input.preparedJobId,
              lane,
              completed: false,
              nextPreparedJobId: null,
              metrics,
            }
          }
        }
        await this.ledger.fail({
          tenantId: input.tenantId,
          preparedJobId: input.preparedJobId,
          workerId: input.workerId,
          leaseGeneration: input.leaseGeneration,
          // A budget refusal is recognised by the ledger and parks the job (finding F38).
          cause: error,
          error: {
            code: 'PREPARED_PIPELINE_EXECUTION_FAILED',
            message: error instanceof Error ? error.message : String(error),
          },
        })
        throw error
      }
    })

    // Finish this mail's forward chain in the same worker. Each successor still needs its
    // own admission and fenced lease; retries, budget holds and competing claims stay durable.
    if (isDelivery) return result
    const nextLane = lane === 'prepared.chunk' ? 'prepared.embedding'
      : lane === 'prepared.embedding' ? 'prepared.retrieval_index' : null
    if (!result.completed || !result.nextPreparedJobId || !nextLane) return result
    const successor = await this.db
      .selectFrom('prepared_job as next')
      .innerJoin('object_ref as source', (join) => join
        .onRef('source.tenant_id', '=', 'next.tenant_id')
        .onRef('source.id', '=', 'next.object_ref_id'))
      .select('next.id')
      .where('next.tenant_id', '=', input.tenantId)
      .where('next.id', '=', result.nextPreparedJobId)
      .where('next.object_ref_id', '=', objectRefId)
      .where('next.source_hash', '=', job.source_hash)
      .where('next.lane', '=', nextLane)
      .where('source.object_type', '=', 'email_message')
      .executeTakeFirst()
    if (!successor) return result
    const claim = await this.ledger.claim({
      tenantId: input.tenantId,
      preparedJobId: successor.id,
      workerId: input.workerId,
      leaseSeconds: getPreparationLaneOperationalPolicy(nextLane).timeoutSeconds,
    })
    if (!claim.claimed || !claim.envelope) return result
    // Outside the completed predecessor's failure handler: only the failing successor is retried.
    const following = await this.executeClaimed({
      tenantId: input.tenantId,
      preparedJobId: successor.id,
      workerId: input.workerId,
      leaseGeneration: claim.envelope.leaseGeneration,
    })
    return { ...result, nextPreparedJobId: following.nextPreparedJobId }
  }

  async runToReady(input: {
    tenantId: string
    objectRefId: string
    workerId: string
    priorityClass?: PreparedJobPriorityClass
    maxSteps?: number
  }) {
    const maxSteps = Math.max(1, Math.min(input.maxSteps ?? 6, 12))
    const executed: PreparedRetrievalPipelineExecutionResult[] = []
    for (let step = 0; step < maxSteps; step += 1) {
      const readiness = await this.readiness.evaluate({
        tenantId: input.tenantId,
        objectRefId: input.objectRefId,
        profile: 'retrieval',
      })
      if (readiness.status === 'ready') return { readiness, executed }
      const next = await this.ensureNext({
        tenantId: input.tenantId,
        objectRefId: input.objectRefId,
        priorityClass: input.priorityClass ?? 'p0',
      })
      if (!next) return { readiness, executed }
      executed.push(
        await this.execute({
          tenantId: input.tenantId,
          preparedJobId: next.id,
          workerId: input.workerId,
        })
      )
    }
    return {
      readiness: await this.readiness.evaluate({
        tenantId: input.tenantId,
        objectRefId: input.objectRefId,
        profile: 'retrieval',
      }),
      executed,
    }
  }

  private ensureLane(input: {
    tenantId: string
    objectRefId: string
    sourceHash: string
    lane: PreparedRetrievalPipelineLane
    requirementKey: PreparationRequirementKey
    variant: string
    jobVersion: string
    configVersion: string
    priorityClass?: PreparedJobPriorityClass
    parentBrokerRunId?: string | null
    traceId?: string | null
    modelVersion?: string
    providerKey?: string
    modelKey?: string
    requirementDependencyKeys?: readonly PreparationRequirementKey[]
    sourceIdentity: string | null
    reactivateCancelled?: boolean
  }) {
    const lanePolicy = getPreparationLaneOperationalPolicy(input.lane as PreparationLaneId)
    return this.ledger.ensure({
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
      parentBrokerRunId: input.parentBrokerRunId ?? null,
      lane: input.lane,
      requirementKey: input.requirementKey,
      requirementProfileKey: 'base',
      requirementVariant: input.variant,
      requirementDependencyKeys: input.requirementDependencyKeys,
      sourceHash: input.sourceHash,
      reactivateCancelled: input.reactivateCancelled,
      jobVersion: input.jobVersion,
      configVersion: input.configVersion,
      modelVersion: input.modelVersion,
      providerKey: input.providerKey,
      modelKey: input.modelKey,
      idempotencyKey: [
        'prepared',
        input.lane,
        input.objectRefId,
        input.sourceHash,
        input.variant,
        input.jobVersion,
        input.configVersion,
      ].join(':'),
      priorityClass: input.priorityClass ?? 'p3',
      maxAttempts: lanePolicy.retry.maxAttempts,
      traceId: input.traceId ?? null,
      metrics: {
        ...(input.sourceIdentity ? { source_identity: input.sourceIdentity } : {}),
        ...providerBudgetSourceFields(input.tenantId),
      },
    })
  }
}

/** Called only after the materialization transaction committed; never performs model work. */
export async function enqueueCommittedAtomicUnitRepresentations(
  db: Kysely<Database>,
  input: { tenantId: string; preparedJobId: string }
): Promise<'queued' | 'none' | 'unavailable'> {
  try {
    const job = await db
      .selectFrom('prepared_job')
      .select(['object_ref_id', 'metrics_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.preparedJobId)
      .where('lane', '=', 'prepared.atomic_unit')
      .executeTakeFirst()
    if (
      !job?.object_ref_id ||
      !Array.isArray(job.metrics_json.unit_ids) ||
      !job.metrics_json.unit_ids.length
    )
      return 'none'
    const objectRefId = job.object_ref_id
    const origin = providerBudgetSourceFromJob(input.tenantId, job.metrics_json)
    // Chat materialization already persists its exact source; never use the latest thread turn.
    if (typeof job.metrics_json.user_message_id === 'string') origin.messageId = job.metrics_json.user_message_id
    const queued = await withProviderBudgetSource(origin, () => new PreparedRetrievalPipelineService(db).ensureRepresentations({
      tenantId: input.tenantId,
      objectRefId,
    }))
    return queued ? 'queued' : 'none'
  } catch {
    // A committed fact must not become a failed materialization because indexing is unavailable.
    // The explicit current-unit operator can resume it; record only a closed diagnostic code.
    try {
      await db
        .updateTable('prepared_job')
        .set({
          metrics_json: sql`metrics_json || '{"atomic_representation_enqueue":"unavailable"}'::jsonb`,
        })
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.preparedJobId)
        .execute()
    } catch {
      /* The materialization commit remains authoritative if diagnostic persistence fails. */
    }
    return 'unavailable'
  }
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
