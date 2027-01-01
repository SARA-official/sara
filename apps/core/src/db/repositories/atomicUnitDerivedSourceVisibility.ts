import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

/**
 * A chat note is a derived, transcript-level SARA observation. Its own stored
 * lineage names the chat run, turn and reply, while the transcript it was
 * derived from can contain earlier user messages that later became NoAI or
 * deleted. It must not keep disclosing content after one of those sources is
 * unavailable, nor after a source unit from the same transcript was hidden by
 * S83. The predicate returns true only for an unavailable sara.chat_note.
 */
export function derivedChatNoteSourceUnavailableSql(
  tenant: RawBuilder<unknown>,
  workspace: RawBuilder<unknown>,
  unitId: RawBuilder<unknown>,
): RawBuilder<boolean> {
  return sql<boolean>`EXISTS (
    WITH note AS (
      SELECT target_unit.id, target_unit.tenant_id, target_unit.workspace_key,
        target_unit.subject_object_ref_id, target_unit.observed_at
      FROM public.atomic_unit target_unit
      WHERE target_unit.tenant_id = ${tenant}
        AND target_unit.workspace_key = ${workspace}
        AND target_unit.id = ${unitId}
        AND target_unit.label_key = 'sara.chat_note'
    ), effective AS (
      SELECT note.id AS note_id, ref.id AS ref_id
      FROM note
      JOIN public.object_ref subject
        ON subject.tenant_id = note.tenant_id
       AND subject.id = note.subject_object_ref_id
       AND subject.object_type = 'chat_thread'
      JOIN public.chat_messages message
        ON message.thread_id = subject.object_id
       AND message.created_at <= note.observed_at
      JOIN public.object_ref ref
        ON ref.tenant_id = note.tenant_id
       AND ref.object_type = 'chat_message'
       AND ref.object_id = message.id
      UNION
      SELECT note.id, ref.id
      FROM note
      JOIN public.atomic_unit_derivation_source source
        ON source.tenant_id = note.tenant_id
       AND source.workspace_key = note.workspace_key
       AND source.unit_id = note.id
      JOIN public.object_ref ref
        ON ref.tenant_id = note.tenant_id
       AND ref.id = source.source_object_ref_id
      UNION
      SELECT note.id, ref.id
      FROM note
      JOIN public.atomic_unit_evidence evidence
        ON evidence.tenant_id = note.tenant_id
       AND evidence.workspace_key = note.workspace_key
       AND evidence.unit_id = note.id
      JOIN public.object_ref ref
        ON ref.tenant_id = note.tenant_id
       AND ref.id = evidence.evidence_object_ref_id
    )
    SELECT 1
    FROM note
    WHERE EXISTS (
      SELECT 1
      FROM effective
      JOIN public.object_ref ref
        ON ref.tenant_id = note.tenant_id
       AND ref.id = effective.ref_id
      WHERE effective.note_id = note.id
        AND (
          ref.no_ai_usage
          OR ref.deleted_at IS NOT NULL
          OR (
            ref.object_type = 'chat_message'
            AND EXISTS (
              SELECT 1
              FROM public.chat_messages message
              WHERE message.id = ref.object_id
                AND (
                  message.deleted_at IS NOT NULL
                  OR message.superseded_by_message_id IS NOT NULL
                  OR message.ai_context_enabled = false
                )
            )
          )
        )
    )
    OR EXISTS (
      SELECT 1
      FROM effective
      JOIN public.atomic_unit_evidence source_evidence
        ON source_evidence.tenant_id = note.tenant_id
       AND source_evidence.workspace_key = note.workspace_key
       AND source_evidence.evidence_object_ref_id = effective.ref_id
      JOIN public.atomic_unit_sara_hidden_v1 hidden
        ON hidden.tenant_id = source_evidence.tenant_id
       AND hidden.workspace_key = source_evidence.workspace_key
       AND hidden.unit_id = source_evidence.unit_id
      WHERE effective.note_id = note.id
        AND hidden.unit_id <> note.id
    )
    OR EXISTS (
      SELECT 1
      FROM effective
      JOIN public.atomic_unit_derivation_source source
        ON source.tenant_id = note.tenant_id
       AND source.workspace_key = note.workspace_key
       AND source.source_object_ref_id = effective.ref_id
      JOIN public.atomic_unit_sara_hidden_v1 hidden
        ON hidden.tenant_id = source.tenant_id
       AND hidden.workspace_key = source.workspace_key
       AND hidden.unit_id = source.unit_id
      WHERE effective.note_id = note.id
        AND hidden.unit_id <> note.id
    )
  )`
}

