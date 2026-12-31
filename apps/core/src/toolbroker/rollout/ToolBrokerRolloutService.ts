import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'

import { recordStepDatabaseAuditedRead } from '../../ai-employees/canonical/runtime/stepTimings'
import { getDatabase } from '../../config/database'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import {
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND,
  ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA,
  assertPassingAtomicUnitEmailExtractionQualification,
  atomicUnitEmailExtractionQualificationArtifactSchema,
  atomicUnitEmailExtractionQualificationReproductionSchema,
  reproduceAtomicUnitEmailExtractionQualification,
} from '../../services/atomic-units/promotion/AtomicUnitEmailExtractionQualificationContracts'
import type { AtomicUnitEmailExtractionSourceFamily } from '../../services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry'
// Routed through the reviewed `services/atomic-units` seam rather than reaching into
// `services/semantic-memory/**` directly. `EmailAtomicUnitMaterializationContract` re-exports this
// binding verbatim and is on the reviewed consumer list; this file already imports from that layer
// (above) and from `CapabilityOwnershipRegistry` (below), which imports the same constant. The
// dependency category is legitimate -- the Tool Broker needs family/capability-id identity -- but
// the direct route bypassed two already-reviewed seams the file was using anyway.
import { EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY } from '../../services/atomic-units/EmailAtomicUnitMaterializationContract'
import {
  getToolBrokerCapabilityOwner,
  listToolBrokerCapabilityOwners,
} from '../governance/CapabilityOwnershipRegistry'
import { ToolBrokerError } from '../errors/ToolBrokerError'
import {
  reproduceToolBrokerScorecard,
  TOOL_BROKER_SCORECARD_REPRODUCTION_SCHEMA,
} from './ToolBrokerEvaluationService'
import {
  assertPassingToolBrokerRepresentativeSuiteReport,
  TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
} from './ToolBrokerRepresentativeSuite'
import {
  type ToolBrokerEffectiveRollout,
  type ToolBrokerRolloutStage,
  type ToolBrokerScorecardGate,
} from './types'
import {
  evaluateToolBrokerEffectiveRollout as effectiveFromRow,
  isToolBrokerRolloutStage as isRolloutStage,
  type ToolBrokerRolloutExecutionRole,
} from './ToolBrokerEffectiveRolloutPolicy'

export type { ToolBrokerEffectiveRollout } from './types'
export type { ToolBrokerRolloutExecutionRole } from './ToolBrokerEffectiveRolloutPolicy'

export const TOOL_BROKER_ROLLOUT_POLICY_EVIDENCE_SCHEMA =
  'sara.toolbroker.effective-rollout.v1' as const
export const TOOL_BROKER_ROLLOUT_DECISION_EVIDENCE_SCHEMA =
  'sara.toolbroker.rollout-decision-evidence.v1' as const

export function toolBrokerRolloutLockKey(
  tenantId: string,
  capabilityId: string,
  capabilityVersion: string
): string {
  return [tenantId, capabilityId, capabilityVersion].join('\u001f')
}

export interface ToolBrokerRolloutCapabilityRef {
  capabilityId: string
  capabilityVersion: string
}

export interface RequestToolBrokerRolloutDecisionInput extends ToolBrokerRolloutCapabilityRef {
  tenantId: string
  idempotencyKey: string
  toStage: ToolBrokerRolloutStage
  reason: string
  decidedBy?: string | null
  scorecardId?: string | null
  emergencyDisabled?: boolean
  executionRole?: ToolBrokerRolloutExecutionRole
  /**
   * Coordinator-only opt-in for an owner-approved direct initial -> canary
   * transition. The capability owner must also explicitly allow this path.
   */
  directCanaryOptIn?: boolean
  /** Platform-operator authorization for an exact owner-declared live stage. */
  operatorActivationOptIn?: boolean
  expectedDecisionId?: string | null
}

/**
 * Execution roles are asserted by server-owned runtime paths, never by model
 * payloads. They let evaluation use an explicit shadow stage without making
 * that stage user-executable.
 */
export interface ToolBrokerRolloutDecisionRecord {
  id: string
  decision_sequence: string
  capability_id: string
  capability_version: string
  from_stage: ToolBrokerRolloutStage | null
  to_stage: ToolBrokerRolloutStage
  decision: 'applied' | 'rejected'
  emergency_disabled: boolean
  scorecard_id: string | null
  reason: string
  evidence: Record<string, unknown>
  decision_hash: string
  created_at: string
}

export interface ToolBrokerRolloutDecisionResult {
  decision: ToolBrokerRolloutDecisionRecord
  effective: ToolBrokerEffectiveRollout
}

interface ToolBrokerRolloutDecisionRow {
  id: string
  decision_sequence: number | string
  tenant_id: string
  capability_id: string
  capability_version: string
  idempotency_key: string
  from_stage: ToolBrokerRolloutStage | null
  to_stage: ToolBrokerRolloutStage
  decision: 'applied' | 'rejected'
  emergency_disabled: boolean
  scorecard_id: string | null
  reason: string
  evidence_json: unknown
  decision_hash: string
  created_at: Date | string
}

interface ToolBrokerScorecardRow {
  id: string
  tenant_id: string
  capability_id: string
  capability_version: string
  scorecard_hash: string
  status: 'passed' | 'failed' | 'incomplete'
  sample_size: number | string
  critical_regression_count: number | string
  gates_json: unknown
}

interface ToolBrokerScorecardArtifactRow {
  artifact_kind: string
  artifact_hash: string
  schema_version: string
  artifact_json: unknown
}

export interface InsertToolBrokerRolloutDecision {
  tenantId: string
  capabilityId: string
  capabilityVersion: string
  idempotencyKey: string
  fromStage: ToolBrokerRolloutStage | null
  toStage: ToolBrokerRolloutStage
  decision: 'applied' | 'rejected'
  emergencyDisabled: boolean
  scorecardId: string | null
  reason: string
  decidedBy: string | null
  evidence: Record<string, unknown>
  decisionHash: string
}

