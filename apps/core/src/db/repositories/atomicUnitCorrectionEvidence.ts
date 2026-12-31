import { readKnowledge } from './knowledgeRead'
/** Transaction-bound notebook correction evidence reads. */
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import type { ChatNoteCorrectionEvidenceRequest } from '../../services/atomic-units/ChatNoteCorrectionEvidenceService'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStore'
import { CHAT_NOTE_RETIREMENT_SCOPE } from '../../services/atomic-units/ChatNoteRetractionPolicy'
import { keysetPage, type KeysetPage } from '../paging'
type Trx = Transaction<Database>

type Unit = { id: string; label_key: string; subject_object_ref_id: string;
  primary_scope_object_ref_id: string; value_object_ref_id: string | null; creation_operation_id: string }
type Lineage = { unit_id: string; object_ref_id: string; source_version: string; source_hash: string;
  current_version: string | null; current_hash: string | null; deleted: boolean | null; no_ai_usage: boolean | null }

export async function readCorrectionReceipt(trx: Trx, input: ChatNoteCorrectionEvidenceRequest) {
  return keysetPage({ query: trx.selectFrom(sql<{ id: string }>`(SELECT DISTINCT action.id::text AS id
        FROM public.atomic_unit_governed_action action
        JOIN public.atomic_unit_au7_governance_decision decision
          ON decision.tenant_id=action.tenant_id AND decision.id=action.governance_decision_id
        JOIN public.atomic_unit_governed_action_transition committed
          ON committed.tenant_id=action.tenant_id AND committed.action_id=action.id
        WHERE action.tenant_id=${input.tenantId}::uuid AND action.actor_user_id=${input.userId}::uuid
          AND action.operation_id=${input.correctionOperationId}::uuid AND action.target_id=${input.unitId}::uuid
          AND action.action='correct' AND action.target_kind='unit'
          AND decision.decision_revision=${CHAT_NOTE_RETIREMENT_SCOPE.decision_revision}
          AND decision.label_key='sara.chat_note' AND decision.object_family='chat_thread'
          AND decision.consumer_id='object-wiki' AND decision.profile_id='object_wiki.v1'
          AND decision.source_class='current-policy-visible-lineage'
          AND decision.capability_id='semantics.wiki.edit' AND decision.capability_version='1.0.0'
          AND committed.state='completed'
          AND committed.result_json->'semantic'->>'status'='unit_correct'
          AND committed.result_json->'semantic'->'details'->>'replacementUnitId'=${input.correctedUnitId}
      
)`.as('matched')).select(['id']), key: ['id'], size: 1 })
}

