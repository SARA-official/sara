import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import {
  AtomicUnitInitiativePilotService,
  type InitiativeCanonicalSnapshot,
} from '../atomic-units/AtomicUnitInitiativePilotService'
import { AtomicUnitRolloutService } from '../atomic-units/AtomicUnitRolloutService'
import { AtomicUnitToolBrokerDecisionStore } from '../atomic-units/AtomicUnitRolloutDecisionStore'
import {
  atomicUnitShadowArtifactFingerprint,
  createAtomicUnitFingerprintRuntime,
} from '../atomic-units/AtomicUnitRuntimeFactory'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'
import {
  ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
  type AtomicUnitDamPreparedMaterializationInput,
  type AtomicUnitDamPreparedMaterializationResult,
  type AtomicUnitDamSelectedProposal,
} from '../atomic-units/AtomicUnitDamPreparedMaterializerService'
import { AtomicUnitDamPreparedRuntime } from '../atomic-units/AtomicUnitDamPreparedRuntime'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

export const PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT = 'initiative-shadow.v1' as const
export const PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT = 'dam-document-shadow.v1' as const
export const PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA =
  'sara.prepared-atomic-unit-shadow-artifact.v1' as const

export type PreparedAtomicUnitShadowProfile =
  | typeof PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT
  | typeof PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT

export interface PreparedAtomicUnitShadowArtifact {
  readonly schema: typeof PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA
  readonly profile: PreparedAtomicUnitShadowProfile
  readonly status: 'shadowed'
  readonly source_hash: string
  readonly artifact_fingerprint: string
  readonly unit_count: number
  readonly candidate_count: number
  readonly label_keys: readonly string[]
  readonly semantic_fingerprints: readonly string[]
  readonly rollout_decision_id: string
  readonly limitations: readonly string[]
}

export interface PreparedAtomicUnitShadowClaim {
  readonly preparedJobId: string
  readonly tenantId: string
  readonly workerId: string
  readonly leaseGeneration: number
  readonly objectRefId: string
  readonly objectType: string
  readonly objectId: string
  readonly sourceHash: string
  readonly sourceVersion: number
  readonly laneVariant: string
  readonly priorityClass: Database['prepared_job']['priority_class']
  readonly parentBrokerRunId: string | null
  readonly noAiUsage: boolean
  readonly deletedAt: Date | null
  readonly visibilityScope: string
  readonly metrics: Record<string, unknown>
}

export interface PreparedAtomicUnitShadowPipelineStore {
  loadClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedAtomicUnitShadowClaim | null>
  stageArtifact(input: {
    claim: PreparedAtomicUnitShadowClaim
    artifact: PreparedAtomicUnitShadowArtifact
  }): Promise<boolean>
}

export interface PreparedAtomicUnitShadowMaterializer {
  materialize(claim: PreparedAtomicUnitShadowClaim): Promise<PreparedAtomicUnitShadowArtifact>
}

interface PreparedAtomicUnitShadowLedger {
  complete(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    metrics?: Record<string, unknown>
  }): Promise<boolean>
  fail(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
    error: { code: string; message: string }
  }): Promise<unknown>
}

export interface PreparedAtomicUnitShadowPipelineExecutionResult {
  readonly preparedJobId: string
  readonly lane: 'prepared.atomic_unit'
  readonly completed: boolean
  readonly nextPreparedJobId: null
  readonly metrics: Record<string, unknown>
}

export class PreparedAtomicUnitShadowPipelineService {
  private readonly store: PreparedAtomicUnitShadowPipelineStore
  private readonly materializer: PreparedAtomicUnitShadowMaterializer
  private readonly ledger: PreparedAtomicUnitShadowLedger