/** Batch form for admission paths that already hold candidate rows. */
export async function readWithheldDerivedChatNoteIds(
  db: Kysely<Database>,
  tenantId: string,
  unitIds: readonly string[],
): Promise<Set<string>> {
  const unique = [...new Set(unitIds)]
  if (!unique.length) return new Set()
  const rows = await sql<{ id: string }>`/* named_plan:derived_note_visibility_v1 */
    ${withheldNoteIdsSql(sql`
      SELECT id, tenant_id, workspace_key, subject_object_ref_id, observed_at
      FROM public.atomic_unit
      WHERE tenant_id = ${tenantId}::uuid
        AND workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND id = ANY(${unique}::uuid[])
        AND label_key = 'sara.chat_note'
    `)}`.execute(db)
  return new Set(rows.rows.map(row => row.id))
}

export function withheldNoteIdsSql(notes: RawBuilder<unknown>,
  /** What the surrounding statement has read already: the sources of these notes (unit_id, ref_id), and the hidden entries. Every
   * further mention of a knowledge table plans its row rules once more. */
  read?: { links: RawBuilder<unknown>; hidden: RawBuilder<unknown> }) {
  // Read each requested thread prefix once. Explicit sources have no time bound
  // and do not require a visible thread or even a visible message.
  return sql`WITH note AS MATERIALIZED (
      ${notes}
    ), thread_note AS MATERIALIZED (
      SELECT n.id, n.tenant_id, n.workspace_key, n.observed_at, subject.object_id AS thread_id
      FROM note n JOIN public.object_ref subject
        ON subject.tenant_id = n.tenant_id AND subject.id = n.subject_object_ref_id
       AND subject.object_type = 'chat_thread'
    ), thread_prefix AS (
      SELECT tenant_id, workspace_key, thread_id, max(observed_at) AS through_at
      FROM thread_note GROUP BY tenant_id, workspace_key, thread_id
    ), effective AS MATERIALIZED (
      SELECT p.tenant_id, p.workspace_key, NULL::uuid AS note_id, p.thread_id, m.created_at, r.id AS ref_id,
        (r.no_ai_usage OR r.deleted_at IS NOT NULL OR m.deleted_at IS NOT NULL
          OR m.superseded_by_message_id IS NOT NULL OR m.ai_context_enabled = false) AS blocked
      FROM thread_prefix p
      JOIN public.chat_messages m ON m.thread_id = p.thread_id AND m.created_at <= p.through_at
      JOIN public.object_ref r ON r.tenant_id = p.tenant_id AND r.object_type = 'chat_message' AND r.object_id = m.id
      UNION ALL
      SELECT n.tenant_id, n.workspace_key, n.id, NULL::uuid, NULL, r.id,
        (r.no_ai_usage OR r.deleted_at IS NOT NULL OR m.deleted_at IS NOT NULL
          OR m.superseded_by_message_id IS NOT NULL OR m.ai_context_enabled = false)
      FROM note n
      ${read ? sql`JOIN (${read.links}) link ON link.unit_id = n.id` : sql`CROSS JOIN LATERAL (
        SELECT s.source_object_ref_id AS ref_id FROM public.atomic_unit_derivation_source s
        WHERE s.tenant_id = n.tenant_id AND s.workspace_key = n.workspace_key AND s.unit_id = n.id
        UNION ALL
        SELECT e.evidence_object_ref_id FROM public.atomic_unit_evidence e
        WHERE e.tenant_id = n.tenant_id AND e.workspace_key = n.workspace_key AND e.unit_id = n.id
        OFFSET 0
      ) link`}
      JOIN public.object_ref r ON r.tenant_id = n.tenant_id AND r.id = link.ref_id
      LEFT JOIN public.chat_messages m ON r.object_type = 'chat_message' AND m.id = r.object_id
    ), relevant AS (
      SELECT DISTINCT tenant_id, workspace_key, ref_id FROM effective WHERE blocked IS NOT TRUE
    ), markers AS MATERIALIZED (
      SELECT h.tenant_id, h.workspace_key, array_agg(h.unit_id) AS ids
      FROM (SELECT DISTINCT tenant_id, workspace_key FROM relevant) k
      JOIN ${read ? sql`(${read.hidden})` : sql`public.atomic_unit_sara_hidden_v1`} h
        ON h.tenant_id = k.tenant_id AND h.workspace_key = k.workspace_key
      GROUP BY h.tenant_id, h.workspace_key
    ), hidden_ref AS MATERIALIZED (
      -- A sole hidden unit exempts itself. With two distinct hidden units every
      -- note has a hidden sibling. Repeated links from one unit are equivalent.
      SELECT link.ref_id, CASE WHEN count(DISTINCT link.unit_id) = 1
        THEN min(link.unit_id::text)::uuid END AS except_unit
      FROM markers m
      -- Keep the reverse reference index and probe it once with all references.
      -- A probe per reference restarted the row security subplans thousands of
      -- times. IS TRUE makes membership a filter on the index hits, not an index
      -- probe per marker. PostgreSQL can discard non-markers before the parent
      -- check. RLS stays in force.
      CROSS JOIN LATERAL (
        SELECT s.source_object_ref_id AS ref_id, s.unit_id FROM public.atomic_unit_derivation_source s
        WHERE s.tenant_id = m.tenant_id AND s.workspace_key = m.workspace_key
          AND s.source_object_ref_id = ANY(ARRAY(SELECT k.ref_id FROM relevant k
            WHERE k.tenant_id = m.tenant_id AND k.workspace_key = m.workspace_key))
          AND (s.unit_id = ANY(m.ids)) IS TRUE
        UNION ALL
        SELECT e.evidence_object_ref_id, e.unit_id FROM public.atomic_unit_evidence e
        WHERE e.tenant_id = m.tenant_id AND e.workspace_key = m.workspace_key
          AND e.evidence_object_ref_id = ANY(ARRAY(SELECT k.ref_id FROM relevant k
            WHERE k.tenant_id = m.tenant_id AND k.workspace_key = m.workspace_key))
          AND (e.unit_id = ANY(m.ids)) IS TRUE
        OFFSET 0
      ) link
      GROUP BY link.ref_id
    ), denied AS MATERIALIZED (
      SELECT e.note_id, e.thread_id, e.created_at, CASE WHEN e.blocked THEN NULL ELSE h.except_unit END AS except_unit
      FROM effective e LEFT JOIN hidden_ref h ON h.ref_id = e.ref_id
      WHERE e.blocked OR h.ref_id IS NOT NULL
    ), first_denials AS (
      -- A note can exclude only its own ID. If the earliest denial excludes
      -- that note, the earliest different exception is decisive, even at a tie.
      SELECT thread_id, except_unit, min(created_at) AS first_at,
        row_number() OVER (PARTITION BY thread_id ORDER BY min(created_at), except_unit) AS position
      FROM denied WHERE thread_id IS NOT NULL
      GROUP BY thread_id, except_unit
    )
    SELECT note_id AS id FROM denied
    WHERE note_id IS NOT NULL AND except_unit IS DISTINCT FROM note_id
    UNION
    SELECT n.id FROM thread_note n JOIN first_denials d ON d.thread_id = n.thread_id
    WHERE d.position <= 2 AND d.first_at <= n.observed_at AND d.except_unit IS DISTINCT FROM n.id`
}
