import { readKnowledge } from './knowledgeRead'
import { timeLogolytics } from '../../observability/logolytics'
import { sql, type Kysely, type Selectable } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import type { AtomicUnitMemoryPromotionLink, AtomicUnitMemoryPromotionLinkStore } from '../../services/atomic-units/AtomicUnitMemoryPromotionService'
import { requireMaterializationDecision, requireConsumerDecision, requireTenant, requireHash } from '../../services/atomic-units/AtomicUnitMemoryPromotionService'
import type { AtomicUnitEffectiveRollout } from '../../services/atomic-units/AtomicUnitRolloutService'
import { canonicalJson, TENANT_WORKSPACE_KEY, type AtomicUnitCandidateRecord, type AtomicUnitMaterializationResult } from '../../services/atomic-units/AtomicUnitStore'

const PROMOTION_COLUMNS = ["id", "tenant_id", "workspace_key", "prepared_memory_candidate_id", "legacy_knowledge_record_id", "capability_id", "capability_version", "materialization_rollout_decision_id", "materialization_rollout_decision_revision", "materialization_rollout_evidence_hash", "read_rollout_decision_id", "read_rollout_decision_revision", "read_rollout_evidence_hash", "source_hash", "atomic_candidate_id", "atomic_candidate_created_at", "atomic_materialization_operation_id", "atomic_unit_id", "state", "read_primary", "rollback_generation", "rollback_reason", "rolled_back_at", "last_error_code", "created_at", "updated_at"] as const

