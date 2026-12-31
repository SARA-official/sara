import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { withKeptPlan } from './keptPlan'
import { readKnowledge, withPointVisibility } from '../repositories/knowledgeRead'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

export type DevelopmentEvidence = {
  id: string
  original: string | null
  subject: string
  scope: string
  label: string
  kind: string
  authorKind: string | null
  issue: string | null
  event: string
  targets: string[] | null
  state: string
  current: boolean
  valid: boolean
  disputed: boolean
  observed: string
  recorded: string
  successor: string | null
  effective: string
  changed: string
  support: string[]
}

// The caller holds one signed application transaction. Read only the supplied paths and their
// immediate replacements. A transition alone grants no access to either endpoint.
export async function readDevelopmentEvidence(
  tx: Transaction<Database>, actor: { tenantId: string; workspace: string; userId: string }, ids: readonly string[],
  projection: 'proof' | 'original' = 'proof',
) {
  if (actor.workspace !== TENANT_WORKSPACE_KEY) return null
  // The search provider supplies positions. Only this statement supplies their original text.
  const original = projection === 'original' ? sql`u.value_json->>'value'` : sql`NULL::text`
  const latest = sql`
    SELECT s.unit_id AS id, s.next_state, s.superseding_unit_id, s.effective_at, s.transaction_at
    ${readKnowledge('transition').from} s
    WHERE s.tenant_id=a.tenant_id AND s.workspace_key=a.workspace_key AND s.unit_id=r.id
    ORDER BY s.unit_sequence DESC LIMIT 1
  `
  return withPointVisibility(tx, async () => {
    const { rows } = await withKeptPlan(tx, () => sql<DevelopmentEvidence & { authorized: boolean }>`
      /* named_plan:development_evidence_v1 */
      WITH actor AS MATERIALIZED (
        SELECT public.app_current_tenant_id() AS tenant_id, ${actor.workspace}::uuid AS workspace_key
        WHERE public.app_current_tenant_id() = ${actor.tenantId}::uuid
          AND public.app_current_user_id() = ${actor.userId}::uuid
          AND current_user = 'sara_app' AND row_security_active('public.atomic_unit'::regclass)
      ), roots AS MATERIALIZED (
        SELECT t.* FROM actor a CROSS JOIN unnest(${[...new Set(ids)]}::uuid[]) r(id)
        CROSS JOIN LATERAL (${latest}) t
      ), successors AS (
        SELECT DISTINCT superseding_unit_id AS id FROM roots
        WHERE next_state='superseded' AND superseding_unit_id IS NOT NULL
        EXCEPT SELECT id FROM roots
      ), paths AS (
        SELECT * FROM roots
        UNION ALL
        SELECT t.* FROM actor a CROSS JOIN successors r CROSS JOIN LATERAL (${latest}) t
      ), verified AS (
        SELECT u.id, ${original} AS original, u.label_key AS label,
          u.subject_object_ref_id AS subject, u.primary_scope_object_ref_id AS scope,
          u.qualifiers_json#>>'{fields,author_kind}' AS "authorKind",
          u.qualifiers_json#>>'{fields,kind}' AS kind, u.qualifiers_json#>>'{fields,issue_id}' AS issue,
          u.qualifiers_json#>>'{fields,event_id}' AS event, u.qualifiers_json#>'{fields,supersedes_unit_ids}' AS targets,
          u.observed_at::text AS observed, u.created_at::text AS recorded, t.next_state AS state,
          t.superseding_unit_id AS successor, t.effective_at::text AS effective, t.transaction_at::text AS changed,
          h.current_unit_id IS NOT NULL AS current, h.contradiction_group_id IS NOT NULL AS disputed,
          (coalesce(u.valid_from <= now(), true) AND coalesce(u.valid_until > now(), true)
            AND t.effective_at <= now()) AS valid, proof.support
        FROM actor a CROSS JOIN paths t
        ${readKnowledge('unit').join} u ON u.tenant_id=a.tenant_id AND u.workspace_key=a.workspace_key AND u.id=t.id
        JOIN public.object_ref subject ON subject.tenant_id=u.tenant_id AND subject.id=u.subject_object_ref_id
        JOIN public.object_ref scope ON scope.tenant_id=u.tenant_id AND scope.id=u.primary_scope_object_ref_id
        LEFT ${readKnowledge('head').join} h ON h.tenant_id=u.tenant_id AND h.workspace_key=u.workspace_key
          AND h.current_unit_id=u.id AND h.exposure_state='active'
        CROSS JOIN LATERAL (
          SELECT x.support_state ${readKnowledge('assessment').from} x
          WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.unit_id=u.id
            AND (h.current_assessment_id IS NULL OR x.id=h.current_assessment_id)
          ORDER BY x.created_at DESC,x.id DESC LIMIT 1
        ) assessment
        CROSS JOIN LATERAL (
          SELECT array_agg(e.evidence_object_ref_id ORDER BY e.evidence_object_ref_id) AS support
          ${readKnowledge('evidence').from} e
          LEFT JOIN public.object_ref ref ON ref.tenant_id=e.tenant_id AND ref.id=e.evidence_object_ref_id
          WHERE e.tenant_id=u.tenant_id AND e.workspace_key=u.workspace_key AND e.unit_id=u.id
          HAVING count(*)>0 AND bool_and(coalesce(e.visibility_scope='tenant' AND ref.visibility_scope='tenant'
            AND NOT ref.no_ai_usage AND ref.deleted_at IS NULL AND ref.object_type='dev_ledger_event'
            AND ref.source_hash=encode(e.source_hash,'hex') AND ref.source_version::text=e.source_version::text
            AND EXISTS (SELECT 1 ${readKnowledge('source').from} d WHERE d.tenant_id=e.tenant_id
              AND d.workspace_key=e.workspace_key AND d.unit_id=e.unit_id AND d.source_object_ref_id=e.evidence_object_ref_id
              AND d.source_hash=e.source_hash AND d.source_version::text=e.source_version::text),false))
            AND bool_or(ref.source_external_id=u.qualifiers_json#>>'{fields,event_id}')
            AND count(*)=(SELECT count(*) ${readKnowledge('source').from} d WHERE d.tenant_id=u.tenant_id
              AND d.workspace_key=u.workspace_key AND d.unit_id=u.id)
            AND count(*)=count(DISTINCT e.evidence_object_ref_id)
        ) proof
        WHERE assessment.support_state='supported' AND t.next_state IN ('active','superseded')
          AND u.label_key LIKE 'dev.%' AND u.qualifiers_json#>>'{fields,is_test}'='false'
          AND subject.deleted_at IS NULL AND NOT subject.no_ai_usage AND subject.visibility_scope='tenant'
          AND scope.deleted_at IS NULL AND NOT scope.no_ai_usage AND scope.visibility_scope='tenant'
          AND public.atomic_unit_visible_v1(u.tenant_id,u.workspace_key,u.id)
          AND NOT EXISTS (SELECT 1 FROM public.atomic_unit_sara_hidden_v1 sh WHERE sh.tenant_id=u.tenant_id
            AND sh.workspace_key=u.workspace_key AND sh.unit_id=u.id)
          AND NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} tr WHERE tr.tenant_id=u.tenant_id
            AND tr.workspace_key=u.workspace_key AND tr.unit_id=u.id AND tr.deleted_at IS NOT NULL)
      )
      SELECT true AS authorized, v.* FROM actor LEFT JOIN verified v ON true ORDER BY v.id
    `.execute(tx))
    // An authorized empty page still has the actor row. Denial must never look like an empty result.
    return rows.length ? new Map(rows.filter(row => row.id).map(row => [row.id, row])) : null
  })
}