export interface ToolBrokerRolloutStore {
  withCapabilityLock?<T>(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string,
    operation: (store: ToolBrokerRolloutStore) => Promise<T>
  ): Promise<T>
  findDecisionByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<ToolBrokerRolloutDecisionRow | null>
  findLatestApplied(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerRolloutDecisionRow | null>
  findLatestAppliedMany(
    tenantId: string,
    capabilities: ToolBrokerRolloutCapabilityRef[]
  ): Promise<ToolBrokerRolloutDecisionRow[]>
  findScorecard(tenantId: string, scorecardId: string): Promise<ToolBrokerScorecardRow | null>
  findScorecardArtifacts(
    tenantId: string,
    scorecardId: string
  ): Promise<ToolBrokerScorecardArtifactRow[]>
  insertDecision(input: InsertToolBrokerRolloutDecision): Promise<ToolBrokerRolloutDecisionRow>
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value ?? null)}::jsonb`
}

export class KyselyToolBrokerRolloutStore implements ToolBrokerRolloutStore {
  constructor(private readonly db: Kysely<any>) {}

  async withCapabilityLock<T>(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string,
    operation: (store: ToolBrokerRolloutStore) => Promise<T>
  ): Promise<T> {
    const lockKey = toolBrokerRolloutLockKey(tenantId, capabilityId, capabilityVersion)
    return this.db.transaction().execute(async (transaction) => {
      await sql`select pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(transaction)
      return operation(new KyselyToolBrokerRolloutStore(transaction as Kysely<any>))
    })
  }

  async findDecisionByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<ToolBrokerRolloutDecisionRow | null> {
    return (
      (await (this.db as any)
        .selectFrom('tool_broker_capability_rollout_decision')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('idempotency_key', '=', idempotencyKey)
        .executeTakeFirst()) ?? null
    )
  }

  async findLatestApplied(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerRolloutDecisionRow | null> {
    return (
      (await (this.db as any)
        .selectFrom('tool_broker_capability_rollout_decision')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('capability_id', '=', capabilityId)
        .where('capability_version', '=', capabilityVersion)
        .where('decision', '=', 'applied')
        .orderBy('decision_sequence', 'desc')
        .executeTakeFirst()) ?? null
    )
  }

  async findLatestAppliedMany(
    tenantId: string,
    capabilities: ToolBrokerRolloutCapabilityRef[]
  ): Promise<ToolBrokerRolloutDecisionRow[]> {
    if (capabilities.length === 0) return []

    return (this.db as any)
      .selectFrom('tool_broker_capability_rollout_decision')
      .distinctOn(['capability_id', 'capability_version'])
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('decision', '=', 'applied')
      .where((expressionBuilder: any) =>
        expressionBuilder.or(
          capabilities.map((capability) =>
            expressionBuilder.and([
              expressionBuilder('capability_id', '=', capability.capabilityId),
              expressionBuilder('capability_version', '=', capability.capabilityVersion),
            ])
          )
        )
      )
      .orderBy('capability_id', 'asc')
      .orderBy('capability_version', 'asc')
      .orderBy('decision_sequence', 'desc')
      .execute()
  }

  async findScorecard(
    tenantId: string,
    scorecardId: string
  ): Promise<ToolBrokerScorecardRow | null> {
    return (
      (await (this.db as any)
        .selectFrom('tool_broker_capability_scorecard')
        .select([
          'id',
          'tenant_id',
          'capability_id',
          'capability_version',
          'scorecard_hash',
          'status',
          'sample_size',
          'critical_regression_count',
          'gates_json',
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', scorecardId)
        .executeTakeFirst()) ?? null
    )
  }

  async findScorecardArtifacts(
    tenantId: string,
    scorecardId: string
  ): Promise<ToolBrokerScorecardArtifactRow[]> {
    return this.db
      .selectFrom('tool_broker_evaluation_artifact')
      .select(['artifact_kind', 'artifact_hash', 'schema_version', 'artifact_json'])
      .where('tenant_id', '=', tenantId)
      .where('scorecard_id', '=', scorecardId)
      .where('artifact_kind', 'in', [
        'representative_suite',
        'scorecard_reproduction',
        ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND,
        ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND,
      ])
      .orderBy('artifact_kind', 'asc')
      .execute()
  }

  async insertDecision(
    input: InsertToolBrokerRolloutDecision
  ): Promise<ToolBrokerRolloutDecisionRow> {
    const inserted = await (this.db as any)
      .insertInto('tool_broker_capability_rollout_decision')
      .values({
        tenant_id: input.tenantId,
        capability_id: input.capabilityId,
        capability_version: input.capabilityVersion,
        idempotency_key: input.idempotencyKey,
        from_stage: input.fromStage,
        to_stage: input.toStage,
        decision: input.decision,
        emergency_disabled: input.emergencyDisabled,
        scorecard_id: input.scorecardId,
        reason: input.reason,
        decided_by: input.decidedBy,
        evidence_json: jsonb(input.evidence),
        decision_hash: input.decisionHash,
      })
      .onConflict((conflict: any) => conflict.columns(['tenant_id', 'idempotency_key']).doNothing())
      .returningAll()
      .executeTakeFirst()

    if (inserted) return inserted

    const existing = await this.findDecisionByIdempotencyKey(input.tenantId, input.idempotencyKey)
    if (!existing) throw new Error('Tool Broker rollout decision insert conflicted without a row.')
    return existing
  }
}

const PRODUCTION_STAGE_INDEX: Partial<Record<ToolBrokerRolloutStage, number>> = {
  canary: 0,
  preferred: 1,
  default: 2,
}

const LEGAL_ROLLOUT_STAGE_TRANSITIONS = {
  initial: ['disabled', 'shadow'],
  disabled: ['disabled', 'shadow'],
  shadow: ['disabled', 'shadow', 'canary'],
  canary: ['disabled', 'shadow', 'canary', 'preferred'],
  preferred: ['disabled', 'shadow', 'canary', 'preferred', 'default'],
  default: ['disabled', 'shadow', 'canary', 'preferred', 'default'],
} as const satisfies Record<ToolBrokerRolloutStage | 'initial', readonly ToolBrokerRolloutStage[]>

function capabilityKey(capabilityId: string, capabilityVersion: string): string {
  return `${capabilityId}\u0000${capabilityVersion}`
}

function isUndefinedTableError(error: unknown): boolean {
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    (error as { code?: unknown }).code === '42P01'
  )
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string') {
    try {
      return asRecord(JSON.parse(value))
    } catch {
      return {}
    }
  }
  return {}
}

function scorecardGates(value: unknown): {
  gates: ToolBrokerScorecardGate[]
  valid: boolean
} {
  const parsed = typeof value === 'string' ? safeJson(value) : value
  if (!Array.isArray(parsed)) return { gates: [], valid: false }
  const gates = parsed.filter(
    (gate): gate is ToolBrokerScorecardGate =>
      Boolean(gate) &&
      typeof gate === 'object' &&
      typeof (gate as ToolBrokerScorecardGate).gate_key === 'string' &&
      typeof (gate as ToolBrokerScorecardGate).passed === 'boolean' &&
      typeof (gate as ToolBrokerScorecardGate).critical === 'boolean' &&
      ['eq', 'gte', 'lte'].includes((gate as ToolBrokerScorecardGate).comparator) &&
      (typeof (gate as ToolBrokerScorecardGate).threshold === 'number' ||
        typeof (gate as ToolBrokerScorecardGate).threshold === 'boolean')
  )
  return { gates, valid: gates.length > 0 && gates.length === parsed.length }
}

