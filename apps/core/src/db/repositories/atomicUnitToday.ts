import { readKnowledge, withKnowledgeReadMode } from './knowledgeRead'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { resolveTenantConnection } from '../connection'
import { DEFAULT_PAGE_SIZE, decodeKeysetCursor, keysetPage } from '../paging'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import type { QuotedEvidenceIdentity } from '../../services/today/TodayAtomicLearningSource'

function connection(db: Kysely<Database>, tenantId: string) {
  return db.isTransaction ? db : resolveTenantConnection(tenantId)
}

export function readTodayLearningCandidatesPage(
  db: Kysely<Database>,
  scope: { tenantId: string; userId: string },
  window: { from: Date; to: Date },
  after?: string | null
) {
  const cursor = after == null ? null : decodeKeysetCursor(after, [
    ['created_at', 'desc'], ['id', 'desc'],
  ])
  // Reuse the exact PostgreSQL cursor values before the correlated reads. Casting
  // the timestamp in SQL retains microseconds that JavaScript Dates cannot carry.
  const continuation = cursor
    ? sql`AND (unit.created_at, unit.id) < (${cursor.values[0]}::timestamptz, ${cursor.values[1]}::uuid)`
    : sql``
  const rows = sql<{
    id: string
    created_at: Date | string
    quoted_evidence: QuotedEvidenceIdentity[]
  }>`(
    /* atomic_unit_today_learning_v3 */
    WITH request_scope AS NOT MATERIALIZED (
      SELECT ${scope.tenantId}::uuid AS tenant_id, ${TENANT_WORKSPACE_KEY}::uuid AS workspace_key,
        ${window.from}::timestamptz AS window_start, ${window.to}::timestamptz AS window_end,
        ${scope.userId}::uuid AS user_id
    ), proactive_subjects AS MATERIALIZED (
      SELECT subject.id
      FROM request_scope scope
      JOIN agent assigned ON assigned.tenant_id = scope.tenant_id
      JOIN chat_threads thread ON thread.tenant_id = assigned.tenant_id AND thread.assigned_agent_id = assigned.id
      JOIN object_ref subject ON subject.tenant_id = thread.tenant_id AND subject.object_id = thread.id
      WHERE subject.object_type = 'chat_thread'
        AND substr(assigned.agent_key, 1, length('sara-proactive-')) = 'sara-proactive-'
    ), heartbeat_runs AS MATERIALIZED (
      SELECT origin.id
      FROM request_scope scope
      JOIN agent_session_run origin ON origin.tenant_id = scope.tenant_id AND origin.run_type = 'heartbeat'
      WHERE origin.id IS NOT NULL
    ), window_units AS NOT MATERIALIZED (
      SELECT unit.id, unit.tenant_id, unit.workspace_key, unit.created_at, scope.user_id
      FROM request_scope scope
      ${readKnowledge('unit', 'local').join} unit ON unit.tenant_id = scope.tenant_id
        AND unit.workspace_key = scope.workspace_key
      WHERE unit.creation_origin_kind = 'model'
        AND unit.created_at BETWEEN scope.window_start AND scope.window_end
        AND (unit.subject_object_ref_id IS NULL OR unit.subject_object_ref_id NOT IN (SELECT id FROM proactive_subjects))
        ${continuation}
      ORDER BY unit.created_at DESC, unit.id DESC OFFSET 0
    )
    SELECT unit.id, unit.created_at, quotes.quoted_evidence
    FROM window_units unit
    CROSS JOIN LATERAL (
      SELECT latest.confirmation_state FROM (
        SELECT assessment.confirmation_state
        ${readKnowledge('assessment', 'local').from} assessment
        WHERE assessment.tenant_id = unit.tenant_id AND assessment.workspace_key = unit.workspace_key
          AND assessment.unit_id = unit.id
        ORDER BY assessment.created_at DESC, assessment.id DESC LIMIT 1
      ) latest WHERE latest.confirmation_state = 'unreviewed' OFFSET 0
    ) assessed
    CROSS JOIN LATERAL (
      SELECT COALESCE(jsonb_agg(jsonb_build_object(
        'address_hash', encode(evidence.canonical_address_hash, 'hex'),
        'source_hash', encode(evidence.source_hash, 'hex'),
        'source_version', evidence.source_version, 'role', evidence.evidence_role
      ) ORDER BY evidence.origin_operation_id, evidence.canonical_address_hash, evidence.evidence_role)
        FILTER (WHERE evidence.evidence_role IN ('supporting', 'independent_confirmation', 'visual_confirmation')),
        '[]'::jsonb) AS quoted_evidence
      ${readKnowledge('evidence', 'local').from} evidence
      -- Admission and returned evidence roles have independent criteria.
      LEFT JOIN object_ref source ON source.id = evidence.evidence_object_ref_id AND source.tenant_id = evidence.tenant_id
        AND source.deleted_at IS NULL AND source.no_ai_usage = false
      LEFT JOIN chat_messages message ON source.object_type = 'chat_message'
        AND message.id = source.object_id AND message.role = 'user'
      LEFT JOIN chat_threads thread ON thread.id = message.thread_id AND thread.tenant_id = unit.tenant_id
        AND thread.owner_user_id = unit.user_id
      WHERE evidence.tenant_id = unit.tenant_id AND evidence.workspace_key = unit.workspace_key
        AND evidence.unit_id = unit.id AND evidence.quote_text IS NOT NULL AND length(btrim(evidence.quote_text)) > 0
      HAVING bool_or(source.object_type IN ('email_message', 'document', 'asset', 'asset_version', 'calendar_event', 'contact')
        OR (source.object_type = 'chat_message' AND thread.id IS NOT NULL))
    ) quotes
    CROSS JOIN LATERAL (
      SELECT 1 ${readKnowledge('head', 'local').from} head
      WHERE head.tenant_id = unit.tenant_id AND head.workspace_key = unit.workspace_key
        AND head.current_unit_id = unit.id AND head.exposure_state = 'active' LIMIT 1
    ) active
    CROSS JOIN LATERAL (
      SELECT 1 WHERE quotes.quoted_evidence IS NOT NULL AND NOT EXISTS (
        SELECT 1 ${readKnowledge('operation', 'local').from} materialization
        JOIN atomic_unit_candidate candidate ON candidate.tenant_id = materialization.tenant_id
          AND candidate.workspace_key = materialization.workspace_key AND candidate.id = materialization.candidate_id
          AND candidate.created_at = materialization.candidate_created_at
        WHERE materialization.tenant_id = unit.tenant_id AND materialization.workspace_key = unit.workspace_key
          AND materialization.unit_id = unit.id AND materialization.outcome <> 'duplicate_merged'
          AND candidate.origin_run_id = ANY(ARRAY(SELECT id FROM heartbeat_runs))
      ) OFFSET 0
    ) admitted
    ORDER BY unit.created_at DESC, unit.id DESC LIMIT ${DEFAULT_PAGE_SIZE + 1}
  )`
  const scopedDb = connection(db, scope.tenantId)
  const readPage = (reader: Kysely<Database>) => keysetPage({
    query: reader.selectFrom(rows.as('repository_rows')).select(['id', 'created_at', 'quoted_evidence']),
    key: [
      { column: 'created_at', direction: 'desc' },
      { column: 'id', direction: 'desc' },
    ],
    after,
  })
  return withKnowledgeReadMode(scopedDb, 'today', readPage)
}

