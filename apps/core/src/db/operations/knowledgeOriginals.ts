import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { isDevelopmentOwner } from '../../services/read-adapters/developmentOwner'
import { isDevelopmentHistoryLabel } from '../../services/atomic-units/AtomicLabelRegistry'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { notSaraHiddenUnitByS83 } from '../repositories/atomicUnitSaraVisibility'
import { readKnowledge, withPointVisibility } from '../repositories/knowledgeRead'
import { withheldNoteIdsSql } from '../repositories/atomicUnitDerivedSourceVisibility'
import { knowledgeOriginProjection, projectKnowledgeOrigins, type KnowledgeOrigin, type KnowledgeOriginData } from '../../services/read-adapters/knowledgeOrigins'
import type { DisclosurePage } from '../../services/atomic-units/AtomicContextService'
import type { ProgramRows } from '../../ai-employees/canonical/runtime/chatMemoryPassWire'
import { readDevelopmentEvidence, type DevelopmentEvidence } from './developmentEvidence'

export type SearchActor = {
  tenantId: string; userId: string; workspace: string; area: 'development' | 'knowledge'
  /** A check nobody waits for any more ends between two statements. */
  signal?: AbortSignal
  withOrigins?: boolean
}

export function matchesSearchActor(actor: SearchActor) {
  return sql`current_user = 'sara_app' AND row_security_active('public.atomic_unit'::regclass)
    AND public.app_current_tenant_id() = ${actor.tenantId}::uuid
    AND public.app_current_user_id() = ${actor.userId}::uuid
    AND EXISTS (
      SELECT 1 FROM public.user_roles r JOIN public.user_profiles p USING (tenant_id, user_id)
      WHERE r.tenant_id = ${actor.tenantId}::uuid AND r.user_id = ${actor.userId}::uuid
        AND r.role::text = public.app_current_tenant_role() AND p.is_active
    )`
}

type Original = {
  origin?: KnowledgeOrigin; development?: DevelopmentEvidence
  id: string; original: string; label: string; observed: string; recorded: string; disputed: boolean; support: string[]
}
type Source = {
  ref: string; version: string; hash: string; program: unknown; role: string
}
type PersonalRow = Omit<Original, 'label' | 'support'> & {
  label_key: string; subject: string; scope: string; sources: Source[]
}

/** Project only current search originals from the evidence just checked in this snapshot. */
export function developmentOriginals(entries: ReadonlyMap<string, DevelopmentEvidence>, wanted: ReadonlySet<string>) {
  const allowed = new Map<string, Original>()
  for (const [id, row] of entries) {
    // A dated record never owns a head. Its active state, sources and visibility are proven above.
    if (!wanted.has(id) || !(row.current || isDevelopmentHistoryLabel(row.label))) continue
    if (!row.valid || row.state !== 'active' || !row.original?.trim()) continue
    const { original, label, observed, recorded, disputed, support } = row
    allowed.set(id, { id, original, label, observed, recorded, disputed, support, development: row })
  }
  return allowed
}

/** The origins of an entry of which the short check holds a version. */
export const versionedOrigins = new Set(['chat_message', 'chat_thread', 'chat_turn', 'chat_run', 'user', 'tenant', 'contact', 'company',
  'initiative', 'task', 'calendar_event', 'email_message', 'email_thread', 'dev_ledger_event', 'dev_card', 'dev_topic'])