function safeJson(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null'
  if (typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value)
  if (typeof value === 'number') {
    if (!Number.isFinite(value))
      throw new Error('Canonical JSON cannot contain non-finite numbers.')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (typeof value !== 'object' || value === undefined) {
    throw new Error('Canonical JSON cannot contain undefined or non-JSON values.')
  }
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`)
    .join(',')}}`
}

export function hashToolBrokerRolloutDecision(
  input: Omit<InsertToolBrokerRolloutDecision, 'decisionHash'>
): string {
  return createHash('sha256')
    .update(
      canonicalJson({
        tenant_id: input.tenantId,
        capability_id: input.capabilityId,
        capability_version: input.capabilityVersion,
        idempotency_key: input.idempotencyKey,
        from_stage: input.fromStage,
        to_stage: input.toStage,
        decision: input.decision,
        emergency_disabled: input.emergencyDisabled,
        scorecard_id: input.scorecardId,
        reason: input.reason,
        decided_by: input.decidedBy,
        evidence: input.evidence,
      })
    )
    .digest('hex')
}

function createdAtIso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function effectiveWithoutDecision(
  capability: ToolBrokerRolloutCapabilityRef,
  executionRole: ToolBrokerRolloutExecutionRole
): ToolBrokerEffectiveRollout {
  return effectiveFromRow(capability, null, executionRole)
}

function decisionRecord(row: ToolBrokerRolloutDecisionRow): ToolBrokerRolloutDecisionRecord {
  return {
    id: row.id,
    decision_sequence: String(row.decision_sequence),
    capability_id: row.capability_id,
    capability_version: row.capability_version,
    from_stage: row.from_stage,
    to_stage: row.to_stage,
    decision: row.decision,
    emergency_disabled: Boolean(row.emergency_disabled),
    scorecard_id: row.scorecard_id,
    reason: row.reason,
    evidence: asRecord(row.evidence_json),
    decision_hash: row.decision_hash,
    created_at: createdAtIso(row.created_at),
  }
}

function requiresPassingScorecard(
  fromStage: ToolBrokerRolloutStage | null,
  toStage: ToolBrokerRolloutStage
): boolean {
  const targetIndex = PRODUCTION_STAGE_INDEX[toStage]
  if (targetIndex === undefined) return false
  const currentIndex = fromStage ? PRODUCTION_STAGE_INDEX[fromStage] : undefined
  return currentIndex === undefined || targetIndex > currentIndex
}

function stageRequiresScorecard(stage: ToolBrokerRolloutStage): boolean {
  return PRODUCTION_STAGE_INDEX[stage] !== undefined
}

function stageRequiresCurrentBroaderSuite(stage: ToolBrokerRolloutStage): boolean {
  return stage === 'preferred' || stage === 'default'
}

type EmailExtractionCanarySourceFamily = Extract<
  AtomicUnitEmailExtractionSourceFamily,
  'email_message' | 'email_thread'
>

const EMAIL_EXTRACTION_CANARY_SOURCE_FAMILIES = [
  'email_message',
  'email_thread',
] as const satisfies readonly EmailExtractionCanarySourceFamily[]

function emailExtractionCanarySourceFamily(
  capabilityId: string
): EmailExtractionCanarySourceFamily | null {
  return (
    EMAIL_EXTRACTION_CANARY_SOURCE_FAMILIES.find(
      (sourceFamily) =>
        EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[sourceFamily] === capabilityId
    ) ?? null
  )
}

interface EmailExtractionCanaryQualification {
  passed: boolean
  blocker: string | null
  qualificationArtifactHash: string | null
  reproductionArtifactHash: string | null
}

function evaluateEmailExtractionCanaryQualification(input: {
  capabilityId: string
  capabilityVersion: string
  sourceFamily: EmailExtractionCanarySourceFamily
  scorecardId: string
  scorecardHash: string
  artifacts: ToolBrokerScorecardArtifactRow[]
}): EmailExtractionCanaryQualification {
  const qualificationArtifacts = input.artifacts.filter(
    (artifact) =>
      artifact.artifact_kind === ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_KIND
  )
  const reproductionArtifacts = input.artifacts.filter(
    (artifact) =>
      artifact.artifact_kind ===
      ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_ARTIFACT_KIND
  )
  if (qualificationArtifacts.length !== 1 || reproductionArtifacts.length !== 1) {
    return {
      passed: false,
      blocker:
        'Email canary promotion is blocked: no unique durable Email extraction qualification and reproduction pair is bound to this exact-version scorecard.',
      qualificationArtifactHash: qualificationArtifacts[0]?.artifact_hash ?? null,
      reproductionArtifactHash: reproductionArtifacts[0]?.artifact_hash ?? null,
    }
  }

  const qualificationRow = qualificationArtifacts[0]!
  const reproductionRow = reproductionArtifacts[0]!
  try {
    if (
      qualificationRow.schema_version !==
        ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_ARTIFACT_SCHEMA ||
      reproductionRow.schema_version !==
        ATOMIC_UNIT_EMAIL_EXTRACTION_QUALIFICATION_REPRODUCTION_SCHEMA
    ) {
      throw new Error('Email extraction qualification schema mismatch.')
    }

    const qualificationPayload = atomicUnitEmailExtractionQualificationArtifactSchema.parse(
      qualificationRow.artifact_json
    )
    if (
      qualificationPayload.source_family !== input.sourceFamily ||
      qualificationPayload.binding.capability_id !== input.capabilityId ||
      qualificationPayload.binding.capability_version !== input.capabilityVersion ||
      qualificationPayload.scorecard.canonical_tool_broker_scorecard_id !== input.scorecardId ||
      qualificationPayload.scorecard.canonical_tool_broker_scorecard_hash !== input.scorecardHash
    ) {
      throw new Error('Email extraction qualification identity mismatch.')
    }
    const expected = {
      qualification_id: qualificationPayload.qualification_id,
      source_family: input.sourceFamily,
      binding: qualificationPayload.binding,
      scorecard: qualificationPayload.scorecard,
    }
    const qualification = assertPassingAtomicUnitEmailExtractionQualification(
      qualificationRow.artifact_json,
      expected
    )
    const reproductionPayload = atomicUnitEmailExtractionQualificationReproductionSchema.parse(
      reproductionRow.artifact_json
    )
    if (
      reproductionPayload.replay_input.source_family !== input.sourceFamily ||
      reproductionPayload.replay_input.binding.capability_id !== input.capabilityId ||
      reproductionPayload.replay_input.binding.capability_version !== input.capabilityVersion ||
      reproductionPayload.expected_qualification_artifact_hash !== qualification.artifact_hash
    ) {
      throw new Error('Email extraction qualification reproduction identity mismatch.')
    }
    const reproduced = reproduceAtomicUnitEmailExtractionQualification(
      reproductionRow.artifact_json,
      expected
    )
    if (reproduced.artifact_hash !== qualification.artifact_hash) {
      throw new Error('Email extraction qualification pair mismatch.')
    }
  } catch {
    return {
      passed: false,
      blocker:
        'Email canary promotion is blocked: the durable qualification pair does not cryptographically reproduce passing representative evidence for this exact family and capability version.',
      qualificationArtifactHash: qualificationRow.artifact_hash,
      reproductionArtifactHash: reproductionRow.artifact_hash,
    }
  }

  return {
    passed: true,
    blocker: null,
    qualificationArtifactHash: qualificationRow.artifact_hash,
    reproductionArtifactHash: reproductionRow.artifact_hash,
  }
}

interface CurrentBroaderSuiteQualification {
  passed: boolean
  blocker: string | null
  representativeSuiteArtifactHash: string | null
  scorecardReproductionArtifactHash: string | null
}

function evaluateCurrentBroaderSuiteQualification(input: {
  capabilityId: string
  capabilityVersion: string
  scorecard: ToolBrokerScorecardRow
  gates: ToolBrokerScorecardGate[]
  artifacts: ToolBrokerScorecardArtifactRow[]
}): CurrentBroaderSuiteQualification {
  const representativeArtifacts = input.artifacts.filter(
    (artifact) => artifact.artifact_kind === 'representative_suite'
  )
  const reproductionArtifacts = input.artifacts.filter(
    (artifact) => artifact.artifact_kind === 'scorecard_reproduction'
  )
  if (representativeArtifacts.length !== 1 || reproductionArtifacts.length !== 1) {
    return {
      passed: false,
      blocker:
        'Preferred/default promotion is blocked: no unique durable broader-suite/Wave-2 qualification pair is bound to this exact-version scorecard.',
      representativeSuiteArtifactHash: representativeArtifacts[0]?.artifact_hash ?? null,
      scorecardReproductionArtifactHash: reproductionArtifacts[0]?.artifact_hash ?? null,
    }
  }

  const representativeArtifact = representativeArtifacts[0]!
  const reproductionArtifact = reproductionArtifacts[0]!
  if (representativeArtifact.schema_version !== TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA) {
    return {
      passed: false,
      blocker:
        'Preferred/default promotion is blocked: the representative-suite artifact is not the current V3 broader-suite/Wave-2 contract.',
      representativeSuiteArtifactHash: representativeArtifact.artifact_hash,
      scorecardReproductionArtifactHash: reproductionArtifact.artifact_hash,
    }
  }

  let representativeSuite: ReturnType<typeof assertPassingToolBrokerRepresentativeSuiteReport>
  try {
    representativeSuite = assertPassingToolBrokerRepresentativeSuiteReport(
      representativeArtifact.artifact_json,
      { id: input.capabilityId, version: input.capabilityVersion }
    )
  } catch {
    return {
      passed: false,
      blocker:
        'Preferred/default promotion is blocked: the representative-suite artifact does not prove passing current-policy broader-suite/Wave-2 qualification for this exact capability version.',
      representativeSuiteArtifactHash: representativeArtifact.artifact_hash,
      scorecardReproductionArtifactHash: reproductionArtifact.artifact_hash,
    }
  }
  if (representativeArtifact.artifact_hash !== representativeSuite.artifact_hash) {
    return {
      passed: false,
      blocker:
        'Preferred/default promotion is blocked: the persisted representative-suite identity does not match its immutable V3 payload.',
      representativeSuiteArtifactHash: representativeArtifact.artifact_hash,
      scorecardReproductionArtifactHash: reproductionArtifact.artifact_hash,
    }
  }

  const reproduction = asRecord(reproductionArtifact.artifact_json)
  let reproduced: ReturnType<typeof reproduceToolBrokerScorecard>
  try {
    if (
      reproductionArtifact.schema_version !== TOOL_BROKER_SCORECARD_REPRODUCTION_SCHEMA ||
      reproductionArtifact.artifact_hash !== reproduction.artifact_hash ||
      reproduction.capability_id !== input.capabilityId ||
      reproduction.capability_version !== input.capabilityVersion ||
      asRecord(reproduction.representative_suite).artifact_hash !==
        representativeSuite.artifact_hash
    ) {
      throw new Error('Scorecard reproduction identity mismatch.')
    }
    reproduced = reproduceToolBrokerScorecard(reproduction)
  } catch {
    return {
      passed: false,
      blocker:
        'Preferred/default promotion is blocked: the scorecard-reproduction artifact does not reproduce the same current-policy exact-version broader-suite/Wave-2 qualification.',
      representativeSuiteArtifactHash: representativeArtifact.artifact_hash,
      scorecardReproductionArtifactHash: reproductionArtifact.artifact_hash,
    }
  }

  const reproducedScorecard = reproduced.scorecard
  const exactScorecardReproduced =
    reproduced.status === 'passed' &&
    reproduced.failures.length === 0 &&
    reproducedScorecard.passed &&
    reproducedScorecard.capability_id === input.capabilityId &&
    reproducedScorecard.capability_version === input.capabilityVersion &&
    reproducedScorecard.representative_suite_artifact_hash === representativeSuite.artifact_hash &&
    reproducedScorecard.sample_size === Number(input.scorecard.sample_size) &&
    reproducedScorecard.critical_regression_count ===
      Number(input.scorecard.critical_regression_count) &&
    canonicalJson(reproducedScorecard.gates) === canonicalJson(input.gates)
  if (!exactScorecardReproduced) {
    return {
      passed: false,
      blocker:
        'Preferred/default promotion is blocked: the durable reproduction does not match the exact scorecard revision requested for promotion.',
      representativeSuiteArtifactHash: representativeArtifact.artifact_hash,
      scorecardReproductionArtifactHash: reproductionArtifact.artifact_hash,
    }
  }

  return {
    passed: true,
    blocker: null,
    representativeSuiteArtifactHash: representativeArtifact.artifact_hash,
    scorecardReproductionArtifactHash: reproductionArtifact.artifact_hash,
  }
}

function isLegalRolloutStageTransition(
  currentRow: ToolBrokerRolloutDecisionRow | null,
  fromStage: ToolBrokerRolloutStage | null,
  toStage: ToolBrokerRolloutStage,
  directCanaryOptIn: boolean,
  directCanaryAllowed: boolean,
  operatorActivationOptIn: boolean,
  operatorActivationTarget: ToolBrokerRolloutStage | null
): boolean {
  if (
    operatorActivationOptIn &&
    operatorActivationTarget !== null &&
    toStage === operatorActivationTarget
  ) {
    return true
  }
  if (fromStage === null && toStage === 'canary' && directCanaryOptIn && directCanaryAllowed) {
    return true
  }
  const graphStage = fromStage ?? 'initial'
  if (
    (LEGAL_ROLLOUT_STAGE_TRANSITIONS[graphStage] as readonly ToolBrokerRolloutStage[]).includes(
      toStage
    )
  ) {
    return true
  }

  return Boolean(
    fromStage === 'disabled' &&
    currentRow?.emergency_disabled &&
    currentRow.from_stage === toStage &&
    isRolloutStage(currentRow.from_stage)
  )
}

function assertInput(input: RequestToolBrokerRolloutDecisionInput): void {
  if (!input.tenantId.trim() || !input.capabilityId.trim() || !input.capabilityVersion.trim()) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'Tenant, capability id, and capability version are required.',
    })
  }
  if (!input.idempotencyKey.trim() || !input.reason.trim()) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'Rollout idempotency key and reason are required.',
    })
  }
  if (input.emergencyDisabled && input.toStage !== 'disabled') {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'Emergency disable decisions must target the disabled stage.',
    })
  }
  if (input.directCanaryOptIn && input.toStage !== 'canary') {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'Direct canary opt-in is valid only for a canary rollout decision.',
    })
  }
  if (
    input.operatorActivationOptIn &&
    !(['canary', 'preferred', 'default'] as ToolBrokerRolloutStage[]).includes(input.toStage)
  ) {
    throw new ToolBrokerError({
      code: 'INVALID_ARGUMENT',
      message: 'Operator activation is valid only for an executable rollout stage.',
    })
  }
}

