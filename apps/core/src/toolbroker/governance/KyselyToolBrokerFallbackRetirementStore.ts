import { sql, type Kysely, type Transaction } from 'kysely'

import type { Database } from '../../config/database'
import type {
  InsertFallbackRetirementDecision,
  ToolBrokerFallbackArtifactRow,
  ToolBrokerFallbackRetirementDecisionRow,
  ToolBrokerFallbackRetirementStore,
  ToolBrokerFallbackRolloutRow,
  ToolBrokerFallbackScorecardRow,
} from './ToolBrokerFallbackRetirementStore'

type QueryDatabase = Kysely<Database> | Transaction<Database>

function lockKey(tenantId: string, capabilityId: string, capabilityVersion: string): string {
  return [tenantId, capabilityId, capabilityVersion].join('\u001f')
}

class TransactionFallbackRetirementStore implements ToolBrokerFallbackRetirementStore {
  constructor(protected readonly db: QueryDatabase) {}

  async withCapabilityLock<T>(
    _tenantId: string,
    _capabilityId: string,
    _capabilityVersion: string,
    operation: (store: ToolBrokerFallbackRetirementStore) => Promise<T>
  ): Promise<T> {
    return operation(this)
  }

  async findDecisionByIdempotencyKey(
    tenantId: string,
    idempotencyKey: string
  ): Promise<ToolBrokerFallbackRetirementDecisionRow | null> {
    const result = await sql<ToolBrokerFallbackRetirementDecisionRow>`
      SELECT *
      FROM public.tool_broker_fallback_retirement_decision
      WHERE tenant_id = ${tenantId}::uuid
        AND idempotency_key = ${idempotencyKey}
      LIMIT 1
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  async findLatestDecision(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerFallbackRetirementDecisionRow | null> {
    const result = await sql<ToolBrokerFallbackRetirementDecisionRow>`
      SELECT *
      FROM public.tool_broker_fallback_retirement_decision
      WHERE tenant_id = ${tenantId}::uuid
        AND capability_id = ${capabilityId}
        AND capability_version = ${capabilityVersion}
      ORDER BY decision_sequence DESC
      LIMIT 1
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  async findLatestAppliedRollout(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string
  ): Promise<ToolBrokerFallbackRolloutRow | null> {
    const result = await sql<ToolBrokerFallbackRolloutRow>`
      SELECT id, capability_id, capability_version, to_stage, decision,
             emergency_disabled, scorecard_id, created_at
      FROM public.tool_broker_capability_rollout_decision
      WHERE tenant_id = ${tenantId}::uuid
        AND capability_id = ${capabilityId}
        AND capability_version = ${capabilityVersion}
        AND decision = 'applied'
      ORDER BY decision_sequence DESC
      LIMIT 1
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  async findScorecard(
    tenantId: string,
    scorecardId: string
  ): Promise<ToolBrokerFallbackScorecardRow | null> {
    const result = await sql<ToolBrokerFallbackScorecardRow>`
      SELECT id, capability_id, capability_version, status, sample_size,
             critical_regression_count, gates_json
      FROM public.tool_broker_capability_scorecard
      WHERE tenant_id = ${tenantId}::uuid AND id = ${scorecardId}::uuid
      LIMIT 1
    `.execute(this.db)
    return result.rows[0] ?? null
  }

  async findArtifactsByIds(
    tenantId: string,
    artifactIds: readonly string[]
  ): Promise<ToolBrokerFallbackArtifactRow[]> {
    if (artifactIds.length === 0) return []
    const result = await sql<ToolBrokerFallbackArtifactRow>`
      SELECT id, capability_id, capability_version, scorecard_id,
             artifact_kind, artifact_hash, artifact_json
      FROM public.tool_broker_evaluation_artifact
      WHERE tenant_id = ${tenantId}::uuid
        AND id IN (${sql.join(artifactIds.map((id) => sql`${id}::uuid`))})
    `.execute(this.db)
    return [...result.rows]
  }

  async insertDecision(
    input: InsertFallbackRetirementDecision
  ): Promise<ToolBrokerFallbackRetirementDecisionRow> {
    const result = await sql<ToolBrokerFallbackRetirementDecisionRow>`
      INSERT INTO public.tool_broker_fallback_retirement_decision (
        tenant_id, capability_id, capability_version,
        fallback_capability_id, fallback_capability_version,
        idempotency_key, action, prior_decision_id, rollout_decision_id,
        scorecard_id, representative_suite_artifact_id,
        scorecard_reproduction_artifact_id, zero_reader_artifact_id,
        restore_rehearsal_artifact_id, evidence_json, reason, decided_by, decision_hash
      ) VALUES (
        ${input.tenantId}::uuid, ${input.capabilityId}, ${input.capabilityVersion},
        ${input.fallbackCapabilityId}, ${input.fallbackCapabilityVersion},
        ${input.idempotencyKey}, ${input.action}, ${input.priorDecisionId}::uuid,
        ${input.rolloutDecisionId}::uuid, ${input.scorecardId}::uuid,
        ${input.evidenceArtifactIds?.representativeSuite ?? null}::uuid,
        ${input.evidenceArtifactIds?.scorecardReproduction ?? null}::uuid,
        ${input.evidenceArtifactIds?.zeroReader ?? null}::uuid,
        ${input.evidenceArtifactIds?.restoreRehearsal ?? null}::uuid,
        ${JSON.stringify(input.evidence)}::jsonb, ${input.reason},
        ${input.decidedBy}::uuid, ${input.decisionHash}
      )
      RETURNING *
    `.execute(this.db)
    const row = result.rows[0]
    if (!row) throw new Error('Fallback retirement decision insert returned no row.')
    return row
  }
}

export class KyselyToolBrokerFallbackRetirementStore extends TransactionFallbackRetirementStore {
  constructor(private readonly rootDb: Kysely<Database>) {
    super(rootDb)
  }

  override async withCapabilityLock<T>(
    tenantId: string,
    capabilityId: string,
    capabilityVersion: string,
    operation: (store: ToolBrokerFallbackRetirementStore) => Promise<T>
  ): Promise<T> {
    return this.rootDb.transaction().execute(async (transaction) => {
      await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey(
        tenantId,
        capabilityId,
        capabilityVersion
      )}, 0))`.execute(transaction)
      return operation(new TransactionFallbackRetirementStore(transaction))
    })
  }
}
