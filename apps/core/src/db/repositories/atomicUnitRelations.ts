import { readKnowledge } from './knowledgeRead'
import { ATOMIC_UNIT_COLUMNS } from './atomicUnitPersistence'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'
import { createSemanticSourceAdmissionService } from '../../services/semantic-memory/admission/SemanticSourceAdmissionService'
import { canonicalJson, stableHash } from '../../services/atomic-units/AtomicUnitStore'
import type { AtomicUnitAu7Scope } from '../../services/atomic-units/AtomicUnitAu7Governance'
import type { AtomicUnitRelationCandidatePort, AtomicUnitRelationCandidateAuditPort, AtomicUnitRelationshipUnitPort, AtomicUnitRelationshipRow } from '../../services/atomic-units/AtomicUnitRelationCandidateService'

type PersistedCandidateInput = Parameters<AtomicUnitRelationCandidatePort['proposeIdentityCandidate']>[0]

const UNIT_COLUMNS = ATOMIC_UNIT_COLUMNS.atomic_unit.detail

export class KyselyAtomicUnitRelationCandidateStore implements AtomicUnitRelationCandidateAuditPort {
  constructor(private readonly db: Kysely<Database>) {}

  private connection(tenantId: string) {
    return this.db.isTransaction ? this.db : resolveTenantConnection(tenantId)
  }

  recordIdentityCandidate(
    input: PersistedCandidateInput & { readonly canonicalCandidateId: string }
  ) {
    return this.persist(input)
  }

  private async persist(
    input: PersistedCandidateInput & { readonly canonicalCandidateId: string }
  ) {
    const payloadHash = stableHash('atomic-unit-relation-candidate-payload-v1', input)
    const result = await sql<{ readonly id: string; readonly tenant_id: string }>`
      INSERT INTO public.atomic_unit_relation_candidate (
        id, tenant_id, operation_id, source_object_ref_id, target_object_ref_id,
        target_object_type, relation_type, relation_label, producer, status,
        disposition, reason_code, evidence_refs, evidence_fences,
        candidate_json, payload_hash, canonical_relationship_created
      )
      SELECT
        ${randomUUID()}::uuid, ${input.tenantId}::uuid, ${input.operationId}::uuid,
        ${input.sourceObjectRefId}::uuid, ${input.targetObjectRefId}::uuid,
        ${input.targetObjectType},
        ${input.relationType}, ${input.relationLabel}, ${input.producer}, 'candidate_only',
        'review', 'policy_review',
        ${JSON.stringify(input.evidenceRefs)}::jsonb,
        ${JSON.stringify(input.evidenceFences)}::jsonb,
        ${canonicalJson(input)}::jsonb, ${payloadHash}, FALSE
      FROM public.atomic_unit_au7_governance_decision AS decision
      WHERE decision.tenant_id = ${input.tenantId}::uuid
        AND decision.id = ${input.governanceDecision.decisionId}::uuid
        AND decision.decision_revision = ${input.governanceDecision.decisionRevision}
        AND decision.evidence_hash = ${input.governanceDecision.evidenceHash}
        AND decision.consumer_id = ${input.rolloutScope.consumerId}
        AND decision.object_family = ${input.rolloutScope.objectFamily}
        AND decision.profile_id = ${input.rolloutScope.profileId}
        AND decision.label_key = ${input.rolloutScope.labelKey}
        AND decision.source_class = ${input.rolloutScope.sourceClass}
        AND decision.capability_id = ${input.rolloutScope.capabilityId}
        AND decision.capability_version = ${input.rolloutScope.capabilityVersion}
        AND decision.enabled = TRUE
        AND decision.stage IN ('shadow', 'canary', 'default')
        AND 'relation_candidate' = ANY(decision.allowed_operations)
        AND (
          ${input.unitProvenance?.unitId ?? null}::uuid IS NULL
          OR decision.decided_by = 'operator'
        )
        AND (
          ${input.unitProvenance?.unitId ?? null}::uuid IS NULL
          OR EXISTS (
            SELECT 1 ${readKnowledge('unit').from} AS unit
            ${readKnowledge('head').join} AS head
              ON head.tenant_id = unit.tenant_id AND head.current_unit_id = unit.id
            WHERE unit.tenant_id = ${input.tenantId}::uuid
              AND unit.id = ${input.unitProvenance?.unitId ?? null}::uuid
              AND unit.unit_type = 'relationship'
              AND unit.canonical_meaning_hash = decode(${input.unitProvenance?.meaningHash ?? ''}, 'hex')
              AND head.exposure_state = 'active'
              AND head.head_version = ${input.unitProvenance?.headVersion ?? '0'}::bigint
          )
        )
        AND NOT EXISTS (
          SELECT 1
          FROM public.atomic_unit_au7_governance_decision AS newer
          WHERE newer.tenant_id = decision.tenant_id
            AND newer.consumer_id = decision.consumer_id
            AND newer.object_family = decision.object_family
            AND newer.profile_id = decision.profile_id
            AND newer.label_key = decision.label_key
            AND newer.source_class = decision.source_class
            AND newer.capability_id = decision.capability_id
            AND newer.capability_version = decision.capability_version
            AND newer.decision_sequence > decision.decision_sequence
        )
      ON CONFLICT (tenant_id, operation_id) DO NOTHING
      RETURNING id, tenant_id
    `.execute(this.connection(input.tenantId))
    const inserted = result.rows[0]
    if (inserted) {
      return { auditId: inserted.id }
    }
    const existing = await sql<{
      readonly id: string
      readonly tenant_id: string
      readonly payload_hash: string
      readonly disposition: string
      readonly reason_code: string
    }>`
      SELECT id, tenant_id, payload_hash, disposition, reason_code
      FROM public.atomic_unit_relation_candidate
      WHERE tenant_id = ${input.tenantId}::uuid AND operation_id = ${input.operationId}::uuid
      LIMIT 1
    `.execute(this.connection(input.tenantId))
    const row = existing.rows[0]
    if (!row) {
      throw new Error('Relation candidate governance decision changed before persistence.')
    }
    if (row.payload_hash !== payloadHash) {
      throw new Error('Relation candidate idempotency conflict.')
    }
    return { auditId: row.id }
  }
}