function sameDecisionRequest(
  row: ToolBrokerRolloutDecisionRow,
  input: RequestToolBrokerRolloutDecisionInput
): boolean {
  const evidence = asRecord(row.evidence_json)
  const scorecard = asRecord(evidence.scorecard)
  const transition = asRecord(evidence.transition)
  return (
    row.capability_id === input.capabilityId.trim() &&
    row.capability_version === input.capabilityVersion.trim() &&
    row.to_stage === input.toStage &&
    row.emergency_disabled === Boolean(input.emergencyDisabled) &&
    (scorecard.requested_id ?? null) === (input.scorecardId?.trim() || null) &&
    (transition.expected_decision_id ?? null) ===
      (normalizeExpectedDecisionId(input.expectedDecisionId) ?? null) &&
    Boolean(transition.direct_canary_opt_in) === Boolean(input.directCanaryOptIn) &&
    Boolean(transition.operator_activation_opt_in) === Boolean(input.operatorActivationOptIn) &&
    evidence.requested_reason === input.reason.trim()
  )
}

function normalizeExpectedDecisionId(value: string | null | undefined): string | null | undefined {
  if (value === undefined || value === null) return value
  return value.trim() || null
}

export function toToolBrokerRolloutPolicyEvidence(
  effective: ToolBrokerEffectiveRollout
): Record<string, unknown> {
  return {
    schema: TOOL_BROKER_ROLLOUT_POLICY_EVIDENCE_SCHEMA,
    capability_id: effective.capability_id,
    capability_version: effective.capability_version,
    managed: effective.managed,
    stage: effective.stage,
    execution_allowed: effective.execution_allowed,
    emergency_disabled: effective.emergency_disabled,
    decision_id: effective.decision_id,
    reason: effective.reason,
  }
}

export function toolBrokerRolloutUnavailableReason(
  effective: ToolBrokerEffectiveRollout
): string | null {
  if (effective.execution_allowed) return null
  if (effective.emergency_disabled) {
    return 'The capability is emergency-disabled by an applied rollout decision.'
  }
  if (effective.stage === 'disabled') {
    return 'The capability is disabled by an applied rollout decision.'
  }
  if (effective.stage === 'shadow') {
    return 'The capability is restricted to evaluation-only shadow runs.'
  }
  if (effective.reason) return effective.reason
  return 'The capability is unavailable under the effective rollout policy.'
}

/**
 * How long an applied-decision row is reused before it is read again.
 *
 * One internal read asks the same question three times -- before the run, before the execute, and
 * after it -- with identical arguments, milliseconds apart, and each ask was its own SELECT. The
 * window only has to be wide enough to cover one read for that waste to go away, so it is
 * deliberately far below the 60 s the brief permits: the shorter it is, the sooner an emergency
 * disable made in another process takes effect here, and that is the only thing this trades.
 */
export const TOOL_BROKER_ROLLOUT_DECISION_CACHE_TTL_MS = 15_000

/**
 * A ceiling on cached capability rows, so a process serving many tenants cannot grow this without
 * bound. Eviction is oldest-read-first, which for a TTL cache is also least-useful-first.
 */
export const TOOL_BROKER_ROLLOUT_DECISION_CACHE_MAX_ENTRIES = 512

interface CachedAppliedDecision {
  row: ToolBrokerRolloutDecisionRow | null
  readAtMs: number
}

/*
 * One applied-decision cache per turn, shared by every service instance working in it.
 *
 * The per-instance map below only ever answered one call site: the chat paths build a fresh
 * ToolBrokerRolloutService per tool handler and per capability-graph read, so a turn's thirty
 * identical questions were each asked from an empty map. A turn is the smallest lifetime in which
 * the answer cannot change for this process: `requestDecision` drops the rows it moved, and a
 * decision written by another process is still bounded by the TTL. Nothing survives into the next
 * turn, because the scope key contains the turn identity.
 */
const turnAppliedDecisions = new Map<string, CachedAppliedDecision>()

// A pending read owns only the rows it is still allowed to publish. Removing a key
// revokes that ownership even if the database response arrives after a newer read.
type TurnRows = Map<string, CachedAppliedDecision>
const pendingTurnReads = new Map<string, Promise<TurnRows>>()
let turnInvalidation = 0

/** The current turn's cache scope, or null outside a canonical agent operation. */
function currentTurnScope(): string | null {
  const context = getDatabaseTenantContext()
  const operation = context?.canonicalAgentOperation
  if (!context?.tenantId || !operation || operation.tenantId !== context.tenantId) return null
  const turn = operation.turnId ?? operation.runId
  if (!turn) return null
  return `${operation.tenantId}\u0000${operation.agentId}\u0000${turn}`
}