export class KyselyAtomicUnitMemoryPromotionLinkStore implements AtomicUnitMemoryPromotionLinkStore {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly clock: () => Date = () => new Date()
  ) {}

  private connection(tenantId: string) {
    return this.db.isTransaction ? this.db : resolveTenantConnection(tenantId)
  }

  async createCandidateLink(input: {
    readonly tenantId: string
    readonly preparedMemoryCandidateId: string
    readonly legacyKnowledgeRecordId: string
    readonly sourceHash: string
    readonly candidate: AtomicUnitCandidateRecord
    readonly rollout: AtomicUnitEffectiveRollout
  }): Promise<AtomicUnitMemoryPromotionLink> {
    requireTenant(input.tenantId, input.candidate.tenantId)
    requireMaterializationDecision(input.rollout)
    const values = {
      tenant_id: input.tenantId,
      workspace_key: TENANT_WORKSPACE_KEY,
      prepared_memory_candidate_id: input.preparedMemoryCandidateId,
      legacy_knowledge_record_id: input.legacyKnowledgeRecordId,
      capability_id: input.rollout.capability_id,
      capability_version: input.rollout.capability_version,
      materialization_rollout_decision_id: input.rollout.decision_id!,
      materialization_rollout_decision_revision: input.rollout.decision_revision!,
      materialization_rollout_evidence_hash: input.rollout.scorecard_input_hash!,
      source_hash: requireHash(input.sourceHash),
      atomic_candidate_id: input.candidate.id,
      atomic_candidate_created_at: input.candidate.createdAt,
      state: 'candidate_persisted' as const,
      read_primary: 'legacy' as const,
    }
    await this.connection(input.tenantId)
      .insertInto('atomic_unit_memory_promotion_link')
      .values(values)
      .onConflict((conflict) =>
        conflict.columns(['tenant_id', 'prepared_memory_candidate_id']).doNothing()
      )
      .execute()
    const row = await this.requireLink(input.tenantId, input.preparedMemoryCandidateId)
    const immutable = {
      tenant_id: row.tenant_id,
      workspace_key: row.workspace_key,
      prepared_memory_candidate_id: row.prepared_memory_candidate_id,
      legacy_knowledge_record_id: row.legacy_knowledge_record_id,
      capability_id: row.capability_id,
      capability_version: row.capability_version,
      source_hash: row.source_hash,
      atomic_candidate_id: row.atomic_candidate_id,
      atomic_candidate_created_at: row.atomic_candidate_created_at,
    }
    const expected = {
      tenant_id: values.tenant_id,
      workspace_key: values.workspace_key,
      prepared_memory_candidate_id: values.prepared_memory_candidate_id,
      legacy_knowledge_record_id: values.legacy_knowledge_record_id,
      capability_id: values.capability_id,
      capability_version: values.capability_version,
      source_hash: values.source_hash,
      atomic_candidate_id: values.atomic_candidate_id,
      atomic_candidate_created_at: values.atomic_candidate_created_at,
      state: undefined,
      read_primary: undefined,
    }
    delete (expected as Record<string, unknown>).state
    delete (expected as Record<string, unknown>).read_primary
    if (canonicalJson(immutable) !== canonicalJson(expected)) {
      throw new Error('Atomic Unit memory promotion idempotency conflict.')
    }
    return decodeLink(row)
  }

  async completeMaterialization(input: {
    readonly link: AtomicUnitMemoryPromotionLink
    readonly materialization: AtomicUnitMaterializationResult
    readonly readRollout: AtomicUnitEffectiveRollout | null
  }): Promise<AtomicUnitMemoryPromotionLink> {
    requireTenant(input.link.tenantId, input.materialization.tenantId)
    if (
      input.materialization.candidateId !== input.link.atomicCandidateId ||
      input.materialization.candidateCreatedAt.getTime() !==
        input.link.atomicCandidateCreatedAt.getTime() ||
      !input.materialization.unitId
    ) {
      throw new Error('Atomic Unit materialization does not match the promotion lineage.')
    }
    if (input.readRollout) requireConsumerDecision(input.readRollout)

    const nextState = input.readRollout ? 'atomic_primary' : 'atomic_shadow'
    const updated = await this.connection(input.link.tenantId)
      .updateTable('atomic_unit_memory_promotion_link')
      .set({
        atomic_materialization_operation_id: input.materialization.operationId,
        atomic_unit_id: input.materialization.unitId,
        state: nextState,
        read_primary: input.readRollout ? 'atomic' : 'legacy',
        read_rollout_decision_id: input.readRollout?.decision_id ?? null,
        read_rollout_decision_revision: input.readRollout?.decision_revision ?? null,
        read_rollout_evidence_hash: input.readRollout?.scorecard_input_hash ?? null,
        last_error_code: null,
        updated_at: this.clock(),
      })
      .where('tenant_id', '=', input.link.tenantId)
      .where('prepared_memory_candidate_id', '=', input.link.preparedMemoryCandidateId)
      .where('state', '=', 'candidate_persisted')
      .returning(PROMOTION_COLUMNS)
      .executeTakeFirst()
    if (updated) return decodeLink(updated)

    const existing = await this.requireLink(
      input.link.tenantId,
      input.link.preparedMemoryCandidateId
    )
    if (
      existing.atomic_materialization_operation_id !== input.materialization.operationId ||
      existing.atomic_unit_id !== input.materialization.unitId
    ) {
      throw new Error('Atomic Unit memory materialization idempotency conflict.')
    }
    const decoded = decodeLink(existing)
    if (existing.state === 'rolled_back') return decoded
    if (input.readRollout && ['atomic_shadow', 'atomic_primary'].includes(existing.state)) {
      return this.activateAtomicPrimary(decoded, input.readRollout)
    }
    if (!input.readRollout && existing.state === 'atomic_primary') {
      return this.rollbackToLegacy({
        link: decoded,
        reason: 'governed_rollout:no_longer_consumer',
      })
    }
    if (!input.readRollout && existing.state === 'atomic_shadow') return decoded
    throw new Error('Atomic Unit memory materialization idempotency conflict.')
  }

  async markTerminal(input: {
    readonly link: AtomicUnitMemoryPromotionLink
    readonly state: 'source_invalidated' | 'cancelled' | 'failed'
    readonly errorCode: string
    readonly materializationOperationId?: string
  }): Promise<AtomicUnitMemoryPromotionLink> {
    const updated = await this.connection(input.link.tenantId)
      .updateTable('atomic_unit_memory_promotion_link')
      .set({
        atomic_materialization_operation_id:
          input.materializationOperationId ?? input.link.atomicMaterializationOperationId,
        state: input.state,
        read_primary: 'legacy',
        last_error_code: input.errorCode,
        updated_at: this.clock(),
      })
      .where('tenant_id', '=', input.link.tenantId)
      .where('prepared_memory_candidate_id', '=', input.link.preparedMemoryCandidateId)
      .where('state', 'not in', ['rolled_back', 'source_invalidated', 'cancelled'])
      .returning(PROMOTION_COLUMNS)
      .executeTakeFirst()
    return decodeLink(
      updated ?? (await this.requireLink(input.link.tenantId, input.link.preparedMemoryCandidateId))
    )
  }

  async findByMemoryCandidate(tenantId: string, preparedMemoryCandidateId: string) {
    const row = await readKnowledge('promotion').select(this.connection(tenantId))
      .select(PROMOTION_COLUMNS)
      .where('tenant_id', '=', tenantId)
      .where('prepared_memory_candidate_id', '=', preparedMemoryCandidateId)
      .executeTakeFirst()
    return row ? decodeLink(row) : null
  }

  async findByLegacyKnowledgeRecord(tenantId: string, legacyKnowledgeRecordId: string) {
    const row = await timeLogolytics('sara.knowledge.link', () => readKnowledge('promotion').select(this.connection(tenantId))
      .select(PROMOTION_COLUMNS)
      .where('tenant_id', '=', tenantId)
      .where('legacy_knowledge_record_id', '=', legacyKnowledgeRecordId)
      .executeTakeFirst())
    return row ? decodeLink(row) : null
  }

  async findByLegacyKnowledgeRecords(tenantId: string, legacyKnowledgeRecordIds: readonly string[]) {
    const rows = await timeLogolytics('sara.knowledge.link', () => readKnowledge('promotion').select(this.connection(tenantId))
      .select(PROMOTION_COLUMNS)
      .where('tenant_id', '=', tenantId)
      .where(
        'legacy_knowledge_record_id',
        'in',
        sql<string>`(select unnest(${legacyKnowledgeRecordIds}::uuid[]))`
      )
      .execute())
    const linksByRecordId = new Map<string, AtomicUnitMemoryPromotionLink>()
    const ambiguousRecordIds = new Set<string>()
    for (const row of rows) {
      const id = row.legacy_knowledge_record_id
      if (ambiguousRecordIds.has(id)) continue
      if (linksByRecordId.delete(id)) {
        ambiguousRecordIds.add(id)
      } else {
        linksByRecordId.set(id, decodeLink(row))
      }
    }
    return { linksByRecordId, ambiguousRecordIds }
  }

  async validateAtomicLineage(link: AtomicUnitMemoryPromotionLink): Promise<boolean> {
    if (!link.atomicMaterializationOperationId || !link.atomicUnitId) return false
    const now = this.clock()
    const [prepared, legacy, candidate, operation, unit, sources, evidence] = await timeLogolytics('sara.knowledge.lineage', () => Promise.all([
      this.connection(link.tenantId)
        .selectFrom('prepared_memory_candidate')
        .select([
          'policy_state',
          'candidate_status',
          'invalidated_at',
          'valid_until',
          'decay_after',
          'source_hash',
          'ai_knowledge_record_id',
          'object_ref_id',
        ])
        .where('tenant_id', '=', link.tenantId)
        .where('id', '=', link.preparedMemoryCandidateId)
        .executeTakeFirst(),
      this.connection(link.tenantId)
        .selectFrom('ai_knowledge_record')
        .select(['source_hash', 'is_current', 'invalidated_at'])
        .where('tenant_id', '=', link.tenantId)
        .where('id', '=', link.legacyKnowledgeRecordId)
        .executeTakeFirst(),
      this.connection(link.tenantId)
        .selectFrom('atomic_unit_candidate')
        .select(['status', 'created_at'])
        .where('tenant_id', '=', link.tenantId)
        .where('workspace_key', '=', link.workspaceKey)
        .where('id', '=', link.atomicCandidateId)
        .where('created_at', '=', link.atomicCandidateCreatedAt)
        .executeTakeFirst(),
      readKnowledge('operation').select(this.connection(link.tenantId))
        .select(['candidate_id', 'candidate_created_at', 'unit_id', 'outcome'])
        .where('tenant_id', '=', link.tenantId)
        .where('workspace_key', '=', link.workspaceKey)
        .where('operation_id', '=', link.atomicMaterializationOperationId)
        .executeTakeFirst(),
      readKnowledge('unit').select(this.connection(link.tenantId))
        .select('id')
        .where('tenant_id', '=', link.tenantId)
        .where('workspace_key', '=', link.workspaceKey)
        .where('id', '=', link.atomicUnitId)
        .executeTakeFirst(),
      this.readSourceFences(link),
      this.readEvidenceFences(link),
    ]))

    if (
      !prepared ||
      prepared.policy_state !== 'promoted' ||
      prepared.candidate_status !== 'promoted' ||
      prepared.invalidated_at ||
      prepared.source_hash !== link.sourceHash ||
      prepared.ai_knowledge_record_id !== link.legacyKnowledgeRecordId ||
      (prepared.valid_until && prepared.valid_until <= now) ||
      (prepared.decay_after && prepared.decay_after <= now) ||
      !legacy ||
      !legacy.is_current ||
      legacy.invalidated_at ||
      legacy.source_hash !== link.sourceHash ||
      candidate?.status !== 'accepted' ||
      !operation ||
      operation.candidate_id !== link.atomicCandidateId ||
      operation.candidate_created_at.getTime() !== link.atomicCandidateCreatedAt.getTime() ||
      operation.unit_id !== link.atomicUnitId ||
      !['activated', 'duplicate_merged', 'historical_only', 'no_head'].includes(
        operation.outcome
      ) ||
      !unit ||
      sources.length === 0
    ) {
      return false
    }

    const preparedObject = await this.currentObjectRef(link.tenantId, prepared.object_ref_id)
    if (!preparedObject) return false
    for (const source of [...sources, ...evidence]) {
      const current = await this.currentObjectRef(link.tenantId, source.source_object_ref_id)
      if (
        !current ||
        String(current.source_version) !== source.source_version ||
        current.source_hash.toLowerCase() !== bufferHash(source.source_hash)
      ) {
        return false
      }
    }
    return true
  }

  async activateAtomicPrimary(
    link: AtomicUnitMemoryPromotionLink,
    rollout: AtomicUnitEffectiveRollout
  ): Promise<AtomicUnitMemoryPromotionLink> {
    requireConsumerDecision(rollout)
    const updated = await this.connection(link.tenantId)
      .updateTable('atomic_unit_memory_promotion_link')
      .set({
        state: 'atomic_primary',
        read_primary: 'atomic',
        read_rollout_decision_id: rollout.decision_id,
        read_rollout_decision_revision: rollout.decision_revision,
        read_rollout_evidence_hash: rollout.scorecard_input_hash,
        updated_at: this.clock(),
      })
      .where('tenant_id', '=', link.tenantId)
      .where('prepared_memory_candidate_id', '=', link.preparedMemoryCandidateId)
      .where('state', 'in', ['atomic_shadow', 'atomic_primary'])
      .returning(PROMOTION_COLUMNS)
      .executeTakeFirst()
    if (updated) return decodeLink(updated)
    const existing = await this.requireLink(link.tenantId, link.preparedMemoryCandidateId)
    if (
      existing.state !== 'atomic_primary' ||
      existing.read_rollout_decision_id !== rollout.decision_id ||
      existing.read_rollout_decision_revision !== rollout.decision_revision ||
      existing.read_rollout_evidence_hash !== rollout.scorecard_input_hash
    ) {
      throw new Error('Atomic Unit read-primary activation lost its state fence.')
    }
    return decodeLink(existing)
  }

  async rollbackToLegacy(input: {
    readonly link: AtomicUnitMemoryPromotionLink
    readonly reason: string
  }): Promise<AtomicUnitMemoryPromotionLink> {
    const reason = input.reason.trim()
    if (!reason) throw new Error('A rollback reason is required.')
    if (input.link.state === 'rolled_back') return input.link
    const now = this.clock()
    const updated = await this.connection(input.link.tenantId)
      .updateTable('atomic_unit_memory_promotion_link')
      .set({
        state: 'rolled_back',
        read_primary: 'legacy',
        rollback_generation: sql`rollback_generation + 1`,
        rollback_reason: reason,
        rolled_back_at: now,
        updated_at: now,
      })
      .where('tenant_id', '=', input.link.tenantId)
      .where('prepared_memory_candidate_id', '=', input.link.preparedMemoryCandidateId)
      .where('state', 'in', ['atomic_shadow', 'atomic_primary'])
      .returning(PROMOTION_COLUMNS)
      .executeTakeFirst()
    if (!updated) {
      throw new Error('Atomic Unit rollback lost its state fence.')
    }
    return decodeLink(updated)
  }

  private async readSourceFences(link: AtomicUnitMemoryPromotionLink) {
    const query = this.connection(link.tenantId).selectFrom('atomic_unit_candidate_source')
      .where('tenant_id', '=', link.tenantId)
      .select(['id', 'source_object_ref_id', 'source_version', 'source_hash'])
      .where('workspace_key', '=', link.workspaceKey)
      .where('candidate_id', '=', link.atomicCandidateId)
      .where('candidate_created_at', '=', link.atomicCandidateCreatedAt)
    type Row = Awaited<ReturnType<typeof query.execute>>[number]
    const rows: Row[] = []
    let after: string | null = null
    do {
      const page = await keysetPage({ query, key: 'id', after })
      rows.push(...page.rows); after = page.next
    } while (after)
    return rows
  }

  private async readEvidenceFences(link: AtomicUnitMemoryPromotionLink) {
    const query = this.connection(link.tenantId).selectFrom('atomic_unit_candidate_evidence')
      .where('tenant_id', '=', link.tenantId)
      .select(['id', 'evidence_object_ref_id as source_object_ref_id', 'source_version', 'source_hash'])
      .where('workspace_key', '=', link.workspaceKey)
      .where('candidate_id', '=', link.atomicCandidateId)
      .where('candidate_created_at', '=', link.atomicCandidateCreatedAt)
    type Row = Awaited<ReturnType<typeof query.execute>>[number]
    const rows: Row[] = []
    let after: string | null = null
    do {
      const page = await keysetPage({ query, key: 'id', after })
      rows.push(...page.rows); after = page.next
    } while (after)
    return rows
  }

  private async requireLink(tenantId: string, preparedMemoryCandidateId: string) {
    const row = await readKnowledge('promotion').select(this.connection(tenantId))
      .select(PROMOTION_COLUMNS)
      .where('tenant_id', '=', tenantId)
      .where('prepared_memory_candidate_id', '=', preparedMemoryCandidateId)
      .executeTakeFirst()
    if (!row) throw new Error('Atomic Unit memory promotion link was not found.')
    return row
  }

  private currentObjectRef(tenantId: string, objectRefId: string) {
    return this.connection(tenantId)
      .selectFrom('object_ref')
      .select(['source_version', 'source_hash'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', objectRefId)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .executeTakeFirst()
  }
}

function decodeLink(
  row: Selectable<Database['atomic_unit_memory_promotion_link']>
): AtomicUnitMemoryPromotionLink {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    workspaceKey: row.workspace_key,
    preparedMemoryCandidateId: row.prepared_memory_candidate_id,
    legacyKnowledgeRecordId: row.legacy_knowledge_record_id,
    capabilityId: row.capability_id,
    capabilityVersion: row.capability_version,
    materializationRolloutDecisionId: row.materialization_rollout_decision_id,
    materializationRolloutDecisionRevision: row.materialization_rollout_decision_revision,
    materializationRolloutEvidenceHash: row.materialization_rollout_evidence_hash,
    readRolloutDecisionId: row.read_rollout_decision_id,
    readRolloutDecisionRevision: row.read_rollout_decision_revision,
    readRolloutEvidenceHash: row.read_rollout_evidence_hash,
    sourceHash: row.source_hash,
    atomicCandidateId: row.atomic_candidate_id,
    atomicCandidateCreatedAt: row.atomic_candidate_created_at,
    atomicMaterializationOperationId: row.atomic_materialization_operation_id,
    atomicUnitId: row.atomic_unit_id,
    state: row.state,
    readPrimary: row.read_primary,
    rollbackGeneration: String(row.rollback_generation),
    rollbackReason: row.rollback_reason,
    rolledBackAt: row.rolled_back_at,
    lastErrorCode: row.last_error_code,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function bufferHash(value: Buffer): string {
  return Buffer.isBuffer(value) ? value.toString('hex') : String(value).toLowerCase()
}