export async function readCorrectionUnits(trx: Trx, input: ChatNoteCorrectionEvidenceRequest, unitIds: readonly string[]) {
  const query = trx.selectFrom(sql<Unit>`(SELECT id::text, label_key, subject_object_ref_id::text,
          primary_scope_object_ref_id::text, value_object_ref_id::text, creation_operation_id::text
        ${readKnowledge('unit').from} WHERE tenant_id=${input.tenantId}::uuid
          AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND id=ANY(${unitIds}::uuid[])
          AND (id=${input.unitId}::uuid OR NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} trash
            WHERE trash.tenant_id=atomic_unit.tenant_id AND trash.workspace_key=atomic_unit.workspace_key
              AND trash.unit_id=atomic_unit.id AND trash.deleted_at IS NOT NULL))
)`.as('matched')).select(['id', 'label_key', 'subject_object_ref_id', 'primary_scope_object_ref_id', 'value_object_ref_id', 'creation_operation_id'])
  const rows: Unit[] = []
  let after: string | null = null
  do {
    const page: KeysetPage<Unit> = await keysetPage({ query, key: ['id'], after })
    rows.push(...page.rows)
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}

export async function readOwnedCorrectionEvidence(trx: Trx, input: ChatNoteCorrectionEvidenceRequest) {
  const query = trx.selectFrom(sql<{ unit_id: string }>`(WITH owned_chat_evidence AS MATERIALIZED (
          SELECT unit.id::text AS unit_id ${readKnowledge('unit').from} unit
          JOIN public.object_ref subject ON subject.tenant_id=unit.tenant_id AND subject.id=unit.subject_object_ref_id
          JOIN public.chat_threads thread ON subject.object_type='chat_thread'
            AND thread.tenant_id=subject.tenant_id AND thread.id=subject.object_id
          WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
            AND unit.id=ANY(${input.evidenceUnitIds}::uuid[])
            AND thread.owner_user_id=${input.userId}::uuid AND NOT thread.is_archived
          FOR SHARE OF thread
        ) SELECT unit_id FROM owned_chat_evidence
        UNION ALL
        SELECT unit.id::text ${readKnowledge('unit').from} unit
        JOIN public.object_ref subject ON subject.tenant_id=unit.tenant_id AND subject.id=unit.subject_object_ref_id
        WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
          AND unit.id=ANY(${input.evidenceUnitIds}::uuid[])
          AND subject.object_type='user' AND subject.object_id=${input.userId}::uuid
      
)`.as('matched')).select(['unit_id'])
  const rows: { unit_id: string }[] = []
  let after: string | null = null
  do {
    const page: KeysetPage<{ unit_id: string }> = await keysetPage({ query, key: ['unit_id'], after })
    rows.push(...page.rows)
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}

export async function readCorrectionHeads(trx: Trx, input: ChatNoteCorrectionEvidenceRequest, unitIds: readonly string[]) {
  const query = readKnowledge('head').select(trx)
    .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('current_unit_id', 'in', [...unitIds])
    .select(['head_key_hash', 'current_unit_id', 'exposure_state']).forUpdate()
  const rows: { current_unit_id: string | null; exposure_state: string }[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: 'head_key_hash', after })
    rows.push(...page.rows.map(({ current_unit_id, exposure_state }) => ({ current_unit_id, exposure_state })))
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}

export async function readCorrectionEdges(trx: Trx, input: ChatNoteCorrectionEvidenceRequest, edges: readonly { operationId: string }[]) {
  const query = readKnowledge('transition').select(trx)
          .where('tenant_id', '=', input.tenantId).select(['id', 'unit_id', 'superseding_unit_id', 'transition_operation_id', 'transition_type',
            'previous_state', 'next_state', 'reason_code', 'actor_type', 'actor_object_ref_id'])
          .where('workspace_key', '=', TENANT_WORKSPACE_KEY)
          .where('transition_operation_id', 'in', edges.map(edge => edge.operationId))
  const rows: Pick<import('kysely').Selectable<Database['atomic_unit_transition']>, 'id' | 'unit_id' | 'superseding_unit_id' | 'transition_operation_id' | 'transition_type' | 'previous_state' | 'next_state' | 'reason_code' | 'actor_type' | 'actor_object_ref_id'> [] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: 'id', after })
    rows.push(...page.rows)
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}

export async function readCorrectionLineage(trx: Trx, input: ChatNoteCorrectionEvidenceRequest, unitIds: readonly string[]) {
  const query = trx.selectFrom(sql<Lineage & { row_id: string; lineage_kind: string }>`(WITH lineage AS (
        SELECT id::text AS row_id, 'source'::text AS lineage_kind, unit_id, source_object_ref_id AS object_ref_id, source_version, encode(source_hash,'hex') AS source_hash
        ${readKnowledge('source').from} WHERE tenant_id=${input.tenantId}::uuid
          AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND unit_id=ANY(${unitIds}::uuid[])
        UNION ALL
        SELECT id::text, 'evidence'::text, unit_id, evidence_object_ref_id, source_version, encode(source_hash,'hex')
        ${readKnowledge('evidence').from} WHERE tenant_id=${input.tenantId}::uuid
          AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND unit_id=ANY(${unitIds}::uuid[])
      ) SELECT lineage.row_id, lineage.lineage_kind, lineage.unit_id, lineage.object_ref_id, lineage.source_version, lineage.source_hash, ref.source_version::text AS current_version, lower(ref.source_hash) AS current_hash,
        (ref.deleted_at IS NOT NULL) AS deleted, ref.no_ai_usage
      FROM lineage LEFT JOIN public.object_ref ref ON ref.tenant_id=${input.tenantId}::uuid AND ref.id=lineage.object_ref_id
      ORDER BY lineage.unit_id, lineage.object_ref_id, lineage.source_version, lineage.source_hash
)`.as('matched')).select(['row_id', 'lineage_kind', 'unit_id', 'object_ref_id', 'source_version', 'source_hash', 'current_version', 'current_hash', 'deleted', 'no_ai_usage'])
  const rows: Lineage[] = []
  let after: string | null = null
  do {
    const page = await keysetPage({ query, key: ['unit_id', 'object_ref_id', 'source_version', 'source_hash', 'lineage_kind', 'row_id'], after })
    rows.push(...page.rows.map(({ row_id: _rowId, lineage_kind: _kind, ...row }) => row))
    after = page.next
  } while (after !== null)
  return { rows, next: null }
}