/** Marker inside the turn map that the registry batch has already been read for this turn. */
const TURN_DECISIONS_FILLED_KEY = '\u0001registry-batch'

let registeredRolloutCapabilitiesCache: ToolBrokerRolloutCapabilityRef[] | null = null

/**
 * Every capability the ownership registry can ask about, as batch refs.
 *
 * The registry is the same authority `requestDecision` already enforces, so a capability that can
 * be granted can also be answered here. Read once; the registry is a frozen module constant.
 */
function registeredRolloutCapabilities(): ToolBrokerRolloutCapabilityRef[] {
  if (!registeredRolloutCapabilitiesCache) {
    registeredRolloutCapabilitiesCache = listToolBrokerCapabilityOwners().map((owner) => ({
      capabilityId: owner.capability_id,
      capabilityVersion: owner.capability_version,
    }))
  }
  return registeredRolloutCapabilitiesCache
}

export class ToolBrokerRolloutService {
  private readonly store: ToolBrokerRolloutStore
  private readonly cacheTtlMs: number
  private readonly nowMs: () => number
  /*
   * Applied-decision rows, keyed by tenant AND capability AND capability VERSION.
   *
   * The version in the key is not a detail. A capability version bump is exactly how a running
   * tool gets silently switched off -- a grant is written per version, so the new version has no
   * applied decision until someone writes one. A key without the version would answer the new
   * version's question with the old version's grant and keep executing a capability that has no
   * rollout at all. Every miss on a version bump is the correct behaviour, not a cost.
   *
   * The ROW is cached, never the verdict: `effectiveFromRow` also depends on the caller's
   * execution role, so a cached verdict would answer an operator's question with a user's answer.
   * Deriving it per call is pure and free.
   */
  private readonly appliedDecisions = new Map<string, CachedAppliedDecision>()

  constructor(
    db: Kysely<any> = getDatabase() as any,
    store?: ToolBrokerRolloutStore,
    options?: { cacheTtlMs?: number; now?: () => number }
  ) {
    this.store = store ?? new KyselyToolBrokerRolloutStore(db)
    this.cacheTtlMs = options?.cacheTtlMs ?? TOOL_BROKER_ROLLOUT_DECISION_CACHE_TTL_MS
    this.nowMs = options?.now ?? (() => Date.now())
  }

  /** One service instance per turn, shared by every chat executor working in it. */
  private static readonly turnInstances = new Map<string, ToolBrokerRolloutService>()

  /**
   * The service for the current turn, or a fresh one outside a canonical agent operation.
   *
   * A chat executor used to build its own instance for every tool call. The decision rows are
   * shared per turn anyway (`turnAppliedDecisions`), so this is not what makes the read disappear;
   * it keeps the store, the TTL and the instance map from being rebuilt for every handler in the
   * same turn. Entries are bounded like the decision rows themselves and never outlive their turn
   * identity, so a later turn composes a new key rather than reusing a stale service.
   */
  static forTurn(db: Kysely<any> = getDatabase() as any): ToolBrokerRolloutService {
    const scope = currentTurnScope()
    if (!scope) return new ToolBrokerRolloutService(db)
    const existing = ToolBrokerRolloutService.turnInstances.get(scope)
    if (existing) return existing
    if (
      ToolBrokerRolloutService.turnInstances.size >= TOOL_BROKER_ROLLOUT_DECISION_CACHE_MAX_ENTRIES
    ) {
      const oldest = ToolBrokerRolloutService.turnInstances.keys().next()
      if (!oldest.done) ToolBrokerRolloutService.turnInstances.delete(oldest.value)
    }
    const created = new ToolBrokerRolloutService(db)
    ToolBrokerRolloutService.turnInstances.set(scope, created)
    return created
  }

  /** Cache key. Version-bearing by construction so a bump cannot hit a previous version's grant. */
  private static appliedDecisionCacheKey(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): string {
    return `${tenantId}\u0000${capabilityId}\u0000${capabilityVersion}`
  }

  /**
   * The map rows are read from and written to: this turn's shared map when a canonical agent
   * operation is running, this instance's own map otherwise (tests, CLI, routes).
   */
  private decisionCache(): {
    entries: Map<string, CachedAppliedDecision>
    prefix: string
  } {
    const scope = currentTurnScope()
    if (scope) return { entries: turnAppliedDecisions, prefix: `${scope}\u0000` }
    return { entries: this.appliedDecisions, prefix: '' }
  }

  private static rememberAppliedDecision(
    entries: Map<string, CachedAppliedDecision>,
    key: string,
    row: ToolBrokerRolloutDecisionRow | null,
    readAtMs: number
  ): void {
    if (!entries.has(key) && entries.size >= TOOL_BROKER_ROLLOUT_DECISION_CACHE_MAX_ENTRIES) {
      // Map preserves insertion order, so the first key is the oldest write.
      const oldest = entries.keys().next()
      if (!oldest.done) entries.delete(oldest.value)
    }
    entries.set(key, { row, readAtMs })
  }

  /**
   * Forget a cached row. Called whenever a decision is requested for that capability, so an
   * operator's change is visible to this process on its very next read rather than after the TTL.
   */
  invalidateAppliedDecision(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): void {
    const key = ToolBrokerRolloutService.appliedDecisionCacheKey(
      tenantId,
      capabilityId,
      capabilityVersion
    )
    this.appliedDecisions.delete(key)
    turnInvalidation++
    // An operator may write outside the turn that is waiting for this exact row.
    const suffix = `\u0000${key}`
    for (const id of turnAppliedDecisions.keys()) {
      if (id.endsWith(suffix)) turnAppliedDecisions.delete(id)
    }
    for (const id of pendingTurnReads.keys()) {
      if (!id.endsWith(suffix)) continue
      pendingTurnReads.delete(id)
      const prefix = id.slice(0, -key.length)
      pendingTurnReads.delete(prefix + tenantId + TURN_DECISIONS_FILLED_KEY)
    }
  }

  /** Drop every cached row. For tests and for a caller that knows the whole table moved. */
  clearAppliedDecisionCache(): void {
    this.appliedDecisions.clear()
    turnInvalidation++
    turnAppliedDecisions.clear()
    pendingTurnReads.clear()
  }

  /**
   * Whether a cached row may still be used.
   *
   * The window is wall-clock and applies to every scope, inside a turn as well: a capability
   * disabled by another process must be refused at most 15 s later, mid-turn, not only with the
   * next turn (project rule 5). What keeps the read cost down inside a turn is the batch marker
   * below, not a longer lifetime: when the rows go stale the turn refreshes all of them with the
   * one registry batch rather than one statement per capability.
   */
  private static cacheEntryIsFresh(
    entry: CachedAppliedDecision | undefined,
    nowMs: number,
    cacheTtlMs: number
  ): entry is CachedAppliedDecision {
    if (!entry) return false
    return nowMs - entry.readAtMs < cacheTtlMs
  }

  private loadTurnRows(
    tenantId: string,
    missing: Map<string, ToolBrokerRolloutCapabilityRef>,
    mode: 'single' | 'batch' | 'registry',
    registryKey?: string
  ): Promise<TurnRows> {
    const readAtMs = this.nowMs()
    const capabilities = [...missing.values()]
    const keys = [...missing.keys()]
    if (registryKey) keys.push(registryKey)

    const read = async () => {
      let rows: ToolBrokerRolloutDecisionRow[]
      try {
        if (mode === 'single') {
          const { capabilityId, capabilityVersion } = capabilities[0]!
          recordStepDatabaseAuditedRead(`rollout.single.${capabilityId}@${capabilityVersion}`)
          const row = await this.store.findLatestApplied(tenantId, capabilityId, capabilityVersion)
          rows = row ? [row] : []
        } else {
          if (capabilities.length) recordStepDatabaseAuditedRead(`rollout.${mode}`)
          rows = await this.store.findLatestAppliedMany(tenantId, capabilities)
        }
      } catch (error) {
        if (!registryKey || !isUndefinedTableError(error)) throw error
        rows = []
      }
      const found = new Map(
        rows.map((row) => [capabilityKey(row.capability_id, row.capability_version), row])
      )
      const published: TurnRows = new Map()
      for (const key of keys) {
        if (pendingTurnReads.get(key) !== pending) continue
        const ref = missing.get(key)
        const row = ref ? found.get(capabilityKey(ref.capabilityId, ref.capabilityVersion)) : null
        ToolBrokerRolloutService.rememberAppliedDecision(
          turnAppliedDecisions,
          key,
          row ?? null,
          readAtMs
        )
        published.set(key, turnAppliedDecisions.get(key)!)
      }
      return published
    }
    const pending: Promise<TurnRows> = Promise.resolve()
      .then(read)
      .finally(() => {
        for (const key of keys) {
          if (pendingTurnReads.get(key) === pending) pendingTurnReads.delete(key)
        }
      })
    for (const key of keys) pendingTurnReads.set(key, pending)
    return pending
  }