export function readTodayLearningSubjectsPage(
  db: Kysely<Database>,
  scope: { tenantId: string },
  ids: string[],
  after?: string | null
) {
  const rows = readKnowledge('unit').selectAs(connection(db, scope.tenantId), 'unit')
    .where(eb => eb.exists(eb.selectFrom(readKnowledge('head').as('head'))
      .select('head.id')
      .whereRef('head.tenant_id', '=', 'unit.tenant_id')
      .whereRef('head.workspace_key', '=', 'unit.workspace_key')
      .whereRef('head.current_unit_id', '=', 'unit.id')
      .where('head.exposure_state', '=', 'active')))
    // Preserve a visible unit without a subject, but never a revoked unit.
    .leftJoin('object_ref as subject', (join) =>
      join
        .onRef('subject.tenant_id', '=', 'unit.tenant_id')
        .onRef('subject.id', '=', 'unit.subject_object_ref_id')
        .on('subject.deleted_at', 'is', null)
        .on('subject.no_ai_usage', '=', false)
    )
    .select(['unit.id as unit_id', 'subject.object_type', 'subject.object_id'])
    .where('unit.tenant_id', '=', scope.tenantId)
    .where('unit.workspace_key', '=', TENANT_WORKSPACE_KEY)
    .where('unit.id', 'in', ids)
  const query = connection(db, scope.tenantId)
    .selectFrom(rows.as('subjects'))
    .select(['unit_id', 'object_type', 'object_id'])
  return keysetPage({ query, key: 'unit_id', after })
}
