import { createHash, randomUUID } from 'node:crypto'

import { Kysely, sql } from 'kysely'
import { agentSessionScope } from '../../db/repositories/agentSession'
import { getJobRequirement } from '../../db/repositories/preparedJob'
import type {
  Database,
  PreparedJobPriorityClass,
  PreparedObjectRequirementTable,
} from '../../config/database'
import {
  PREPARATION_LANE_REGISTRY_HASH,
  type PreparationLaneId,
  type PreparationRequirementKey,
} from './PreparationLaneRegistry'
import {
  buildPreparationRequirementPlan,
  type ExistingPreparationRequirementState,
} from './PreparationRequirementPlanner'
import {
  PreparedRequirementOutputProbeService,
  type PreparedRequirementOutputProbeResult,
} from './PreparedRequirementOutputProbeService'

function jsonb(value: Record<string, unknown>) {
  return sql`${JSON.stringify(value)}::jsonb`
}

const REQUIREMENT_PLANNING_COLUMNS = [
  'id',
  'profile_key',
  'requirement_key',
  'lane_id',
  'lane_variant',
  'lane_version',
  'registry_version',
  'registry_hash',
  'source_hash',
  'source_version',
  'processing_revision',
  'admission_policy_revision',
  'admission_policy_hash',
  'input_fingerprint',
  'output_fingerprint',
  'is_current',
  'state',
  'freshness_status',
  'dependency_status',
  'policy_status',
  'retry_status',
  'readiness_status',
] as const

function toExisting(
  row: Pick<PreparedObjectRequirementTable, (typeof REQUIREMENT_PLANNING_COLUMNS)[number]>
): ExistingPreparationRequirementState {
  return {
    id: row.id,
    profileKey: row.profile_key,
    requirementKey: row.requirement_key as PreparationRequirementKey,
    laneId: row.lane_id,
    laneVariant: row.lane_variant,
    laneVersion: row.lane_version,
    registryVersion: row.registry_version,
    registryHash: row.registry_hash,
    sourceHash: row.source_hash,
    sourceVersion: row.source_version,
    processingRevision: row.processing_revision,
    admissionPolicyRevision: row.admission_policy_revision ?? null,
    admissionPolicyHash: row.admission_policy_hash ?? null,
    inputFingerprint: row.input_fingerprint,
    outputFingerprint: row.output_fingerprint,
    isCurrent: row.is_current,
    state: row.state,
    freshnessStatus: row.freshness_status,
    dependencyStatus: row.dependency_status,
    policyStatus: row.policy_status,
    retryStatus: row.retry_status,
    readinessStatus: row.readiness_status,
  }
}

export interface EnsurePreparedObjectRequirementInput {
  tenantId: string
  objectRefId: string
  profileKey?: string
  requirementKey: PreparationRequirementKey
  laneId: PreparationLaneId
  laneVariant: string
  priorityClass?: PreparedJobPriorityClass
  reason: string
  configVersion?: string
  modelVersion?: string
  estimatedCostUnits?: number
  providerKey?: string | null
  modelKey?: string | null
  reactivateCancelled?: boolean
  sourceVersion?: number | null
  processingRevision?: string | null
  admissionPolicyRevision?: string | null
  admissionPolicyHash?: string | null
  dependencyKeys?: readonly PreparationRequirementKey[]
}

export interface PreparedRequirementCompletionResult {
  updated: boolean
  probe: PreparedRequirementOutputProbeResult
}

export const PREPARED_SEMANTIC_PROCESSING_OUTCOMES = [
  'eligible_unprocessed',
  'queued',
  'processing',
  'processed_zero_units',
  'processed_with_units',
  'partial',
  'failed_retryable',
  'failed_terminal',
  'blocked_policy',
  'stale_reprocess_required',
] as const

export type PreparedSemanticProcessingOutcome =
  (typeof PREPARED_SEMANTIC_PROCESSING_OUTCOMES)[number]

export type PreparedSemanticProcessingFailureClass =
  | 'execution'
  | 'provider'
  | 'rate_limit'
  | 'timeout'
  | 'validation'
  | 'unknown'

const PREPARED_SEMANTIC_PROCESSING_FAILURE_CLASSES: readonly PreparedSemanticProcessingFailureClass[] =
  ['execution', 'provider', 'rate_limit', 'timeout', 'validation', 'unknown']

