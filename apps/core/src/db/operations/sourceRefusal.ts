// Why a source ended a run. The check only says that something may no longer be shown. Asked once, after the run was
// refused, for its stored failure. It names the reason and the kind of source, never a reference or a word of it.
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { readKnowledge } from '../repositories/knowledgeRead'

/** `refs` are the refused references. Some gates only know that one of several failed: then they are all it had `checked`. */
export type SourceRefusal = { gate: string; refs: readonly string[]; checked?: true }
type Reason = 'blocked' | 'deleted' | 'right_lost' | 'withdrawn' | 'replaced' | 'changed' | 'not_visible' | 'unknown'
const uuid = /([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
// Anything else is stored as "other", so that no raw value ever reaches the failure.
const kindsOfSource = new Set(['atomic_unit', 'asset', 'asset_version', 'automation_run', 'calendar', 'calendar_event', 'chat_message', 'chat_thread',
  'company', 'contact', 'email_message', 'email_thread', 'initiative', 'knowledge_record', 'note', 'person', 'routine', 'task'])

/** The error of a check that refused these sources. */
export function sourceRefusal(message: string, gate: string, refs: readonly string[], checked?: true) {
  return Object.assign(new Error(message), { refusal: { gate, refs, ...(checked ? { checked } : {}) } satisfies SourceRefusal })
}

export function refusalOf(error: unknown): SourceRefusal | undefined {
  return error && typeof error === 'object' && 'refusal' in error ? error.refusal as SourceRefusal : undefined
}

export async function explainSourceRefusal(db: Kysely<Database>, scope: { tenantId: string; userId: string }, { gate, refs, checked }: SourceRefusal) {
  const named = refs.flatMap(ref => {
    const id = uuid.exec(ref.replace(/^(development:refused:[^:]+):.*$/, '$1'))?.[1]?.toLowerCase()
    const type = ref.startsWith('development:') ? 'atomic_unit' : ref.split(':', 1)[0]!
    return id ? [{ id, kind: kindsOfSource.has(type) ? type : 'other' }] : []
  })
  const kinds = [...new Set(named.map(item => item.kind))].sort()
  const stored = (reason: Reason) => ({ gate, reason, kinds, [checked ? 'checked' : 'refused']: refs.length })
  if (!named.length) return stored('unknown')
  const units = named.filter(item => item.kind === 'atomic_unit').map(item => item.id)
  const others = named.filter(item => item.kind !== 'atomic_unit')
  const { rows } = await sql<{ reason: Reason }>`
    WITH unit AS MATERIALIZED (
      SELECT asked.id, u.id IS NOT NULL AS visible, last.next_state
      FROM unnest(${units}::uuid[]) asked(id)
      LEFT ${readKnowledge('unit').join} u ON u.tenant_id = ${scope.tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid AND u.id = asked.id
      LEFT JOIN LATERAL (SELECT t.next_state ${readKnowledge('transition').from} t
        WHERE t.tenant_id = u.tenant_id AND t.workspace_key = u.workspace_key AND t.unit_id = u.id ORDER BY t.unit_sequence DESC LIMIT 1) last ON true
    ), evidence AS MATERIALIZED (
      SELECT e.evidence_object_ref_id AS ref, encode(e.source_hash, 'hex') AS hash, e.source_version::text AS version
      ${readKnowledge('evidence').from} e JOIN unit ON unit.id = e.unit_id
      WHERE e.tenant_id = ${scope.tenantId}::uuid AND e.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
    ), source AS (
      SELECT o.*, evidence.hash, evidence.version FROM evidence JOIN public.object_ref o ON o.tenant_id = ${scope.tenantId}::uuid AND o.id = evidence.ref
      UNION ALL
      SELECT o.*, NULL, NULL FROM public.object_ref o JOIN jsonb_to_recordset(${JSON.stringify(others)}::jsonb) asked(id uuid, kind text)
        ON o.object_id = asked.id AND (o.object_type = asked.kind OR o.object_type IN ('contact', 'person') AND asked.kind IN ('contact', 'person'))
      WHERE o.tenant_id = ${scope.tenantId}::uuid
    )
    SELECT 'blocked' AS reason FROM source WHERE no_ai_usage
    UNION SELECT 'deleted' FROM source WHERE deleted_at IS NOT NULL
    UNION SELECT 'right_lost' FROM source WHERE visibility_scope <> 'tenant' AND owner_user_id IS DISTINCT FROM ${scope.userId}::uuid
    UNION SELECT 'changed' FROM source WHERE hash IS NOT NULL AND (hash <> source_hash OR version <> source_version::text)
    -- Behind a blocked or deleted source the row rules hide the history of an entry, sometimes also the entry.
    UNION SELECT 'not_visible' FROM unit WHERE NOT visible OR next_state IS NULL
    UNION SELECT CASE next_state WHEN 'superseded' THEN 'replaced' WHEN 'contradicted' THEN 'changed' ELSE 'withdrawn' END FROM unit WHERE next_state <> 'active'
    UNION SELECT 'withdrawn' FROM unit JOIN public.atomic_unit_sara_hidden_v1 h ON h.tenant_id = ${scope.tenantId}::uuid AND h.unit_id = unit.id
    UNION SELECT 'deleted' ${readKnowledge('trash').from} trash JOIN unit ON unit.id = trash.unit_id
      WHERE trash.tenant_id = ${scope.tenantId}::uuid AND trash.deleted_at IS NOT NULL
    UNION SELECT 'deleted' FROM public.contact c WHERE c.tenant_id = ${scope.tenantId}::uuid AND c.deleted_at IS NOT NULL
      AND c.id = ANY(${others.filter(item => /^(contact|person)$/.test(item.kind)).map(item => item.id)}::uuid[])
    UNION SELECT CASE WHEN m.superseded_by_message_id IS NOT NULL THEN 'replaced' ELSE 'deleted' END FROM public.chat_messages m
      WHERE m.id = ANY(${others.filter(item => item.kind === 'chat_message').map(item => item.id)}::uuid[])
        AND (m.deleted_at IS NOT NULL OR m.superseded_by_message_id IS NOT NULL OR m.ai_context_enabled IS NOT TRUE)
  `.execute(db)
  // A block outranks everything: it is the reason even when the entry was replaced as well.
  const order: Reason[] = ['blocked', 'deleted', 'right_lost', 'withdrawn', 'replaced', 'changed', 'not_visible']
  const found = new Set(rows.map(row => row.reason))
  return stored(order.find(reason => found.has(reason)) ?? 'unknown')
}
