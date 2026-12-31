import { readKnowledge } from './knowledgeRead'
/** Notebook ownership and correction persistence fences. */
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { stableOperationId, TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStore'
import { CHAT_NOTE_RETIREMENT_SCOPE, type ChatNoteHistoricalCorrectionState, type ChatNoteTarget } from '../../services/atomic-units/ChatNoteRetractionPolicy'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

/** User deletion/correction owns this notebook, not its observation's instruction authority. */
export async function isOwnedChatNoteRetraction(db: Kysely<Database>, input: ChatNoteTarget): Promise<boolean | null> {
  db = db.isTransaction ? db : resolveTenantConnection(input.tenantId)
  const label = await readKnowledge('unit').select(db).select('label_key')
    .where('tenant_id', '=', input.tenantId).where('workspace_key', '=', TENANT_WORKSPACE_KEY).where('id', '=', input.targetId).executeTakeFirst()
  if (label?.label_key !== 'sara.chat_note') return null
  const visited = new Set<string>()
  let targetId = input.targetId
  for (let depth = 0; depth < 32; depth += 1) {
    if (visited.has(targetId)) return false
    visited.add(targetId)
    if (await isOriginalOwnedChatNote(db, { ...input, targetId })) return true
    // Only a completed canonical correction can produce a note without a materialization
    // candidate. Shared lineage, a copied creation ID or a client-supplied ancestor is not enough.
    const ancestry = await keysetPage({ query: db.selectFrom(sql<{ target_id: string; operation_id: string; creation_operation_id: string }>`(
      SELECT DISTINCT action.target_id::text, action.operation_id::text, unit.creation_operation_id::text
      ${readKnowledge('unit', 'local').from} unit
      JOIN atomic_unit_governed_action action ON action.tenant_id=unit.tenant_id
      JOIN atomic_unit_au7_governance_decision decision
        ON decision.tenant_id=action.tenant_id AND decision.id=action.governance_decision_id
      JOIN atomic_unit_governed_action_transition committed
        ON committed.tenant_id=action.tenant_id AND committed.action_id=action.id
      ${readKnowledge('unit', 'local').join} prior ON prior.tenant_id=unit.tenant_id AND prior.workspace_key=unit.workspace_key
        AND prior.id=action.target_id AND prior.label_key=unit.label_key
        AND prior.label_schema_version=unit.label_schema_version
        AND prior.subject_object_ref_id=unit.subject_object_ref_id
        AND prior.primary_scope_object_ref_id=unit.primary_scope_object_ref_id
      WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
        AND unit.id=${targetId}::uuid AND unit.label_key='sara.chat_note'
        AND unit.primary_scope_object_ref_id=unit.subject_object_ref_id
        AND action.actor_user_id=${input.actorUserId}::uuid AND action.action='correct' AND action.target_kind='unit'
        AND decision.decision_revision=${CHAT_NOTE_RETIREMENT_SCOPE.decision_revision}
        AND decision.object_family='chat_thread' AND decision.label_key='sara.chat_note'
        AND decision.consumer_id='object-wiki' AND decision.profile_id='object_wiki.v1'
        AND decision.source_class='current-policy-visible-lineage'
        AND decision.capability_id='semantics.wiki.edit' AND decision.capability_version='1.0.0'
        AND committed.state='completed'
        AND committed.result_json->'semantic'->>'status'='unit_correct'
        AND committed.result_json->'semantic'->'details'->>'replacementUnitId'=${targetId}
    
)`.as('matched')).select(['target_id', 'operation_id', 'creation_operation_id']),
      key: ['target_id', 'operation_id', 'creation_operation_id'], size: 1 })
    if (ancestry.rows.length !== 1 || ancestry.next !== null) return false
    const prior = ancestry.rows[0]!
    if (!prior.target_id || !prior.operation_id || !prior.creation_operation_id ||
        stableOperationId('atomic-unit-governed-correction-unit-v1', prior.operation_id) !== targetId ||
        stableOperationId('atomic-unit-governed-correction-unit-operation-v1', prior.operation_id) !== prior.creation_operation_id) return false
    targetId = prior.target_id
  }
  return false
}

async function isOriginalOwnedChatNote(db: Kysely<Database>, input: ChatNoteTarget): Promise<boolean> {
  const result = await sql<{ allowed: boolean }>`SELECT EXISTS (
    SELECT 1 ${readKnowledge('unit', 'local').from} unit
    JOIN object_ref subject ON subject.tenant_id=unit.tenant_id AND subject.id=unit.subject_object_ref_id
    JOIN chat_threads thread ON thread.tenant_id=subject.tenant_id AND thread.id=subject.object_id
    JOIN user_roles member ON member.tenant_id=unit.tenant_id AND member.user_id=${input.actorUserId}::uuid
    ${readKnowledge('operation', 'local').join} operation ON operation.tenant_id=unit.tenant_id
      AND operation.unit_id=unit.id AND operation.operation_id=unit.creation_operation_id
    JOIN atomic_unit_candidate candidate ON candidate.tenant_id=operation.tenant_id
      AND candidate.workspace_key=operation.workspace_key AND candidate.id=operation.candidate_id
      AND candidate.created_at=operation.candidate_created_at
    WHERE unit.tenant_id=${input.tenantId}::uuid AND unit.workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND unit.id=${input.targetId}::uuid
      AND unit.label_key='sara.chat_note' AND subject.object_type='chat_thread'
      AND unit.primary_scope_object_ref_id=unit.subject_object_ref_id
      AND thread.owner_user_id=${input.actorUserId}::uuid
      AND NOT subject.no_ai_usage AND subject.deleted_at IS NULL
      AND candidate.inherited_policy_json->>'schema'='sara.chat-note-materialization.v1'
      AND candidate.inherited_policy_json->>'author'='sara'
      AND candidate.inherited_policy_json->>'instruction_authority'='false'
      AND candidate.inherited_policy_json->>'sara_chat_note_verified'='true'
      AND candidate.inherited_policy_json->>'source_actor_user_id'=${input.actorUserId}::text
      AND member.role IN ('admin','user')
    FOR SHARE OF thread, subject, member
  ) AS allowed`.execute(db)
  return result.rows[0]?.allowed === true
}


/** A withdrawn note's canonical latest transition is its inactive head exposure. It may be
 * superseded without restoring its old value. The root withdrawal and exact saved head snapshot must
 * still be the same action; another unit taking a saved head makes this correction stale. */
export async function readChatNoteHistoricalCorrectionState(
  db: Kysely<Database>, input: ChatNoteTarget, expectedRevision?: number | null,
): Promise<ChatNoteHistoricalCorrectionState | null> {
  db = db.isTransaction ? db : resolveTenantConnection(input.tenantId)
  if (!await isOwnedChatNoteRetraction(db, input)) return null
  const result = await sql<{
    operation_id: string; heads_json: unknown; unit_sequence: string | number;
    next_state: string; transition_type: string; affected_head_key: string | null;
    transition_operation_id: string; root_sequence: string | number;
    root_state: string; root_type: string; root_operation_id: string;
  }>`
    SELECT trash.operation_id::text, trash.heads_json,
      latest.unit_sequence, latest.next_state, latest.transition_type,
      encode(latest.affected_head_key,'hex') AS affected_head_key, latest.transition_operation_id::text,
      root.unit_sequence AS root_sequence, root.next_state AS root_state,
      root.transition_type AS root_type, root.transition_operation_id::text AS root_operation_id
    ${readKnowledge('trash', 'local').from} trash
    CROSS JOIN LATERAL (
      SELECT unit_sequence, next_state, transition_type, affected_head_key, transition_operation_id
      ${readKnowledge('transition', 'local').from} event WHERE event.tenant_id=trash.tenant_id
        AND event.workspace_key=trash.workspace_key AND event.unit_id=trash.unit_id
      ORDER BY event.unit_sequence DESC LIMIT 1
    ) latest
    CROSS JOIN LATERAL (
      SELECT unit_sequence, next_state, transition_type, transition_operation_id
      ${readKnowledge('transition', 'local').from} event WHERE event.tenant_id=trash.tenant_id
        AND event.workspace_key=trash.workspace_key AND event.unit_id=trash.unit_id
        AND event.affected_head_key IS NULL
      ORDER BY event.unit_sequence DESC LIMIT 1
    ) root
    WHERE trash.tenant_id=${input.tenantId}::uuid AND trash.workspace_key=${TENANT_WORKSPACE_KEY}::uuid
      AND trash.unit_id=${input.targetId}::uuid AND trash.deleted_at IS NOT NULL
      AND trash.deleted_by=${input.actorUserId}::uuid AND trash.lifecycle_changed
      AND NOT EXISTS (SELECT 1 ${readKnowledge('head', 'local').from} head WHERE head.tenant_id=trash.tenant_id
        AND head.workspace_key=trash.workspace_key AND head.current_unit_id=trash.unit_id)
    FOR SHARE OF trash
  `.execute(db)
  const row = result.rows[0]
  if (!row || result.rows.length !== 1 || row.next_state !== 'inactive' || row.transition_type !== 'user_retract' ||
      !row.affected_head_key || row.root_state !== 'invalidated' || row.root_type !== 'user_retract') return null
  const sequence = Number(row.unit_sequence), rootSequence = Number(row.root_sequence)
  if (!Number.isInteger(sequence) || !Number.isInteger(rootSequence) || sequence <= rootSequence ||
      (expectedRevision !== undefined && expectedRevision !== null && sequence !== expectedRevision)) return null
  if (!Array.isArray(row.heads_json) || !row.heads_json.length || row.heads_json.length > 32) return null
  const saved = row.heads_json as Array<{ head_key_hash?: unknown; head_version?: unknown }>
  if (saved.some(head => typeof head.head_key_hash !== 'string' || !/^[0-9a-f]{64}$/.test(head.head_key_hash) ||
      !Number.isInteger(Number(head.head_version)) || Number(head.head_version) < 1)) return null
  const hashes = saved.map(head => String(head.head_key_hash))
  if (new Set(hashes).size !== hashes.length || !hashes.includes(row.affected_head_key) ||
      sequence !== rootSequence + saved.length ||
      row.root_operation_id !== stableOperationId('atomic-unit-governed-lifecycle-operation-v1', row.operation_id) ||
      row.transition_operation_id !== stableOperationId('atomic-unit-governed-head-transition-v1', {
        operationId: row.operation_id, headKeyHash: row.affected_head_key,
      })) return null
  const headQuery = db.selectFrom(sql<{
    head_key_hash: string; head_version: string | number; current_unit_id: string | null;
    current_assessment_id: string | null; exposure_state: string; winning_operation_id: string;
  }>`(
    SELECT encode(head_key_hash,'hex') AS head_key_hash, head_version, current_unit_id::text,
      current_assessment_id::text, exposure_state, winning_operation_id::text
    ${readKnowledge('head', 'local').from} WHERE tenant_id=${input.tenantId}::uuid AND workspace_key=${TENANT_WORKSPACE_KEY}::uuid
      AND encode(head_key_hash,'hex')=ANY(${hashes}::text[])
    ORDER BY head_key_hash FOR UPDATE
  
)`.as('matched')).select(['head_key_hash', 'head_version', 'current_unit_id', 'current_assessment_id', 'exposure_state', 'winning_operation_id'])
  const heads: { rows: { head_key_hash: string; head_version: string | number; current_unit_id: string | null; current_assessment_id: string | null; exposure_state: string; winning_operation_id: string }[] } = { rows: [] }
  let after: string | null = null
  do {
    const page = await keysetPage({ query: headQuery, key: 'head_key_hash', after })
    heads.rows.push(...page.rows)
    after = page.next
  } while (after !== null)
  if (heads.rows.length !== saved.length || heads.rows.some(head => {
    const prior = saved.find(snapshot => snapshot.head_key_hash === head.head_key_hash)
    return !prior || Number(head.head_version) !== Number(prior.head_version) + 1 ||
      head.current_unit_id !== null || head.current_assessment_id !== null || head.exposure_state !== 'inactive' ||
      head.winning_operation_id !== stableOperationId('atomic-unit-governed-head-transition-v1', {
        operationId: row.operation_id, headKeyHash: head.head_key_hash,
      })
  })) return null
  return { unitSequence: sequence, previousState: 'inactive', replacementHeads: heads.rows.map(head => ({
    head_key_hash: head.head_key_hash, head_version: Number(head.head_version),
    current_unit_id: null, current_assessment_id: null, exposure_state: 'inactive',
  })) }
}