export interface MarkPreparedSemanticProcessingOutcomeInput {
  tenantId: string
  preparedJobId: string
  outcome: PreparedSemanticProcessingOutcome
  processedUnitCount?: number
  continuation?: {
    remainingUnitCount: number
    nextBatchSize: number
  }
  failure?: {
    code: string
    class: PreparedSemanticProcessingFailureClass
  }
}

const EMAIL_SEMANTIC_OBJECT_TYPES = ['email_message', 'email_thread', 'email_attachment'] as const
const MAX_SAFE_PROCESSING_COUNT = 1_000_000_000
const CONTENT_SAFE_CODE_PATTERN = /^[A-Z0-9_]{1,64}$/

function requireBoundedCount(value: number | undefined, field: string): number {
  if (
    value === undefined ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_SAFE_PROCESSING_COUNT
  ) {
    throw new Error(`PREPARED_SEMANTIC_PROCESSING_${field.toUpperCase()}_INVALID`)
  }
  return value
}

function requireContentSafeCode(value: string, field: string): string {
  const normalized = value.trim().toUpperCase()
  if (!CONTENT_SAFE_CODE_PATTERN.test(normalized)) {
    throw new Error(`PREPARED_SEMANTIC_PROCESSING_${field.toUpperCase()}_INVALID`)
  }
  return normalized
}

function processingOutcomeFingerprint(input: {
  preparedJobId: string
  outcome: 'processed_zero_units' | 'processed_with_units'
  processedUnitCount: number
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'sara.prepared-semantic-processing-outcome.v1',
        prepared_job_id: input.preparedJobId,
        processing_outcome: input.outcome,
        processed_unit_count: input.processedUnitCount,
      })
    )
    .digest('hex')
}

export class PreparedObjectRequirementService {
  private readonly probes: PreparedRequirementOutputProbeService

  constructor(private readonly db: Kysely<Database>) {
    this.probes = new PreparedRequirementOutputProbeService(db)
  }

  async ensureGeneration(
    input: EnsurePreparedObjectRequirementInput
  ): Promise<PreparedObjectRequirementTable> {
    const objectRef = await this.db
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version', 'no_ai_usage', 'deleted_at'])
      .where('id', '=', input.objectRefId)
      .where('tenant_id', '=', input.tenantId)
      .executeTakeFirstOrThrow()
    const profileKey = input.profileKey?.trim() || 'base'
    const laneVariant = input.laneVariant.trim()
    if (!laneVariant) throw new Error('Preparation lane variant is required')
    const hasSourceVersion = input.sourceVersion != null
    const hasProcessingRevision = Boolean(input.processingRevision?.trim())
    if (hasSourceVersion !== hasProcessingRevision) {
      throw new Error(
        'Preparation source version and processing revision must be provided together'
      )
    }
    if (input.sourceVersion != null && input.sourceVersion !== objectRef.source_version) {
      throw new Error('PREPARED_REQUIREMENT_SOURCE_VERSION_STALE')
    }

    const historyDb = this.db.withTables<{
      prepared_object_requirement_archive: PreparedObjectRequirementTable
    }>()
    const existing = await historyDb
      .selectFrom('prepared_object_requirement')
      .select(REQUIREMENT_PLANNING_COLUMNS)
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRefId)
      .where('profile_key', '=', profileKey)
      .unionAll(
        historyDb
          .selectFrom('prepared_object_requirement_archive')
          .select(REQUIREMENT_PLANNING_COLUMNS)
          .where('tenant_id', '=', input.tenantId)
          .where('object_ref_id', '=', input.objectRefId)
          .where('profile_key', '=', profileKey)
      )
      .execute()
    const plan = buildPreparationRequirementPlan({
      profileKey,
      sourceHash: objectRef.source_hash,
      sourceVersion: input.sourceVersion ?? null,
      processingRevision: input.processingRevision ?? null,
      admissionPolicyRevision: input.admissionPolicyRevision ?? null,
      admissionPolicyHash: input.admissionPolicyHash ?? null,
      noAiUsage: objectRef.no_ai_usage,
      deleted: Boolean(objectRef.deleted_at),
      requested: [input.requirementKey],
      variants: { [input.requirementKey]: laneVariant },
      laneOverrides: { [input.requirementKey]: input.laneId },
      configVersions: { [input.requirementKey]: input.configVersion ?? 'default' },
      modelVersions: { [input.requirementKey]: input.modelVersion ?? 'none' },
      dependencyOverrides: input.dependencyKeys
        ? { [input.requirementKey]: input.dependencyKeys }
        : undefined,
      existing: existing.map(toExisting),
    })
    const target = plan.find(
      (item) =>
        item.requirementKey === input.requirementKey &&
        item.laneId === input.laneId &&
        item.laneVariant === laneVariant
    )
    if (!target) throw new Error('Preparation requirement planner omitted the requested target')