export class KyselyAtomicUnitRelationshipUnitStore implements AtomicUnitRelationshipUnitPort {
  constructor(private readonly db: Kysely<Database>) {}

  private connection(tenantId: string) {
    return this.db.isTransaction ? this.db : resolveTenantConnection(tenantId)
  }

  async findExactRefId(input: { tenantId: string; objectType: string; objectId: string }) {
    const rows = await this.connection(input.tenantId)
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('object_id', '=', input.objectId)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .limit(2)
      .execute()
    return rows.length === 1 ? rows[0]!.id : null
  }

  async isCurrent(input: { tenantId: string; unitId: string; headVersion: string }) {
    const row = await readKnowledge('head').select(this.connection(input.tenantId))
      .select('id')
      .where('tenant_id', '=', input.tenantId)
      .where('current_unit_id', '=', input.unitId)
      .where('exposure_state', '=', 'active')
      .where('head_version', '=', input.headVersion)
      .executeTakeFirst()
    return Boolean(row)
  }

  async isSourceAdmitted(input: {
    tenantId: string
    objectRefId: string
    sourceVersion: string
    sourceHash: string
  }) {
    const admission = await createSemanticSourceAdmissionService(this.connection(input.tenantId)).read({
      tenantId: input.tenantId,
      objectRefId: input.objectRefId,
    })
    return Boolean(
      admission?.admitted &&
      !admission.object.deleted &&
      !admission.object.noAiUsage &&
      admission.object.sourceVersion === input.sourceVersion &&
      admission.object.sourceHash === input.sourceHash
    )
  }

  private async readEvidence(tenantId: string, unitId: string) {
    const query = readKnowledge('evidence').select(this.connection(tenantId))
            .select([
              'id',
              'evidence_object_ref_id',
              'source_version',
              'source_hash',
              sql<unknown>`policy_snapshot_json -> 'policy_version'`.as('policy_version'),
              sql<unknown>`policy_snapshot_json -> 'no_ai_usage'`.as('no_ai_usage'),
            ])
            .where('tenant_id', '=', tenantId)
            .where('unit_id', '=', unitId)
            .orderBy('id', 'asc')
    type Row = Awaited<ReturnType<typeof query.execute>>[number]
    const rows: Row[] = []
    let after: string | null = null
    do {
      const page = await keysetPage({ query, key: 'id', after })
      rows.push(...page.rows); after = page.next
    } while (after)
    return rows
  }