  private async findLatestAppliedCached(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerRolloutDecisionRow | null> {
    const { entries, prefix } = this.decisionCache()
    const key =
      prefix +
      ToolBrokerRolloutService.appliedDecisionCacheKey(tenantId, capabilityId, capabilityVersion)
    const registryKey = prefix + tenantId + TURN_DECISIONS_FILLED_KEY
    let snapshot: TurnRows | undefined
    for (;;) {
      const now = this.nowMs()
      const cached = entries.get(key) ?? snapshot?.get(key)
      if (ToolBrokerRolloutService.cacheEntryIsFresh(cached, now, this.cacheTtlMs)) {
        return cached.row
      }
      if (!prefix || this.cacheTtlMs <= 0) {
        const row = await this.store.findLatestApplied(tenantId, capabilityId, capabilityVersion)
        ToolBrokerRolloutService.rememberAppliedDecision(entries, key, row, now)
        return row
      }

      // Recheck the requested row after every wait, including invalidation and expiry
      // during the query. A shared promise never carries a caller's permission verdict.
      const revision = turnInvalidation
      const pending = pendingTurnReads.get(key) ?? pendingTurnReads.get(registryKey)
      const marker = entries.get(registryKey) ?? snapshot?.get(registryKey)
      if (pending) {
        snapshot = await pending
      } else if (!ToolBrokerRolloutService.cacheEntryIsFresh(marker, now, this.cacheTtlMs)) {
        const missing = new Map<string, ToolBrokerRolloutCapabilityRef>()
        for (const ref of registeredRolloutCapabilities()) {
          const id =
            prefix +
            ToolBrokerRolloutService.appliedDecisionCacheKey(
              tenantId,
              ref.capabilityId,
              ref.capabilityVersion
            )
          if (
            !pendingTurnReads.has(id) &&
            !ToolBrokerRolloutService.cacheEntryIsFresh(entries.get(id), now, this.cacheTtlMs)
          ) {
            missing.set(id, ref)
          }
        }
        snapshot = await this.loadTurnRows(tenantId, missing, 'registry', registryKey)
      } else {
        const missing = new Map([[key, { capabilityId, capabilityVersion }]])
        snapshot = await this.loadTurnRows(tenantId, missing, 'single')
      }
      if (turnInvalidation !== revision) snapshot = undefined
    }
  }

  async getEffectiveRollout(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string,
    options?: { executionRole?: ToolBrokerRolloutExecutionRole }
  ): Promise<ToolBrokerEffectiveRollout> {
    const capability = { capabilityId, capabilityVersion }
    const executionRole = options?.executionRole ?? 'user'
    try {
      const row = await this.findLatestAppliedCached(tenantId, capabilityId, capabilityVersion)
      return effectiveFromRow(capability, row, executionRole)
    } catch (error) {
      if (isUndefinedTableError(error)) return effectiveWithoutDecision(capability, executionRole)
      throw error
    }
  }

  async getCurrentAppliedDecision(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerRolloutDecisionRecord | null> {
    const row = await this.store.findLatestApplied(tenantId, capabilityId, capabilityVersion)
    return row ? decisionRecord(row) : null
  }

  /** The current decisions of several capabilities in one fresh read, keyed `id@version`. */
  async getCurrentAppliedDecisions(
    tenantId: string,
    capabilities: ToolBrokerRolloutCapabilityRef[]
  ): Promise<ReadonlyMap<string, ToolBrokerRolloutDecisionRecord>> {
    const rows = await this.store.findLatestAppliedMany(tenantId, capabilities)
    return new Map(rows.map(row => [`${row.capability_id}@${row.capability_version}`, decisionRecord(row)]))
  }

  /** Execution readers share raw rows inside the current turn's existing 15 s window. */
  async getExecutionAppliedDecision(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerRolloutDecisionRecord | null> {
    if (!currentTurnScope()) {
      return this.getCurrentAppliedDecision(tenantId, capabilityId, capabilityVersion)
    }
    const row = await this.findLatestAppliedCached(tenantId, capabilityId, capabilityVersion)
    return row ? decisionRecord(row) : null
  }

  async getEffectiveRollouts(
    tenantId: string,
    capabilities: ToolBrokerRolloutCapabilityRef[]
  ): Promise<ToolBrokerEffectiveRollout[]> {
    if (capabilities.length === 0) return []
    const unique = [
      ...new Map(
        capabilities.map((capability) => [
          capabilityKey(capability.capabilityId, capability.capabilityVersion),
          capability,
        ])
      ).values(),
    ]

    const { entries, prefix } = this.decisionCache()
    if (prefix && this.cacheTtlMs > 0) {
      // Keep this graph's results even when its size exceeds the shared cache.
      const snapshot: TurnRows = new Map()
      for (;;) {
        const now = this.nowMs()
        const missing = new Map<string, ToolBrokerRolloutCapabilityRef>()
        const reads = new Set<Promise<TurnRows>>()
        const effective: ToolBrokerEffectiveRollout[] = []
        for (const ref of unique) {
          const key =
            prefix +
            ToolBrokerRolloutService.appliedDecisionCacheKey(
              tenantId,
              ref.capabilityId,
              ref.capabilityVersion
            )
          const entry = entries.get(key) ?? snapshot.get(key)
          if (ToolBrokerRolloutService.cacheEntryIsFresh(entry, now, this.cacheTtlMs)) {
            effective.push(effectiveFromRow(ref, entry.row, 'user'))
            snapshot.set(key, entry)
          } else {
            const pending = pendingTurnReads.get(key)
            if (pending) reads.add(pending)
            else missing.set(key, ref)
          }
        }
        if (!missing.size && !reads.size) return effective
        const revision = turnInvalidation
        if (missing.size) reads.add(this.loadTurnRows(tenantId, missing, 'batch'))
        try {
          const batches = await Promise.all(reads)
          if (turnInvalidation !== revision) snapshot.clear()
          else {
            for (const batch of batches) {
              for (const [key, entry] of batch) snapshot.set(key, entry)
            }
          }
        } catch (error) {
          if (isUndefinedTableError(error)) {
            return unique.map((ref) => effectiveWithoutDecision(ref, 'user'))
          }
          throw error
        }
      }
    }
    const now = this.nowMs()
    const rowsByCapability = new Map<string, ToolBrokerRolloutDecisionRow | null>()
    const keysByCapability = new Map<string, string>()
    const missing: ToolBrokerRolloutCapabilityRef[] = []
    for (const capability of unique) {
      const identity = capabilityKey(capability.capabilityId, capability.capabilityVersion)
      const key =
        prefix +
        ToolBrokerRolloutService.appliedDecisionCacheKey(
          tenantId,
          capability.capabilityId,
          capability.capabilityVersion
        )
      keysByCapability.set(identity, key)
      const cached = entries.get(key)
      if (ToolBrokerRolloutService.cacheEntryIsFresh(cached, now, this.cacheTtlMs)) {
        rowsByCapability.set(identity, cached.row)
      } else {
        missing.push(capability)
      }
    }

    if (missing.length > 0) {
      let rows: ToolBrokerRolloutDecisionRow[]
      try {
        rows = await this.store.findLatestAppliedMany(tenantId, missing)
      } catch (error) {
        if (isUndefinedTableError(error)) {
          return unique.map((capability) => effectiveWithoutDecision(capability, 'user'))
        }
        throw error
      }
      const found = new Map(
        rows.map((row) => [capabilityKey(row.capability_id, row.capability_version), row])
      )
      for (const capability of missing) {
        const identity = capabilityKey(capability.capabilityId, capability.capabilityVersion)
        const row = found.get(identity) ?? null
        rowsByCapability.set(identity, row)
        // A capability with no applied decision is an answer too. Caching it is what lets the
        // per-capability checks of the same turn stop asking.
        ToolBrokerRolloutService.rememberAppliedDecision(
          entries,
          keysByCapability.get(identity)!,
          row,
          now
        )
      }
    }

    return unique.map((capability) =>
      effectiveFromRow(
        capability,
        rowsByCapability.get(
          capabilityKey(capability.capabilityId, capability.capabilityVersion)
        ) ?? null,
        'user'
      )
    )
  }

  async assertExecutionAllowed(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string,
    options?: { executionRole?: ToolBrokerRolloutExecutionRole }
  ): Promise<ToolBrokerEffectiveRollout> {
    const effective = await this.getEffectiveRollout(
      tenantId,
      capabilityId,
      capabilityVersion,
      options
    )
    if (effective.execution_allowed) return effective

    throw new ToolBrokerError({
      code: 'TOOL_DISABLED',
      message:
        toolBrokerRolloutUnavailableReason(effective) ??
        'The capability is unavailable under the effective rollout policy.',
      retryable: false,
      safe_details: {
        capability_id: effective.capability_id,
        capability_version: effective.capability_version,
        rollout_stage: effective.stage,
        emergency_disabled: effective.emergency_disabled,
        rollout_decision_id: effective.decision_id,
      },
    })
  }

  async requestDecision(
    input: RequestToolBrokerRolloutDecisionInput
  ): Promise<ToolBrokerRolloutDecisionResult> {
    assertInput(input)
    const normalized = {
      ...input,
      tenantId: input.tenantId.trim(),
      capabilityId: input.capabilityId.trim(),
      capabilityVersion: input.capabilityVersion.trim(),
      idempotencyKey: input.idempotencyKey.trim(),
      reason: input.reason.trim(),
      scorecardId: input.scorecardId?.trim() || null,
      decidedBy: input.decidedBy?.trim() || null,
      emergencyDisabled: Boolean(input.emergencyDisabled),
      directCanaryOptIn: Boolean(input.directCanaryOptIn),
      operatorActivationOptIn: Boolean(input.operatorActivationOptIn),
      executionRole: input.executionRole ?? 'user',
      expectedDecisionId: normalizeExpectedDecisionId(input.expectedDecisionId),
    }

    const owner = getToolBrokerCapabilityOwner(
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    if (!owner) {
      throw new ToolBrokerError({
        code: 'TOOL_DISABLED',
        message:
          'The capability is not registered in canonical Tool Broker ownership governance and cannot receive a rollout decision.',
        retryable: false,
        safe_details: {
          capability_id: normalized.capabilityId,
          capability_version: normalized.capabilityVersion,
        },
      })
    }

    const execute = (store: ToolBrokerRolloutStore) =>
      this.requestDecisionLocked(normalized, store, owner)
    try {
      if (this.store.withCapabilityLock) {
        return await this.store.withCapabilityLock(
          normalized.tenantId,
          normalized.capabilityId,
          normalized.capabilityVersion,
          execute
        )
      }
      return await execute(this.store)
    } finally {
      /*
       * Invalidate on the way out, on success and on failure alike.
       *
       * On success the applied row has moved and a cached copy is simply wrong. On failure the
       * cheap and safe assumption is the same: a decision path that threw part-way is not worth
       * reasoning about from a cache, and the cost of being wrong here is one SELECT.
       *
       * This clears THIS process's copy. Another process keeps its own until the TTL expires,
       * which is the bound that TTL exists to provide and the reason it is 15 s rather than 60.
       */
      this.invalidateAppliedDecision(
        normalized.tenantId,
        normalized.capabilityId,
        normalized.capabilityVersion
      )
    }
  }

  private async requestDecisionLocked(
    normalized: RequestToolBrokerRolloutDecisionInput & {
      tenantId: string
      capabilityId: string
      capabilityVersion: string
      idempotencyKey: string
      reason: string
      scorecardId: string | null
      decidedBy: string | null
      emergencyDisabled: boolean
      directCanaryOptIn: boolean
      operatorActivationOptIn: boolean
      executionRole: ToolBrokerRolloutExecutionRole
      expectedDecisionId: string | null | undefined
    },
    store: ToolBrokerRolloutStore,
    owner: NonNullable<ReturnType<typeof getToolBrokerCapabilityOwner>>
  ): Promise<ToolBrokerRolloutDecisionResult> {
    const existing = await store.findDecisionByIdempotencyKey(
      normalized.tenantId,
      normalized.idempotencyKey
    )
    if (existing) {
      if (!sameDecisionRequest(existing, normalized)) {
        throw new ToolBrokerError({
          code: 'INVALID_ARGUMENT',
          message: 'The rollout idempotency key is already bound to a different decision.',
        })
      }
      const currentRow = await store.findLatestApplied(
        normalized.tenantId,
        normalized.capabilityId,
        normalized.capabilityVersion
      )
      return {
        decision: decisionRecord(existing),
        effective: effectiveFromRow(normalized, currentRow, normalized.executionRole),
      }
    }

    const currentRow = await store.findLatestApplied(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    if (
      normalized.expectedDecisionId !== undefined &&
      normalized.expectedDecisionId !== (currentRow?.id ?? null)
    ) {
      throw new ToolBrokerError({
        code: 'ROLLOUT_STATE_CONFLICT',
        message: 'The capability rollout changed after the operator captured its prior state.',
        retryable: true,
        safe_details: {
          capability_id: normalized.capabilityId,
          capability_version: normalized.capabilityVersion,
          expected_decision_id: normalized.expectedDecisionId,
          current_decision_id: currentRow?.id ?? null,
        },
      })
    }
    const current = effectiveFromRow(normalized, currentRow, normalized.executionRole)
    const operatorActivation = owner.operator_activation
    const operatorActivationAllowed = Boolean(
      normalized.operatorActivationOptIn &&
      operatorActivation &&
      operatorActivation.target_stage === normalized.toStage
    )
    const scorecardRequiredForOperatorActivation =
      !operatorActivationAllowed || operatorActivation?.scorecard_required !== false
    const promotionScorecardRequired =
      requiresPassingScorecard(current.stage, normalized.toStage) &&
      scorecardRequiredForOperatorActivation
    const targetScorecardRequired =
      stageRequiresScorecard(normalized.toStage) && scorecardRequiredForOperatorActivation
    const currentBroaderSuiteRequired =
      stageRequiresCurrentBroaderSuite(normalized.toStage) && scorecardRequiredForOperatorActivation
    const emailExtractionCanaryFamily =
      normalized.toStage === 'canary'
        ? emailExtractionCanarySourceFamily(normalized.capabilityId)
        : null
    const emailExtractionCanaryQualificationRequired = Boolean(
      emailExtractionCanaryFamily && targetScorecardRequired
    )
    const resolvedScorecardId =
      normalized.scorecardId ??
      (targetScorecardRequired && !promotionScorecardRequired
        ? (currentRow?.scorecard_id ?? null)
        : null)
    const scorecard = resolvedScorecardId
      ? await store.findScorecard(normalized.tenantId, resolvedScorecardId)
      : null
    const scorecardArtifacts = scorecard
      ? await store.findScorecardArtifacts(normalized.tenantId, scorecard.id)
      : []
    const scorecardArtifactKinds = new Set(
      scorecardArtifacts.map((artifact) => artifact.artifact_kind)
    )
    const genericRepresentativeQualificationPresent =
      scorecardArtifactKinds.has('representative_suite') &&
      scorecardArtifactKinds.has('scorecard_reproduction')
    const parsedGates = scorecardGates(scorecard?.gates_json)
    const gates = parsedGates.gates
    const scorecardExactVersion = Boolean(
      scorecard &&
      scorecard.capability_id === normalized.capabilityId &&
      scorecard.capability_version === normalized.capabilityVersion
    )
    const allGatesPassed = parsedGates.valid && gates.every((gate) => gate.passed)
    const noCriticalRegression = Boolean(
      scorecard &&
      parsedGates.valid &&
      Number(scorecard.critical_regression_count) === 0 &&
      gates.every((gate) => !gate.critical || gate.passed)
    )
    const scorecardPassed = Boolean(
      scorecard &&
      scorecard.status === 'passed' &&
      Number(scorecard.sample_size) > 0 &&
      allGatesPassed
    )
    const broaderSuiteQualification =
      currentBroaderSuiteRequired && scorecard
        ? evaluateCurrentBroaderSuiteQualification({
            capabilityId: normalized.capabilityId,
            capabilityVersion: normalized.capabilityVersion,
            scorecard,
            gates,
            artifacts: scorecardArtifacts,
          })
        : {
            passed: !currentBroaderSuiteRequired,
            blocker: currentBroaderSuiteRequired
              ? 'Preferred/default promotion is blocked: no exact-version scorecard is available for broader-suite/Wave-2 qualification.'
              : null,
            representativeSuiteArtifactHash: null,
            scorecardReproductionArtifactHash: null,
          }
    const emailExtractionCanaryQualification =
      emailExtractionCanaryQualificationRequired && emailExtractionCanaryFamily && scorecard
        ? evaluateEmailExtractionCanaryQualification({
            capabilityId: normalized.capabilityId,
            capabilityVersion: normalized.capabilityVersion,
            sourceFamily: emailExtractionCanaryFamily,
            scorecardId: scorecard.id,
            scorecardHash: scorecard.scorecard_hash,
            artifacts: scorecardArtifacts,
          })
        : {
            passed: !emailExtractionCanaryQualificationRequired,
            blocker: emailExtractionCanaryQualificationRequired
              ? 'Email canary promotion is blocked: no exact-version scorecard is available for Email extraction qualification.'
              : null,
            qualificationArtifactHash: null,
            reproductionArtifactHash: null,
          }
    const representativeQualificationPresent = emailExtractionCanaryQualificationRequired
      ? emailExtractionCanaryQualification.passed
      : genericRepresentativeQualificationPresent

    let rejectionReason: string | null = null
    const legalTransition = isLegalRolloutStageTransition(
      currentRow,
      current.stage,
      normalized.toStage,
      normalized.directCanaryOptIn,
      Boolean(owner.direct_canary_allowed),
      normalized.operatorActivationOptIn,
      operatorActivation?.target_stage ?? null
    )
    if (!legalTransition) {
      rejectionReason =
        normalized.operatorActivationOptIn && !operatorActivationAllowed
          ? 'Operator activation is not allowed for this exact capability version and target stage.'
          : current.stage === null &&
              normalized.toStage === 'canary' &&
              normalized.directCanaryOptIn &&
              !owner.direct_canary_allowed
            ? 'Direct initial-to-canary activation is not allowed by the canonical capability owner.'
            : `Illegal rollout stage transition from ${current.stage ?? 'initial'} to ${normalized.toStage}; forward rollout must advance through shadow, canary, preferred, and default in order.`
    } else if (promotionScorecardRequired && !resolvedScorecardId) {
      rejectionReason = 'Promotion requires an exact-version passing scorecard.'
    } else if (targetScorecardRequired && !resolvedScorecardId) {
      rejectionReason = 'An executable rollout stage requires an exact-version scorecard.'
    } else if (targetScorecardRequired && !scorecard) {
      rejectionReason = 'The requested promotion scorecard does not exist in this tenant.'
    } else if (targetScorecardRequired && !scorecardExactVersion) {
      rejectionReason = 'The requested promotion scorecard does not match the capability version.'
    } else if (targetScorecardRequired && !scorecardPassed) {
      rejectionReason = 'The requested promotion scorecard is not passing.'
    } else if (currentBroaderSuiteRequired && !broaderSuiteQualification.passed) {
      rejectionReason = broaderSuiteQualification.blocker
    } else if (
      emailExtractionCanaryQualificationRequired &&
      !emailExtractionCanaryQualification.passed
    ) {
      rejectionReason = emailExtractionCanaryQualification.blocker
    } else if (targetScorecardRequired && !representativeQualificationPresent) {
      rejectionReason =
        'The requested promotion scorecard lacks representative qualification evidence.'
    } else if (targetScorecardRequired && !noCriticalRegression) {
      rejectionReason = 'The requested promotion scorecard contains a critical regression.'
    }

    const applied = rejectionReason === null
    const evidence: Record<string, unknown> = {
      schema: TOOL_BROKER_ROLLOUT_DECISION_EVIDENCE_SCHEMA,
      requested_reason: normalized.reason,
      transition: {
        from_stage: current.stage,
        to_stage: normalized.toStage,
        expected_decision_id: normalized.expectedDecisionId ?? null,
        current_decision_id: currentRow?.id ?? null,
        direct_canary_opt_in: normalized.directCanaryOptIn,
        direct_canary_allowed: Boolean(owner.direct_canary_allowed),
        operator_activation_opt_in: normalized.operatorActivationOptIn,
        operator_activation_allowed: operatorActivationAllowed,
        operator_activation_target_stage: operatorActivation?.target_stage ?? null,
        operator_activation_scorecard_required: operatorActivation?.scorecard_required ?? true,
        promotion_scorecard_required: promotionScorecardRequired,
        target_scorecard_required: targetScorecardRequired,
        emergency_disabled: normalized.emergencyDisabled,
        legal_transition: legalTransition,
      },
      scorecard: {
        requested_id: normalized.scorecardId,
        resolved_id: scorecard?.id ?? null,
        exact_capability_version: scorecardExactVersion,
        status: scorecard?.status ?? null,
        sample_size: scorecard ? Number(scorecard.sample_size) : null,
        gates_valid: parsedGates.valid,
        all_gates_passed: scorecard ? allGatesPassed : false,
        critical_regression_count: scorecard ? Number(scorecard.critical_regression_count) : null,
        no_critical_regression: noCriticalRegression,
        representative_qualification_present: representativeQualificationPresent,
        current_broader_suite_required: currentBroaderSuiteRequired,
        current_broader_suite_passed: broaderSuiteQualification.passed,
        current_broader_suite_blocker: broaderSuiteQualification.blocker,
        representative_suite_artifact_hash:
          broaderSuiteQualification.representativeSuiteArtifactHash,
        scorecard_reproduction_artifact_hash:
          broaderSuiteQualification.scorecardReproductionArtifactHash,
        ...(emailExtractionCanaryQualificationRequired
          ? {
              email_extraction_canary_qualification_required: true,
              email_extraction_canary_qualification_passed:
                emailExtractionCanaryQualification.passed,
              email_extraction_canary_qualification_blocker:
                emailExtractionCanaryQualification.blocker,
              email_extraction_qualification_artifact_hash:
                emailExtractionCanaryQualification.qualificationArtifactHash,
              email_extraction_qualification_reproduction_artifact_hash:
                emailExtractionCanaryQualification.reproductionArtifactHash,
            }
          : {}),
        artifact_hashes: scorecardArtifacts.map((artifact) => ({
          kind: artifact.artifact_kind,
          hash: artifact.artifact_hash,
        })),
      },
      rejection_reason: rejectionReason,
    }
    const decisionToInsert: Omit<InsertToolBrokerRolloutDecision, 'decisionHash'> = {
      tenantId: normalized.tenantId,
      capabilityId: normalized.capabilityId,
      capabilityVersion: normalized.capabilityVersion,
      idempotencyKey: normalized.idempotencyKey,
      fromStage: current.stage,
      toStage: normalized.toStage,
      decision: applied ? 'applied' : 'rejected',
      emergencyDisabled: applied && normalized.emergencyDisabled,
      scorecardId: scorecard?.id ?? null,
      reason: rejectionReason ?? normalized.reason,
      decidedBy: normalized.decidedBy,
      evidence,
    }
    const decisionHash = hashToolBrokerRolloutDecision(decisionToInsert)
    const row = await store.insertDecision({
      ...decisionToInsert,
      decisionHash,
    })
    if (row.decision_hash !== decisionHash) {
      throw new ToolBrokerError({
        code: 'INVALID_ARGUMENT',
        message: 'The rollout idempotency key is already bound to different decision evidence.',
      })
    }

    const effectiveRow = await store.findLatestApplied(
      normalized.tenantId,
      normalized.capabilityId,
      normalized.capabilityVersion
    )
    return {
      decision: decisionRecord(row),
      effective: effectiveFromRow(normalized, effectiveRow, normalized.executionRole),
    }
  }
}