    const identity = [
      input.tenantId,
      input.objectRefId,
      profileKey,
      input.requirementKey,
      input.laneId,
      laneVariant,
    ].join(':')
    const now = new Date()

    const ensure = async (trx: Kysely<Database>) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${identity}, 0))`.execute(trx)

      const current = await trx
        .selectFrom('prepared_object_requirement')
        .selectAll()
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRefId)
        .where('profile_key', '=', profileKey)
        .where('requirement_key', '=', input.requirementKey)
        .where('lane_id', '=', input.laneId)
        .where('lane_variant', '=', laneVariant)
        .where('is_current', '=', true)
        .forUpdate()
        .executeTakeFirst()

      if (current?.input_fingerprint === target.inputFingerprint) {
        if (
          !input.reactivateCancelled ||
          current.state !== 'cancelled' ||
          objectRef.no_ai_usage ||
          objectRef.deleted_at ||
          target.policyStatus !== 'allowed'
        ) {
          return current
        }
        const reactivatedState =
          target.dependencyStatus === 'ready' ? 'pending' : 'waiting_dependency'
        return trx
          .updateTable('prepared_object_requirement')
          .set({
            state: reactivatedState,
            freshness_status: 'unknown',
            dependency_status: target.dependencyStatus,
            policy_status: 'allowed',
            retry_status: 'eligible',
            readiness_status:
              reactivatedState === 'pending' ? 'unprepared' : target.readinessStatus,
            blocker_code: null,
            failure_code: null,
            failure_class: null,
            failure_retryable: null,
            state_details_json: jsonb({
              lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
              transition: 'reactivated_after_cancellation',
            }),
            evaluated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', current.id)
          .where('is_current', '=', true)
          .where('state', '=', 'cancelled')
          .returningAll()
          .executeTakeFirstOrThrow()
      }

      if (current) {
        await trx
          .updateTable('prepared_object_requirement')
          .set({
            is_current: false,
            state: current.state === 'tombstoned' ? 'tombstoned' : 'stale',
            freshness_status: 'stale',
            readiness_status: current.state === 'tombstoned' ? 'tombstoned' : 'stale',
            blocker_code: 'SUPERSEDED_BY_NEW_GENERATION',
            invalidated_at: now,
            superseded_at: now,
            evaluated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', current.id)
          .where('is_current', '=', true)
          .execute()
      }

      const historyTrx = trx.withTables<{
        prepared_object_requirement_archive: PreparedObjectRequirementTable
      }>()
      const priorExact = await historyTrx
        .selectFrom('prepared_object_requirement')
        .select(['id', sql<boolean>`false`.as('archived')])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', '=', input.objectRefId)
        .where('profile_key', '=', profileKey)
        .where('requirement_key', '=', input.requirementKey)
        .where('lane_id', '=', input.laneId)
        .where('lane_variant', '=', laneVariant)
        .where('input_fingerprint', '=', target.inputFingerprint)
        .unionAll(
          historyTrx
            .selectFrom('prepared_object_requirement_archive')
            .select(['id', sql<boolean>`true`.as('archived')])
            .where('tenant_id', '=', input.tenantId)
            .where('object_ref_id', '=', input.objectRefId)
            .where('profile_key', '=', profileKey)
            .where('requirement_key', '=', input.requirementKey)
            .where('lane_id', '=', input.laneId)
            .where('lane_variant', '=', laneVariant)
            .where('input_fingerprint', '=', target.inputFingerprint)
        )
        .orderBy('archived', 'asc')
        .executeTakeFirst()
      if (priorExact && !priorExact.archived) {
        return trx
          .updateTable('prepared_object_requirement')
          .set({
            is_current: true,
            state: target.state,
            freshness_status: target.freshnessStatus,
            dependency_status: target.dependencyStatus,
            policy_status: target.policyStatus,
            retry_status: target.retryStatus,
            readiness_status: target.readinessStatus,
            blocker_code: target.blockerCode,
            reason: input.reason,
            output_fingerprint: null,
            output_verified_at: null,
            satisfied_at: null,
            invalidated_at: null,
            superseded_at: null,
            tombstoned_at: target.state === 'tombstoned' ? now : null,
            evaluated_at: now,
          })
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', priorExact.id)
          .returningAll()
          .executeTakeFirstOrThrow()
      }

      const generation = await historyTrx
        .selectFrom(
          historyTrx
            .selectFrom('prepared_object_requirement')
            .select('generation_number')
            .where('tenant_id', '=', input.tenantId)
            .where('object_ref_id', '=', input.objectRefId)
            .where('profile_key', '=', profileKey)
            .where('requirement_key', '=', input.requirementKey)
            .where('lane_id', '=', input.laneId)
            .where('lane_variant', '=', laneVariant)
            .unionAll(
              historyTrx
                .selectFrom('prepared_object_requirement_archive')
                .select('generation_number')
                .where('tenant_id', '=', input.tenantId)
                .where('object_ref_id', '=', input.objectRefId)
                .where('profile_key', '=', profileKey)
                .where('requirement_key', '=', input.requirementKey)
                .where('lane_id', '=', input.laneId)
                .where('lane_variant', '=', laneVariant)
            )
            .as('generations')
        )
        .select((eb) => eb.fn.max<number>('generation_number').as('generation_number'))
        .executeTakeFirst()
      const generationNumber = Number(generation?.generation_number ?? 0) + 1

      return trx
        .insertInto('prepared_object_requirement')
        .values({
          id: randomUUID(),
          tenant_id: input.tenantId,
          object_ref_id: input.objectRefId,
          profile_key: profileKey,
          requirement_key: input.requirementKey,
          lane_id: input.laneId,
          lane_variant: laneVariant,
          lane_version: target.laneVersion,
          registry_version: target.registryVersion,
          registry_hash: target.registryHash,
          source_hash: target.sourceHash,
          source_version: target.sourceVersion,
          processing_revision: target.processingRevision,
          ...(target.admissionPolicyRevision === null
            ? {}
            : {
                admission_policy_revision: target.admissionPolicyRevision,
                admission_policy_hash: target.admissionPolicyHash,
              }),
          dependency_fingerprint: target.dependencyFingerprint,
          policy_fingerprint: target.policyFingerprint,
          config_fingerprint: target.configFingerprint,
          model_fingerprint: target.modelFingerprint,
          input_fingerprint: target.inputFingerprint,
          generation_number: generationNumber,
          is_current: true,
          state: target.state,
          freshness_status: target.freshnessStatus,
          dependency_status: target.dependencyStatus,
          policy_status: target.policyStatus,
          retry_status: target.retryStatus,
          readiness_status: target.readinessStatus,
          priority_class: input.priorityClass ?? 'p3',
          cost_class: target.costClass,
          estimated_cost_units: String(Math.max(0, input.estimatedCostUnits ?? 0)),
          actual_cost_units: '0',
          provider_key: input.providerKey ?? null,
          model_key: input.modelKey ?? null,
          token_usage_json: jsonb({}),
          dependency_keys: target.dependencyKeys,
          reason: input.reason,
          blocker_code: target.blockerCode,
          state_details_json: jsonb({
            lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
            planner: 'preparation-requirement-planner.v2',
          }),
          evaluated_at: now,
          tombstoned_at: target.state === 'tombstoned' ? now : null,
          created_at: now,
          updated_at: now,
        })
        .returningAll()
        .executeTakeFirstOrThrow()
    }
    return this.db.isTransaction ? ensure(this.db) : this.db.transaction().execute(ensure)
  }

  async markRunning(input: { tenantId: string; preparedJobId: string }): Promise<boolean> {
    return this.transitionCurrent(
      input,
      {
        state: 'running',
        freshness_status: 'unknown',
        retry_status: 'eligible',
        readiness_status: 'preparing',
        blocker_code: null,
        failure_code: null,
        failure_class: null,
        failure_retryable: null,
      },
      { requireExecutableSource: true }
    )
  }

  /**
   * Projects an email adapter's bounded semantic-processing result onto the existing Prepared Work
   * requirement generation. The prepared-job ledger remains the retry and lease owner; this method
   * deliberately writes no job state and accepts no arbitrary source content or error payload.
   */
  async markSemanticProcessingOutcome(
    input: MarkPreparedSemanticProcessingOutcomeInput
  ): Promise<boolean> {
    const success =
      input.outcome === 'processed_zero_units' || input.outcome === 'processed_with_units'
    const failed = input.outcome === 'failed_retryable' || input.outcome === 'failed_terminal'
    if (input.processedUnitCount !== undefined && !success && input.outcome !== 'partial') {
      throw new Error('PREPARED_SEMANTIC_PROCESSING_UNIT_COUNT_NOT_ALLOWED')
    }
    if (input.continuation && input.outcome !== 'partial') {
      throw new Error('PREPARED_SEMANTIC_PROCESSING_CONTINUATION_NOT_ALLOWED')
    }
    if (input.failure && !failed) {
      throw new Error('PREPARED_SEMANTIC_PROCESSING_FAILURE_NOT_ALLOWED')
    }
    if (
      input.failure &&
      !PREPARED_SEMANTIC_PROCESSING_FAILURE_CLASSES.includes(input.failure.class)
    ) {
      throw new Error('PREPARED_SEMANTIC_PROCESSING_FAILURE_CLASS_INVALID')
    }
    const now = new Date()
    const common = {
      output_fingerprint: null,
      output_verified_at: null,
      satisfied_at: null,
      failure_code: null,
      failure_class: null,
      failure_retryable: null,
    }
    let values: Record<string, unknown>

    switch (input.outcome) {
      case 'eligible_unprocessed':
        values = {
          ...common,
          state: 'pending',
          freshness_status: 'unknown',
          dependency_status: 'ready',
          policy_status: 'allowed',
          retry_status: 'eligible',
          readiness_status: 'unprepared',
          blocker_code: null,
        }
        break
      case 'queued':
        values = {
          ...common,
          state: 'pending',
          freshness_status: 'unknown',
          dependency_status: 'ready',
          policy_status: 'allowed',
          retry_status: 'eligible',
          readiness_status: 'preparing',
          blocker_code: null,
        }
        break
      case 'processing':
        values = {
          ...common,
          state: 'running',
          freshness_status: 'unknown',
          dependency_status: 'ready',
          policy_status: 'allowed',
          retry_status: 'eligible',
          readiness_status: 'preparing',
          blocker_code: null,
        }
        break
      case 'processed_zero_units':
      case 'processed_with_units': {
        const processedUnitCount = requireBoundedCount(
          input.processedUnitCount,
          'processed_unit_count'
        )
        if (
          (input.outcome === 'processed_zero_units' && processedUnitCount !== 0) ||
          (input.outcome === 'processed_with_units' && processedUnitCount === 0)
        ) {
          throw new Error('PREPARED_SEMANTIC_PROCESSING_OUTCOME_COUNT_MISMATCH')
        }
        values = {
          ...common,
          state: 'satisfied',
          freshness_status: 'current',
          dependency_status: 'ready',
          policy_status: 'allowed',
          retry_status: 'not_applicable',
          readiness_status: 'ready',
          blocker_code: null,
          output_fingerprint: processingOutcomeFingerprint({
            preparedJobId: input.preparedJobId,
            outcome: input.outcome,
            processedUnitCount,
          }),
          output_verified_at: now,
          satisfied_at: now,
        }
        break
      }
      case 'partial': {
        if (!input.continuation) {
          throw new Error('PREPARED_SEMANTIC_PROCESSING_CONTINUATION_REQUIRED')
        }
        requireBoundedCount(input.continuation.remainingUnitCount, 'remaining_unit_count')
        requireBoundedCount(input.continuation.nextBatchSize, 'next_batch_size')
        if (input.continuation.remainingUnitCount === 0 || input.continuation.nextBatchSize === 0) {
          throw new Error('PREPARED_SEMANTIC_PROCESSING_CONTINUATION_EMPTY')
        }
        values = {
          ...common,
          state: 'retry_scheduled',
          freshness_status: 'unknown',
          dependency_status: 'ready',
          policy_status: 'allowed',
          retry_status: 'scheduled',
          readiness_status: 'preparing',
          blocker_code: 'PARTIAL_CONTINUATION_SCHEDULED',
        }
        break
      }
      case 'failed_retryable':
      case 'failed_terminal': {
        if (!input.failure) {
          throw new Error('PREPARED_SEMANTIC_PROCESSING_FAILURE_REQUIRED')
        }
        const failureCode = requireContentSafeCode(input.failure.code, 'failure_code')
        const retryable = input.outcome === 'failed_retryable'
        values = {
          ...common,
          state: retryable ? 'retry_scheduled' : 'permanent_error',
          freshness_status: 'unknown',
          dependency_status: 'ready',
          policy_status: 'allowed',
          retry_status: retryable ? 'scheduled' : 'exhausted',
          readiness_status: retryable ? 'preparing' : 'error',
          blocker_code: failureCode,
          failure_code: failureCode,
          failure_class: input.failure.class,
          failure_retryable: retryable,
        }
        break
      }
      case 'blocked_policy':
        values = {
          ...common,
          state: 'blocked_policy',
          freshness_status: 'unknown',
          dependency_status: 'ready',
          policy_status: 'blocked_policy',
          retry_status: 'not_applicable',
          readiness_status: 'blocked',
          blocker_code: 'POLICY_BLOCKED',
        }
        break
      case 'stale_reprocess_required':
        values = {
          ...common,
          state: 'stale',
          freshness_status: 'stale',
          dependency_status: 'ready',
          policy_status: 'allowed',
          retry_status: 'eligible',
          readiness_status: 'stale',
          blocker_code: 'STALE_REPROCESS_REQUIRED',
        }
        break
    }

    const details: Record<string, unknown> = {
      lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
      transition: 'semantic_processing_outcome',
      processing_outcome: input.outcome,
    }
    if (input.processedUnitCount !== undefined) {
      details.processed_unit_count = requireBoundedCount(
        input.processedUnitCount,
        'processed_unit_count'
      )
    }
    if (input.continuation) {
      details.continuation = {
        remaining_unit_count: input.continuation.remainingUnitCount,
        next_batch_size: input.continuation.nextBatchSize,
      }
    }
    if (input.failure) {
      details.failure = {
        code: requireContentSafeCode(input.failure.code, 'failure_code'),
        class: input.failure.class,
      }
    }
    values.state_details_json = jsonb(details)

    return this.transitionCurrent(input, values, {
      requireExecutableSource: input.outcome !== 'blocked_policy',
      objectTypes: EMAIL_SEMANTIC_OBJECT_TYPES,
    })
  }

  async markCompleted(input: {
    tenantId: string
    preparedJobId: string
    actualCostUnits?: number
    tokenUsage?: Record<string, unknown>
  }): Promise<PreparedRequirementCompletionResult> {
    const tracked = await getJobRequirement(
      agentSessionScope(input.tenantId, this.db), input.preparedJobId
    )
    if (!tracked?.requirement_id) {
      return {
        updated: false,
        probe: {
          verified: false,
          code: 'OUTPUT_PROBE_UNAVAILABLE',
          outputFingerprint: null,
          metadata: { reason: 'legacy_untracked_requirement' },
        },
      }
    }
    const probe = await this.probes.verify(input)
    const now = new Date()
    const updated = probe.verified
      ? await this.transitionCurrent(
          input,
          {
            state: 'satisfied',
            freshness_status: 'current',
            dependency_status: 'ready',
            policy_status: 'allowed',
            retry_status: 'not_applicable',
            readiness_status: 'ready',
            blocker_code: null,
            failure_code: null,
            failure_class: null,
            failure_retryable: null,
            output_fingerprint: probe.outputFingerprint,
            output_verified_at: now,
            satisfied_at: now,
            actual_cost_units: String(Math.max(0, input.actualCostUnits ?? 0)),
            token_usage_json: jsonb(input.tokenUsage ?? {}),
            state_details_json: jsonb({
              lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
              transition: 'output_verified',
              probe: probe.metadata,
            }),
          },
          { requireExecutableSource: true }
        )
      : await this.transitionCurrent(input, {
          state: 'blocked_unavailable',
          freshness_status: probe.code === 'OUTPUT_STALE' ? 'stale' : 'unknown',
          retry_status: 'not_applicable',
          readiness_status: 'blocked',
          blocker_code: probe.code,
          failure_code: probe.code,
          failure_class: 'output_verification',
          failure_retryable: false,
          state_details_json: jsonb({
            lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
            transition: 'output_rejected',
            probe: probe.metadata,
          }),
        })
    return { updated, probe }
  }

  async markFailed(input: {
    tenantId: string
    preparedJobId: string
    retryScheduled: boolean
    error: Record<string, unknown>
  }): Promise<boolean> {
    return this.transitionCurrent(input, {
      state: input.retryScheduled ? 'retry_scheduled' : 'permanent_error',
      retry_status: input.retryScheduled ? 'scheduled' : 'exhausted',
      readiness_status: input.retryScheduled ? 'preparing' : 'error',
      blocker_code: input.retryScheduled ? 'RETRY_SCHEDULED' : 'RETRY_EXHAUSTED',
      failure_code: String(input.error.code ?? 'PREPARED_WORK_FAILED'),
      failure_class: String(input.error.class ?? 'execution'),
      failure_retryable: input.retryScheduled,
      state_details_json: jsonb({
        lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
        transition: input.retryScheduled ? 'retry_scheduled' : 'permanent_error',
        error: input.error,
      }),
    })
  }

  async markSkipped(input: {
    tenantId: string
    preparedJobId: string
    reason: string
    /** Only retirement mirrors preserve satisfied generations and other bound open jobs. */
    retirement?: boolean
  }): Promise<boolean> {
    const noAiUsage = input.reason.includes('no_ai_usage')
    return this.transitionCurrent(input, {
      state: 'blocked_policy',
      policy_status: noAiUsage ? 'blocked_no_ai_usage' : 'blocked_policy',
      retry_status: 'not_applicable',
      readiness_status: 'blocked',
      blocker_code: noAiUsage ? 'NO_AI_USAGE' : 'POLICY_BLOCKED',
      failure_code: null,
      failure_class: null,
      failure_retryable: null,
      state_details_json: jsonb({
        lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
        transition: 'blocked_policy',
        reason: input.reason,
      }),
    }, { retirement: input.retirement })
  }

  async markPending(input: { tenantId: string; preparedJobId: string }): Promise<boolean> {
    return this.transitionCurrent(input, {
      state: 'pending',
      freshness_status: 'unknown',
      policy_status: 'allowed',
      retry_status: 'eligible',
      readiness_status: 'unprepared',
      blocker_code: null,
    })
  }

  async markCancelled(input: {
    tenantId: string
    preparedJobId: string
    reason: string
  }): Promise<boolean> {
    return this.transitionCurrent(input, {
      state: 'cancelled',
      retry_status: 'not_applicable',
      readiness_status: 'blocked',
      blocker_code: 'CANCELLED',
      failure_code: 'CANCELLED',
      failure_class: 'policy',
      failure_retryable: false,
      state_details_json: jsonb({
        lane_registry_hash: PREPARATION_LANE_REGISTRY_HASH,
        transition: 'cancelled',
        reason: input.reason,
      }),
    })
  }

  async getObjectRequirements(input: {
    tenantId: string
    objectRefId: string
    currentOnly?: boolean
  }): Promise<PreparedObjectRequirementTable[]> {
    let query = this.db
      .selectFrom('prepared_object_requirement')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRefId)
    if (input.currentOnly) query = query.where('is_current', '=', true)
    return query.orderBy('created_at', 'asc').execute()
  }

  async invalidateCurrentForObject(input: {
    tenantId: string
    objectRefId: string
    reason: 'source_hash_changed' | 'policy_changed' | 'source_deleted'
    noAiUsage?: boolean
  }): Promise<number> {
    const now = new Date()
    const terminalState =
      input.reason === 'source_deleted'
        ? 'tombstoned'
        : input.noAiUsage || input.reason === 'policy_changed'
          ? 'blocked_policy'
          : 'stale'
    const updated = await this.db
      .updateTable('prepared_object_requirement')
      .set({
        is_current: false,
        state: terminalState,
        freshness_status: 'stale',
        readiness_status:
          terminalState === 'tombstoned'
            ? 'tombstoned'
            : terminalState === 'blocked_policy'
              ? 'blocked'
              : 'stale',
        policy_status:
          terminalState === 'tombstoned'
            ? 'blocked_deleted'
            : terminalState === 'blocked_policy'
              ? input.noAiUsage
                ? 'blocked_no_ai_usage'
                : 'blocked_policy'
              : 'allowed',
        blocker_code: input.reason.toUpperCase(),
        invalidated_at: now,
        superseded_at: now,
        tombstoned_at: terminalState === 'tombstoned' ? now : null,
        evaluated_at: now,
      } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('object_ref_id', '=', input.objectRefId)
      .where('is_current', '=', true)
      .returning('id')
      .execute()
    return updated.length
  }

  private async transitionCurrent(
    input: { tenantId: string; preparedJobId: string },
    values: Record<string, unknown>,
    options: {
      requireExecutableSource?: boolean
      objectTypes?: readonly string[]
      retirement?: boolean
    } = {}
  ): Promise<boolean> {
    const job = await this.db
      .selectFrom('prepared_job')
      .innerJoin(
        'prepared_object_requirement as requirement',
        'requirement.id',
        'prepared_job.requirement_id'
      )
      .select([
        'requirement.id as requirement_id',
        'requirement.input_fingerprint',
        'prepared_job.source_hash',
        'prepared_job.source_version as job_source_version',
        'prepared_job.processing_revision as job_processing_revision',
        sql<string | null>`to_jsonb(prepared_job) ->> 'admission_policy_revision'`.as(
          'job_admission_policy_revision'
        ),
        sql<string | null>`to_jsonb(prepared_job) ->> 'admission_policy_hash'`.as(
          'job_admission_policy_hash'
        ),
        'prepared_job.lane_registry_hash',
      ])
      .where('prepared_job.tenant_id', '=', input.tenantId)
      .where('prepared_job.id', '=', input.preparedJobId)
      .whereRef('requirement.tenant_id', '=', 'prepared_job.tenant_id')
      .executeTakeFirst()
    if (!job || job.lane_registry_hash !== PREPARATION_LANE_REGISTRY_HASH) return false

    const updated = await this.db
      .updateTable('prepared_object_requirement')
      .set({ ...values, evaluated_at: new Date() } as any)
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', job.requirement_id)
      .where('is_current', '=', true)
      .where('input_fingerprint', '=', job.input_fingerprint)
      .where('source_hash', '=', job.source_hash)
      .where(
        sql<boolean>`prepared_object_requirement.source_version IS NOT DISTINCT FROM ${job.job_source_version}`
      )
      .where(
        sql<boolean>`prepared_object_requirement.processing_revision IS NOT DISTINCT FROM ${job.job_processing_revision}`
      )
      .where(
        sql<boolean>`
          (to_jsonb(prepared_object_requirement) ->> 'admission_policy_revision')
          IS NOT DISTINCT FROM ${job.job_admission_policy_revision}
        `
      )
      .where(
        sql<boolean>`
          (to_jsonb(prepared_object_requirement) ->> 'admission_policy_hash')
          IS NOT DISTINCT FROM ${job.job_admission_policy_hash}
        `
      )
      .where('registry_hash', '=', job.lane_registry_hash)
      .$if(options.retirement === true, query => query
        .where('state', '!=', 'satisfied').where('readiness_status', '!=', 'ready')
        .where(sql<boolean>`NOT EXISTS (
          SELECT 1 FROM public.prepared_job keeper
          WHERE keeper.tenant_id = prepared_object_requirement.tenant_id
            AND keeper.requirement_id = prepared_object_requirement.id
            AND keeper.id <> ${input.preparedJobId}::uuid
            AND keeper.status IN ('pending', 'retry_scheduled', 'running')
            AND keeper.source_hash = ${job.source_hash}
            AND keeper.source_version IS NOT DISTINCT FROM ${job.job_source_version}
            AND keeper.processing_revision IS NOT DISTINCT FROM ${job.job_processing_revision}
            AND keeper.admission_policy_revision IS NOT DISTINCT FROM ${job.job_admission_policy_revision}
            AND keeper.admission_policy_hash IS NOT DISTINCT FROM ${job.job_admission_policy_hash}
            AND keeper.lane_registry_hash = ${job.lane_registry_hash}
        )`))
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('object_ref as current_object')
            .select('current_object.id')
            .whereRef('current_object.id', '=', 'prepared_object_requirement.object_ref_id')
            .whereRef('current_object.tenant_id', '=', 'prepared_object_requirement.tenant_id')
            .where('current_object.source_hash', '=', job.source_hash)
            .$if(job.job_source_version !== null, (query) =>
              query.where('current_object.source_version', '=', job.job_source_version!)
            )
            .$if(options.requireExecutableSource === true, (query) =>
              query
                .where('current_object.deleted_at', 'is', null)
                .where('current_object.no_ai_usage', '=', false)
            )
            .$if(Boolean(options.objectTypes?.length), (query) =>
              query.where('current_object.object_type', 'in', [...options.objectTypes!])
            )
        )
      )
      .returning('id')
      .executeTakeFirst()

    return Boolean(updated?.id)
  }
}