  private async readDerivations(tenantId: string, unitId: string) {
    const query = readKnowledge('source').select(this.connection(tenantId))
            .select([
              'id',
              'source_object_ref_id',
              'source_version',
              'source_hash',
              sql<unknown>`policy_snapshot_json -> 'policy_version'`.as('policy_version'),
              sql<unknown>`policy_snapshot_json -> 'no_ai_usage'`.as('no_ai_usage'),
            ])
            .where('tenant_id', '=', tenantId)
            .where('unit_id', '=', unitId)
            .orderBy('id', 'asc')
    type Row = Awaited<ReturnType<typeof query.execute>>[number]
    const rows: Row[] = []
    let after: string | null = null
    do {
      const page = await keysetPage({ query, key: 'id', after })
      rows.push(...page.rows); after = page.next
    } while (after)
    return rows
  }

  async listPage(input: {
    tenantId: string
    scope: AtomicUnitAu7Scope
    afterUnitId?: string
    pageSize: number
  }) {
    let query = readKnowledge('unit').selectAs(this.connection(input.tenantId), 'unit')
      .innerJoin('object_ref as subject', (join) =>
        join
          .onRef('subject.id', '=', 'unit.subject_object_ref_id')
          .onRef('subject.tenant_id', '=', 'unit.tenant_id')
      )
      .select(UNIT_COLUMNS.map(column => `unit.${column}` as const))
      .where('unit.tenant_id', '=', input.tenantId)
      .where('unit.unit_type', '=', 'relationship')
      .where(sql<boolean>`lower(subject.source_kind) = ${input.scope.sourceClass}`)
      .where(
        sql<boolean>`lower(subject.object_type || '-to-' || ${input.scope.objectFamily} || '-relation-v1') = ${input.scope.profileId}`
      )
      .orderBy('unit.id', 'asc')

    if (input.afterUnitId) query = query.where('unit.id', '>', input.afterUnitId)
    const pagedQuery = this.connection(input.tenantId).selectFrom(query.as('relationship_unit')).select(UNIT_COLUMNS)
    const found = await keysetPage({ query: pagedQuery, key: 'id', size: input.pageSize })
    const page = found.rows
    const rows = await Promise.all(
      page.map(async (unit): Promise<AtomicUnitRelationshipRow> => {
        const [heads, evidence, derivations] = await Promise.all([
          readKnowledge('head').select(this.connection(input.tenantId))
            .select('head_version')
            .where('tenant_id', '=', input.tenantId)
            .where('current_unit_id', '=', unit.id)
            .where('exposure_state', '=', 'active')
            .orderBy('head_version', 'desc')
            .executeTakeFirst(),
          this.readEvidence(input.tenantId, unit.id),
          this.readDerivations(input.tenantId, unit.id),
        ])
        return {
          id: unit.id,
          tenantId: unit.tenant_id,
          subjectObjectRefId: unit.subject_object_ref_id,
          labelKey: unit.label_key,
          labelSchemaVersion: unit.label_schema_version,
          valueType: unit.value_type,
          valueObjectRefId: unit.value_object_ref_id,
          valueJson: unit.value_json,
          payloadRow: unit as unknown as Readonly<Record<string, unknown>>,
          workspaceKey: unit.workspace_key,
          schemaVersion: unit.schema_version,
          qualifierSchemaVersion: unit.qualifier_schema_version,
          sensitivity: unit.sensitivity,
          meaningHash: Buffer.from(unit.canonical_meaning_hash).toString('hex'),
          headVersion: heads ? String(heads.head_version) : null,
          evidence: [
            ...derivations.map((row) => ({
              kind: 'derivation' as const,
              id: row.id,
              objectRefId: row.source_object_ref_id,
              sourceVersion: row.source_version,
              sourceHash: Buffer.from(row.source_hash).toString('hex'),
              policyVersion: row.policy_version,
              noAiUsage: row.no_ai_usage,
            })),
            ...evidence.map((row) => ({
              kind: 'evidence' as const,
              id: row.id,
              objectRefId: row.evidence_object_ref_id,
              sourceVersion: row.source_version,
              sourceHash: Buffer.from(row.source_hash).toString('hex'),
              policyVersion: row.policy_version,
              noAiUsage: row.no_ai_usage,
            })),
          ],
        }
      })
    )
    return { rows, next: found.next, nextCursor: found.next ? page.at(-1)!.id : null }
  }
}


export function lockCurrentRelationshipHead(db: Transaction<Database>, tenantId: string, unitId: string) {
  return readKnowledge('head').select(db).select('head_version')
    .where('tenant_id', '=', tenantId).where('current_unit_id', '=', unitId)
    .where('exposure_state', '=', 'active').forUpdate().executeTakeFirst()
}