/** What the programs behind an entry had read. Nothing when one of them holds a grant that is more than a record. */
function programRecords(sources: readonly Source[], programs: ProgramRows): string[] | undefined {
  const read = new Set<string>()
  for (const { program } of sources) {
    if (program == null) continue
    const steps = (program as { steps?: { step_id?: unknown }[] }).steps
    if (!Array.isArray(steps)) return
    for (const { step_id: id } of steps) {
      const grants = (programs.find(step => step.id === id)?.metadata as { sources?: Record<string, unknown> } | null | undefined)?.sources
      if (!grants || !['wikiReads', 'noteBodies', 'dealReceipts'].every(field => Array.isArray(grants[field]) && !grants[field].length)) return
      if (!Array.isArray(grants.sourceRefs) || !grants.sourceRefs.every(ref => typeof ref === 'string' && programRecord.test(ref))) return
      for (const ref of grants.sourceRefs) read.add(ref)
    }
  }
  return [...read]
}
const programRecord = /^(?:chat_message|chat_thread|email_message|email_thread|task|company|note|person|contact|calendar_event|initiative|board):[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i

// The same live check protects the short list before judgment and every continuation.
// Generated questions, chunk labels and embeddings never stand in for the assertion.
export async function readSearchOriginals(
  tx: Transaction<Database>, actor: SearchActor, ids: readonly string[],
  /** Filled with the entries whose every row the short check holds a version of, and the records behind their programs. */
  stable?: Map<string, string[]>,
): Promise<Map<string, Original> | null> {
  if (actor.workspace !== TENANT_WORKSPACE_KEY) return null
  const allowed = new Map<string, Original>()
  const wanted = new Set(ids)
  if (actor.area === 'development') {
    if (!isDevelopmentOwner(actor)) return null
    const entries = await readDevelopmentEvidence(tx, actor, ids, 'original')
    if (!entries) return null
    return developmentOriginals(entries, wanted)
  }
  if (actor.area !== 'knowledge') return null
  const { projectedProgramLineage, programLineageProjection } = await import('../../ai-employees/canonical/runtime/chatMemoryPassWire')
  const { originalRights } = await import('./knowledgeOriginalRights')
  const { projectAtomicDisclosure } = await import('../../services/atomic-units/AtomicContextService')
  const { rows } = await withPointVisibility(tx, () =>
    sql<DisclosurePage & { originals: PersonalRow[]; origin_data?: KnowledgeOriginData }>`
      /* named_plan:knowledge_originals_v1 */
      WITH actor AS MATERIALIZED (
        SELECT public.app_current_tenant_id() AS tenant_id, ${actor.workspace}::uuid AS workspace_key
        WHERE ${matchesSearchActor(actor)}
      ), originals AS MATERIALIZED (
        SELECT DISTINCT ON (u.id) u.id, u.label_key, u.subject_object_ref_id AS subject, u.primary_scope_object_ref_id AS scope,
          u.tenant_id, u.workspace_key, u.observed_at, u.observed_at::text AS observed, u.created_at::text AS recorded,
          h.contradiction_group_id IS NOT NULL AS disputed,
          CASE
            WHEN jsonb_typeof(u.value_json->'value')='string' THEN u.value_json->>'value'
            WHEN u.label_key='chat.source_fact' AND jsonb_typeof(u.value_json#>'{fields,quote}')='string'
              THEN u.value_json#>>'{fields,quote}'
            WHEN u.label_key='chat.confirmed_decision' AND jsonb_typeof(u.value_json#>'{fields,summary}')='string'
              THEN u.value_json#>>'{fields,summary}'
            WHEN u.label_key LIKE 'user.%' AND jsonb_typeof(u.value_json#>'{fields,preference}')='string'
              THEN u.value_json#>>'{fields,preference}'
            WHEN u.label_key='sara.working_note' AND jsonb_typeof(u.value_json#>'{fields,note}')='string'
              THEN u.value_json#>>'{fields,note}'
          END AS original, lineage.sources
        FROM actor a CROSS JOIN unnest(${[...wanted]}::uuid[]) r(id)
        ${readKnowledge('unit').join} u ON u.tenant_id=a.tenant_id AND u.workspace_key=a.workspace_key AND u.id=r.id
        ${readKnowledge('head').join} h ON h.tenant_id=u.tenant_id AND h.workspace_key=u.workspace_key
          AND h.current_unit_id=u.id AND h.exposure_state='active'
        ${readKnowledge('assessment').join} assessment ON assessment.tenant_id=u.tenant_id
          AND assessment.workspace_key=u.workspace_key AND assessment.unit_id=u.id
          AND assessment.id=h.current_assessment_id AND assessment.support_state='supported'
        CROSS JOIN LATERAL (
          SELECT t.next_state, t.effective_at ${readKnowledge('transition').from} t
          WHERE t.tenant_id=u.tenant_id AND t.workspace_key=u.workspace_key AND t.unit_id=u.id
          ORDER BY t.unit_sequence DESC LIMIT 1
        ) current_state
        CROSS JOIN LATERAL (
          SELECT jsonb_agg(DISTINCT jsonb_build_object('ref',x.ref,'version',x.version,'hash',encode(x.hash,'hex'),
            'program',x.program,'role',x.role)) AS sources
          FROM (
            SELECT s.source_object_ref_id AS ref, s.source_version::text AS version, s.source_hash AS hash,
              s.policy_snapshot_json->'chat_program' AS program, true AS derivation, s.consumption_role AS role
            ${readKnowledge('source').from} s
            WHERE s.tenant_id=u.tenant_id AND s.workspace_key=u.workspace_key AND s.unit_id=u.id
            UNION ALL
            SELECT e.evidence_object_ref_id, e.source_version::text, e.source_hash,
              e.policy_snapshot_json->'chat_program', false, e.evidence_role
            ${readKnowledge('evidence').from} e
            WHERE e.tenant_id=u.tenant_id AND e.workspace_key=u.workspace_key AND e.unit_id=u.id
          ) x
          HAVING bool_or(x.derivation)
        ) lineage
        WHERE u.label_key NOT LIKE 'dev.%' AND u.value_ciphertext IS NULL
          AND (u.valid_from IS NULL OR u.valid_from<=now()) AND (u.valid_until IS NULL OR u.valid_until>now())
          AND current_state.next_state='active' AND current_state.effective_at<=now()
          -- Unit RLS checks subject, scope, value, sources and evidence through atomic_unit_blocked_ref_use_v1.
          AND ${notSaraHiddenUnitByS83('u')}
          AND NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} tr WHERE tr.tenant_id=u.tenant_id
            AND tr.workspace_key=u.workspace_key AND tr.unit_id=u.id AND tr.deleted_at IS NOT NULL)
        ORDER BY u.id, (h.contradiction_group_id IS NOT NULL) DESC, h.id
      ), withheld AS (
        ${withheldNoteIdsSql(sql`SELECT id, tenant_id, workspace_key, subject AS subject_object_ref_id, observed_at
          FROM originals WHERE label_key = 'sara.chat_note' AND original IS NOT NULL`)}
      ), selected AS MATERIALIZED (
        SELECT o.* FROM originals o
        WHERE original IS NOT NULL AND NOT EXISTS (SELECT 1 FROM withheld WHERE withheld.id = o.id)
      ), ${originalRights(actor)}
      SELECT coalesce((SELECT json_agg(o ORDER BY o.id) FROM selected o), '[]'::json) AS originals,
        ${programLineageProjection(tx, actor, sql`
          SELECT DISTINCT link->'program' AS program FROM selected
          CROSS JOIN LATERAL jsonb_array_elements(sources) link
          JOIN refs r ON r.id = (link->>'ref')::uuid AND r.object_type = 'chat_run' AND r.owner_user_id = ${actor.userId}::uuid
          WHERE jsonb_typeof(link->'program') = 'object'
        `)} AS programs,
        coalesce((SELECT json_agg(obj) FROM objects obj), '[]'::json) AS objects,
        coalesce((SELECT json_agg(rule ORDER BY rule.rule_key, rule.revision) FROM public.semantic_source_admission_rule rule
          WHERE rule.tenant_id = a.tenant_id AND rule.workspace_key = a.workspace_key
            AND rule.owner_user_id IS NULL AND rule.is_current
          ), '[]'::json) AS rules
        ${actor.withOrigins ? sql`, ${knowledgeOriginProjection(tx, actor)} AS origin_data` : sql``}
      FROM actor a
    `.execute(tx), true, 'force_generic_plan', { candidates: [...wanted] })
  const page = rows[0]
  if (!page) return null
  actor.signal?.throwIfAborted()
  const disclosure = projectAtomicDisclosure(tx, actor, page, projectedProgramLineage(tx, page.programs))
  for (const row of page.originals) {
    if (!row.original?.trim() || !disclosure.readable(row.subject) || !disclosure.readable(row.scope)) continue
    const verified = await Promise.all(row.sources.map(disclosure.confirmed))
    if (verified.length && verified.every(Boolean)) {
      const { id, original, label_key: label, observed, recorded, disputed } = row
      // The short check holds a version of every row these origins depend on, mail rows and rules included.
      // Files, form inputs and SDK source grants retain the original reader.
      const refs = new Set([row.subject, row.scope, ...row.sources.map(source => source.ref)])
      if (stable && [...refs].every(ref => page.objects.some(o => o.id === ref &&
          versionedOrigins.has(o.object_type)))) {
        const read = programRecords(row.sources, page.programs)
        if (read) stable.set(id, read)
      }
      allowed.set(id, { id, original, label, observed, recorded, disputed,
        support: [...new Set(row.sources.map(source => source.ref))].sort() })
    }
  }
  if (page.origin_data && allowed.size) {
    const origins = await projectKnowledgeOrigins(tx, actor, page.originals.filter(row => allowed.has(row.id)), page.objects, page.origin_data)
    for (const [id, row] of allowed) row.origin = origins.get(id)
  }
  return allowed
}