  constructor(
    db: Kysely<Database>,
    dependencies: {
      store?: PreparedAtomicUnitShadowPipelineStore
      materializer?: PreparedAtomicUnitShadowMaterializer
      ledger?: PreparedAtomicUnitShadowLedger
    } = {}
  ) {
    this.store = dependencies.store ?? new KyselyPreparedAtomicUnitShadowPipelineStore(db)
    this.materializer =
      dependencies.materializer ?? new PreparedAtomicUnitShadowMaterializerRouter(db)
    this.ledger = dependencies.ledger ?? new PreparedWorkLedgerService(db)
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedAtomicUnitShadowPipelineExecutionResult> {
    const claim = await this.store.loadClaimed(input)
    if (!claim) throw new Error('PREPARED_ATOMIC_UNIT_CLAIM_MISSING')
    if (!isPreparedAtomicUnitShadowProfile(claim.laneVariant)) {
      throw new Error(`UNSUPPORTED_ATOMIC_UNIT_SHADOW_VARIANT:${claim.laneVariant}`)
    }
    if (claim.deletedAt || claim.noAiUsage) {
      throw new Error('PREPARED_ATOMIC_UNIT_SOURCE_POLICY_BLOCKED')
    }

    try {
      const artifact = await this.materializer.materialize(claim)
      if (
        artifact.schema !== PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA ||
        artifact.source_hash !== claim.sourceHash ||
        artifact.profile !== claim.laneVariant ||
        artifact.status !== 'shadowed' ||
        artifact.unit_count + artifact.candidate_count < 1 ||
        !artifact.rollout_decision_id
      ) {
        throw new Error('PREPARED_ATOMIC_UNIT_ARTIFACT_INVALID')
      }
      if (!(await this.store.stageArtifact({ claim, artifact }))) {
        throw new Error('PREPARED_ATOMIC_UNIT_ARTIFACT_FENCE_REJECTED')
      }
      const metrics = artifact as unknown as Record<string, unknown>
      const completed = await this.ledger.complete({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        metrics,
      })
      if (!completed) throw new Error('PREPARED_COMPLETION_FENCE_REJECTED')
      return {
        preparedJobId: input.preparedJobId,
        lane: 'prepared.atomic_unit',
        completed: true,
        nextPreparedJobId: null,
        metrics,
      }
    } catch (error) {
      await this.ledger.fail({
        tenantId: input.tenantId,
        preparedJobId: input.preparedJobId,
        workerId: input.workerId,
        leaseGeneration: input.leaseGeneration,
        // A budget refusal is recognised by the ledger and parks the job (finding F38).
        cause: error,
        error: {
          code: 'PREPARED_ATOMIC_UNIT_SHADOW_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      })
      throw error
    }
  }
}

class KyselyPreparedAtomicUnitShadowPipelineStore implements PreparedAtomicUnitShadowPipelineStore {
  constructor(private readonly db: Kysely<Database>) {}

  async loadClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }): Promise<PreparedAtomicUnitShadowClaim | null> {
    const row = await this.db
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
      .select([
        'job.id',
        'job.tenant_id',
        'job.object_ref_id',
        'job.source_hash',
        'job.priority_class',
        'job.parent_broker_run_id',
        'requirement.lane_variant',
        'object_ref.object_type',
        'object_ref.object_id',
        'object_ref.source_version',
        'object_ref.no_ai_usage',
        'object_ref.deleted_at',
        'object_ref.visibility_scope',
        'job.metrics_json',
      ])
      .where('job.id', '=', input.preparedJobId)
      .where('job.tenant_id', '=', input.tenantId)
      .where('job.lane', '=', 'prepared.atomic_unit')
      .where('job.status', '=', 'running')
      .where('job.lease_owner', '=', input.workerId)
      .where('job.lease_generation', '=', String(input.leaseGeneration))
      .executeTakeFirst()
    if (!row?.object_ref_id) return null
    return {
      preparedJobId: row.id,
      tenantId: row.tenant_id,
      workerId: input.workerId,
      leaseGeneration: input.leaseGeneration,
      objectRefId: row.object_ref_id,
      objectType: row.object_type,
      objectId: row.object_id,
      sourceHash: row.source_hash,
      sourceVersion: row.source_version,
      laneVariant: row.lane_variant,
      priorityClass: row.priority_class,
      parentBrokerRunId: row.parent_broker_run_id,
      noAiUsage: row.no_ai_usage,
      deletedAt: row.deleted_at,
      visibilityScope: row.visibility_scope,
      metrics: row.metrics_json,
    }
  }

  async stageArtifact(input: {
    claim: PreparedAtomicUnitShadowClaim
    artifact: PreparedAtomicUnitShadowArtifact
  }): Promise<boolean> {
    const updated = await this.db
      .updateTable('prepared_job')
      .set({
        metrics_json: sql`prepared_job.metrics_json || ${jsonb(input.artifact)}`,
      })
      .where('id', '=', input.claim.preparedJobId)
      .where('tenant_id', '=', input.claim.tenantId)
      .where('status', '=', 'running')
      .where('lease_owner', '=', input.claim.workerId)
      .where('lease_generation', '=', String(input.claim.leaseGeneration))
      .where('source_hash', '=', input.claim.sourceHash)
      .returning('id')
      .executeTakeFirst()
    return Boolean(updated?.id)
  }
}

class InitiativeAtomicUnitShadowMaterializer implements PreparedAtomicUnitShadowMaterializer {
  constructor(private readonly db: Kysely<Database>) {}

  async materialize(
    claim: PreparedAtomicUnitShadowClaim
  ): Promise<PreparedAtomicUnitShadowArtifact> {
    if (claim.objectType !== 'initiative') {
      throw new Error(`UNSUPPORTED_ATOMIC_UNIT_OBJECT_TYPE:${claim.objectType}`)
    }
    const initiative = await this.db
      .selectFrom('initiative')
      .select([
        'id',
        'tenant_id',
        'name',
        'status',
        sql<string | null>`initiative.target_date::text`.as('target_date'),
        'updated_at',
      ])
      .where('tenant_id', '=', claim.tenantId)
      .where('id', '=', claim.objectId)
      .executeTakeFirstOrThrow()
    const fingerprintRuntime = createAtomicUnitFingerprintRuntime(this.db)
    await fingerprintRuntime.ensureTenantKey(claim.tenantId)
    const rollout = new AtomicUnitRolloutService(
      new AtomicUnitToolBrokerDecisionStore(new ToolBrokerRolloutService(this.db))
    )
    const unavailableCandidateBoundary = {
      create: async () => {
        throw new Error('Initiative prepared shadow materialization cannot persist proposals.')
      },
      intakeCandidate: async () => {
        throw new Error('Initiative prepared shadow materialization cannot persist proposals.')
      },
    }
    const pilot = new AtomicUnitInitiativePilotService(
      rollout,
      fingerprintRuntime.fingerprints,
      unavailableCandidateBoundary,
      unavailableCandidateBoundary
    )
    const snapshot: InitiativeCanonicalSnapshot = {
      tenant_id: claim.tenantId,
      initiative_id: initiative.id,
      name: initiative.name,
      status: initiative.status,
      target_date: initiative.target_date ?? undefined,
      source_version: String(claim.sourceVersion),
      source_hash: claim.sourceHash,
      observed_at: initiative.updated_at.toISOString(),
      current: true,
      visible: claim.visibilityScope !== 'restricted',
      deleted: false,
      no_ai_usage: false,
    }
    const result = await pilot.virtualUnits(snapshot)
    if (result.status !== 'shadowed' || !result.rollout.decision_id) {
      throw new Error(`INITIATIVE_ATOMIC_UNIT_SHADOW_${result.status.toUpperCase()}`)
    }
    const labelKeys = result.units.map((unit) => unit.meaning.label.key).sort()
    const semanticFingerprints = result.units.map((unit) => unit.semantic_fingerprint).sort()
    const identity = {
      profile: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
      source_hash: claim.sourceHash,
      labels: labelKeys,
      semantic_fingerprints: semanticFingerprints,
      rollout_decision_id: result.rollout.decision_id,
    }
    return {
      schema: PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA,
      profile: PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT,
      status: 'shadowed',
      source_hash: claim.sourceHash,
      artifact_fingerprint: atomicUnitShadowArtifactFingerprint(identity),
      unit_count: result.units.length,
      candidate_count: 0,
      label_keys: labelKeys,
      semantic_fingerprints: semanticFingerprints,
      rollout_decision_id: result.rollout.decision_id,
      limitations: result.limitations,
    }
  }
}

export interface PreparedAtomicUnitDamMaterializerPort {
  materialize(
    input: Readonly<AtomicUnitDamPreparedMaterializationInput>
  ): Promise<AtomicUnitDamPreparedMaterializationResult>
}

export class PreparedAtomicUnitShadowMaterializerRouter implements PreparedAtomicUnitShadowMaterializer {
  private readonly initiative: PreparedAtomicUnitShadowMaterializer
  private readonly dam: PreparedAtomicUnitDamMaterializerPort

  constructor(
    db: Kysely<Database>,
    dependencies: {
      initiative?: PreparedAtomicUnitShadowMaterializer
      dam?: PreparedAtomicUnitDamMaterializerPort
    } = {}
  ) {
    this.initiative = dependencies.initiative ?? new InitiativeAtomicUnitShadowMaterializer(db)
    this.dam = dependencies.dam ?? new AtomicUnitDamPreparedRuntime(db).materializer
  }

  materialize(claim: PreparedAtomicUnitShadowClaim): Promise<PreparedAtomicUnitShadowArtifact> {
    if (claim.laneVariant === PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT) {
      return this.initiative.materialize(claim)
    }
    if (claim.laneVariant === PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT) {
      return this.materializeDam(claim)
    }
    throw new Error(`UNSUPPORTED_ATOMIC_UNIT_SHADOW_VARIANT:${claim.laneVariant}`)
  }

  private async materializeDam(
    claim: PreparedAtomicUnitShadowClaim
  ): Promise<PreparedAtomicUnitShadowArtifact> {
    const request = damRequestFromClaim(claim)
    const result = await this.dam.materialize(request)
    if (result.status !== 'shadowed') {
      throw new Error(`DAM_ATOMIC_UNIT_SHADOW_ABSTAINED:${result.code}`)
    }
    const persistedLabels = result.artifact.candidate_outcomes
      .filter((outcome) => outcome.disposition === 'persisted' && outcome.label_key)
      .map((outcome) => outcome.label_key!)
    return {
      schema: PREPARED_ATOMIC_UNIT_SHADOW_ARTIFACT_SCHEMA,
      profile: PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT,
      status: 'shadowed',
      source_hash: claim.sourceHash,
      artifact_fingerprint: result.artifact.artifact_fingerprint,
      unit_count: result.artifact.virtual_unit_count,
      candidate_count: result.artifact.persisted_candidate_count,
      label_keys: [
        ...new Set([
          ...result.artifact.virtual_units.map((unit) => unit.label_key),
          ...persistedLabels,
        ]),
      ].sort(),
      semantic_fingerprints: result.artifact.virtual_units
        .map((unit) => unit.semantic_fingerprint)
        .sort(),
      rollout_decision_id: result.artifact.rollout_decision_id,
      limitations: result.artifact.limitations,
    }
  }
}

function isPreparedAtomicUnitShadowProfile(
  value: string
): value is PreparedAtomicUnitShadowProfile {
  return (
    value === PREPARED_ATOMIC_UNIT_INITIATIVE_SHADOW_VARIANT ||
    value === PREPARED_ATOMIC_UNIT_DAM_SHADOW_VARIANT
  )
}

export function damRequestFromClaim(
  claim: PreparedAtomicUnitShadowClaim
): AtomicUnitDamPreparedMaterializationInput {
  const value = claim.metrics.atomic_unit_dam_request
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('DAM_ATOMIC_UNIT_SHADOW_REQUEST_MISSING')
  }
  const request = value as Record<string, unknown>
  const assetId = requiredString(request.asset_id, 'asset_id')
  const assetVersionId = requiredString(request.asset_version_id, 'asset_version_id')
  const sourceObjectType = request.source_object_type
  if (sourceObjectType !== 'asset' && sourceObjectType !== 'asset_version') {
    throw new Error('DAM_ATOMIC_UNIT_SHADOW_REQUEST_INVALID:source_object_type')
  }
  if (claim.objectType !== sourceObjectType) {
    throw new Error('DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_MISMATCH')
  }
  if (
    (claim.objectType === 'asset' && claim.objectId !== assetId) ||
    (claim.objectType === 'asset_version' && claim.objectId !== assetVersionId) ||
    (claim.objectType !== 'asset' && claim.objectType !== 'asset_version')
  ) {
    throw new Error('DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_MISMATCH')
  }
  const proposals = Array.isArray(request.proposals)
    ? (request.proposals as AtomicUnitDamSelectedProposal[])
    : null
  if (!proposals) throw new Error('DAM_ATOMIC_UNIT_SHADOW_REQUEST_INVALID:proposals')
  const expectedSourceHash = requiredString(request.expected_source_hash, 'expected_source_hash')
  if (expectedSourceHash !== claim.sourceHash) {
    throw new Error('DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_HASH_MISMATCH')
  }
  const expectedSourceVersion = requiredString(
    request.expected_source_version,
    'expected_source_version'
  )
  if (expectedSourceVersion !== String(claim.sourceVersion)) {
    throw new Error('DAM_ATOMIC_UNIT_SHADOW_REQUEST_SOURCE_VERSION_MISMATCH')
  }
  return {
    tenant_id: claim.tenantId,
    profile_id: ATOMIC_UNIT_DAM_PREPARED_PROFILE_ID,
    selection_id: requiredString(request.selection_id, 'selection_id'),
    asset_id: assetId,
    asset_version_id: assetVersionId,
    source_object_type: sourceObjectType,
    expected_source_version: expectedSourceVersion,
    expected_source_hash: expectedSourceHash,
    proposals,
    request_fingerprint: requiredString(request.request_fingerprint, 'request_fingerprint'),
  }
}

function requiredString(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`DAM_ATOMIC_UNIT_SHADOW_REQUEST_INVALID:${field}`)
  }
  return value.trim()
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}
