import { setImmediate } from 'node:timers/promises'
import { sql, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { DEVELOPMENT_SUBJECT_TYPES } from '../../services/atomic-units/AtomicUnitTypes'
import type { KnowledgeReadScope } from '../../services/read-adapters/KnowledgeReadProjection'
import type { readKnowledgeCandidates, readKnowledgeLineagePage } from './atomicUnitKnowledge'
import type { readRankedKnowledgePage } from './knowledgeCandidateRead'
import { readKnowledge, withPointVisibility, setPageVisibility, restoreVisibility } from './knowledgeRead'

type Candidate = Awaited<ReturnType<typeof readKnowledgeCandidates>>['rows'][number]
type Edge = Awaited<ReturnType<typeof readKnowledgeLineagePage>>[number]
type Binding = Awaited<ReturnType<typeof readRankedKnowledgePage>>['rows'][number]
type Scope = Pick<KnowledgeReadScope, 'tenantId' | 'userId' | 'mode' | 'signal'> & { epoch: string; nonDevelopment?: boolean }
type Head = { id: string; head_version: string; current_unit_id: string | null; current_assessment_id: string | null
  exposure_state: string; contradiction_group_id: string | null }
type Assessment = { id: string; unit_id: string; resolved_authority_class: string; confirmation_state: string; support_state: string }
type Transition = { id: string; unit_id: string; previous_state: string | null; next_state: string; transition_type: string
  superseding_unit_id: string | null; reason_text: string | null; contradiction_group_id: string | null
  created_at: string; effective_at: string; transaction_at: string; affected_head: boolean }
type WireRow = Omit<Candidate, 'value_json' | 'qualifiers_json' | 'exposure_state' |
  'contradiction_group_id' | 'assessment' | 'lexical_score'> & Omit<Binding, 'ordinal' | 'head_version'> & {
    ord: number | null; digest: string; value_text: string | null; qualifiers_text: string | null
    assessments: string; heads: string; transitions: string; sources: string; evidence: string
  }

// Arrays of JSON *text* keep pg from decoding an entire page synchronously.
// Only wire-level binary fields are converted. Never reinterpret user JSON.
function decodeEdges(text: string): Edge[] {
  const edges = JSON.parse(text) as (Omit<Edge, 'observed_at' | 'source_hash' | 'locator_ciphertext' | 'locator_nonce' | 'locator_tag'> & {
    observed_at: string; source_hash: string; locator_ciphertext?: string; locator_nonce?: string; locator_tag?: string
  })[]
  return edges.map(edge => ({
    ...edge, observed_at: new Date(edge.observed_at), source_hash: Buffer.from(edge.source_hash, 'hex'),
    locator_ciphertext: edge.locator_ciphertext == null ? null : Buffer.from(edge.locator_ciphertext, 'hex'),
    locator_nonce: edge.locator_nonce == null ? null : Buffer.from(edge.locator_nonce, 'hex'),
    locator_tag: edge.locator_tag == null ? null : Buffer.from(edge.locator_tag, 'hex'),
  }))
}

// Contested units need not be the current_unit_id. Follow the transition
// group and select each peer's own admitted version under the same head.
function conflictPeers(from: 'page' | 'issues') {
  return sql`
    SELECT peer.d FROM ${sql.ref(from)} root
    ${readKnowledge('head').join} h ON h.id=root.head_id AND h.head_version=root.head_version
      AND h.tenant_id=root.tenant_id AND h.workspace_key=root.workspace_key AND h.exposure_state='contested'
    ${readKnowledge('transition').join} t ON t.tenant_id=h.tenant_id AND t.workspace_key=h.workspace_key
      AND t.contradiction_group_id=h.contradiction_group_id
    JOIN public.knowledge_read_member_v1 peer ON peer.epoch=root.epoch AND peer.unit_id=t.unit_id
      AND peer.head_id=h.id AND peer.head_version=h.head_version
    WHERE root.flags & 32 <> 0`
}

/** One actor-bound statement. Dependency rows follow the page and never consume
 * its ordinals. The gateway still admits each assertion and source independently. */
export async function readKnowledgePageBundle(trx: Transaction<Database>, scope: Scope, bindings: readonly Binding[]) {
  const rows: Candidate[] = [], lineage: Edge[] = [], heads: Head[] = [], assessments: Assessment[] = []
  const transitions: Transition[] = [], resolved: Binding[] = []
  const bundle = { rows, lineage, heads, assessments, transitions, bindings: resolved }
  scope.signal?.throwIfAborted()
  if (!bindings.length) return bundle
  // The full set of parents is unknown until conflicts and encrypted references
  // have been resolved. Use live point checks without an ID hint or Today scope.
  const result = await withPointVisibility(trx, () => sql<WireRow>`/* named_plan:knowledge_bundle_v1 */
    WITH actor AS MATERIALIZED (
      SELECT e.epoch, e.tenant_id, e.workspace_key, encode(e.scope_digest,'hex') AS digest
      FROM public.knowledge_read_epoch_v1 e
      WHERE e.epoch=${scope.epoch}::uuid AND e.tenant_id=${scope.tenantId}::uuid
        AND e.workspace_key=${TENANT_WORKSPACE_KEY}::uuid AND public.app_current_user_id()=${scope.userId}::uuid
        AND e.actor_id=public.app_current_user_id() AND e.ready
    ), page AS MATERIALIZED (
      SELECT p.ord::int, a.tenant_id,a.workspace_key,m.epoch,m.d,m.unit_id,m.head_id,m.head_version,m.flags
      FROM actor a CROSS JOIN unnest(${bindings.map(b => b.id)}::uuid[],${bindings.map(b => b.version_digest)}::text[],
        ${bindings.map(b => b.head_id)}::uuid[],${bindings.map(b => b.head_version)}::bigint[],
        ${bindings.map(b => b.source_digest)}::text[],${bindings.map(b => b.status)}::text[])
        WITH ORDINALITY p(id,version,head_id,head_version,source_digest,status,ord)
      JOIN public.knowledge_read_member_v1 m ON m.epoch=a.epoch AND m.unit_id=p.id
        AND m.version_digest=decode(p.version,'hex') AND m.source_digest=decode(p.source_digest,'hex')
        AND m.head_id IS NOT DISTINCT FROM p.head_id AND m.head_version IS NOT DISTINCT FROM p.head_version
        AND m.status=p.status
    ), roots AS MATERIALIZED (
      SELECT d FROM page UNION ${conflictPeers('page')}
    ), issue_keys AS MATERIALIZED (
      SELECT DISTINCT u.qualifiers_json #>> '{fields,issue_id}' AS issue, u.qualifiers_ciphertext IS NOT NULL AS protected
      FROM actor a JOIN public.knowledge_read_member_v1 m ON m.epoch=a.epoch
      JOIN roots r ON r.d=m.d
      ${readKnowledge('unit').join} u ON u.id=m.unit_id AND u.tenant_id=a.tenant_id AND u.workspace_key=a.workspace_key
      WHERE ${scope.mode === 'hook' || scope.mode === 'chat'}::boolean AND u.label_key IN ('dev.issue','dev.finding')
        AND (u.qualifiers_ciphertext IS NOT NULL OR u.qualifiers_json #>> '{fields,issue_id}' IS NOT NULL)
    ), issues AS MATERIALIZED (
      -- S30: the same three cases as one OR before, as a UNION. The matching
      -- issue id is the stored dev_issue_id, compared per key in a lateral scan,
      -- so the equality is an index condition before the policy instead of a
      -- filter after it on every dev.issue (a hash join would filter after it).
      SELECT a.tenant_id,a.workspace_key,m.epoch,m.d,m.head_id,m.head_version,m.flags
      FROM actor a CROSS JOIN (SELECT DISTINCT issue FROM issue_keys WHERE issue IS NOT NULL) k
      CROSS JOIN LATERAL (SELECT i.id ${readKnowledge('unit').from} i
        WHERE i.tenant_id=a.tenant_id AND i.workspace_key=a.workspace_key AND i.label_key='dev.issue'
          AND i.dev_issue_id=k.issue OFFSET 0) i
      JOIN public.knowledge_read_member_v1 m ON m.epoch=a.epoch AND m.unit_id=i.id
      UNION
      SELECT a.tenant_id,a.workspace_key,m.epoch,m.d,m.head_id,m.head_version,m.flags
      FROM actor a ${readKnowledge('unit').join} i ON i.tenant_id=a.tenant_id AND i.workspace_key=a.workspace_key
      JOIN public.knowledge_read_member_v1 m ON m.epoch=a.epoch AND m.unit_id=i.id
      WHERE EXISTS (SELECT 1 FROM issue_keys) AND i.label_key='dev.issue'
        AND (i.qualifiers_ciphertext IS NOT NULL OR EXISTS (SELECT 1 FROM issue_keys WHERE protected))
    ), dependencies AS (
      SELECT d FROM roots UNION SELECT d FROM issues UNION ${conflictPeers('issues')}
    ), requested AS (
      SELECT d, ord FROM page UNION ALL
      SELECT d, NULL::int FROM dependencies dep WHERE NOT EXISTS (SELECT 1 FROM page WHERE page.d=dep.d)
    )
    SELECT req.ord,a.digest,m.unit_id AS id,m.head_id,m.head_version,m.status,m.flags,
      encode(m.version_digest,'hex') AS version_digest, encode(m.source_digest,'hex') AS source_digest,
      u.subject_object_ref_id,u.primary_scope_object_ref_id,u.value_object_ref_id,u.unit_type,u.label_key,
      u.label_schema_version,u.schema_version,u.qualifier_schema_version,u.value_type,u.sensitivity,
      u.observed_at,u.valid_from,u.valid_until,
      CASE WHEN m.flags & 4 = 0 THEN u.value_json::text END AS value_text,u.qualifiers_json::text AS qualifiers_text,
      CASE WHEN m.flags & 4 = 0 THEN u.value_ciphertext END AS value_ciphertext,u.value_nonce,u.value_tag,u.value_key_version,
      u.qualifiers_ciphertext,u.qualifiers_nonce,u.qualifiers_tag,u.qualifiers_key_version,
      subject.source_external_id AS development_subject_key, subject.object_type AS development_subject_type,
      subject.object_id AS development_subject_object_id,
      h.data AS heads, assessment.data AS assessments, t.data AS transitions, s.data AS sources, e.data AS evidence
    FROM actor a CROSS JOIN requested req
    CROSS JOIN LATERAL (
      SELECT unit_id,head_id,head_version,status,flags,version_digest,source_digest,d
      FROM public.knowledge_read_member_v1 WHERE epoch=a.epoch AND d=req.d OFFSET 0
    ) m
    LEFT JOIN LATERAL (
      SELECT u.id,u.tenant_id,u.workspace_key,u.subject_object_ref_id,u.primary_scope_object_ref_id,u.value_object_ref_id,
        u.unit_type,u.label_key,u.label_schema_version,u.schema_version,u.qualifier_schema_version,u.value_type,u.sensitivity,
        u.observed_at,u.valid_from,u.valid_until,u.value_json,u.qualifiers_json,u.value_ciphertext,u.value_nonce,u.value_tag,
        u.value_key_version,u.qualifiers_ciphertext,u.qualifiers_nonce,u.qualifiers_tag,u.qualifiers_key_version
      ${readKnowledge('unit').from} u
      WHERE u.id=m.unit_id AND u.tenant_id=a.tenant_id AND u.workspace_key=a.workspace_key
        AND (m.flags & 4 <> 0 OR NOT EXISTS (SELECT 1 ${readKnowledge('trash').from} trash
          WHERE trash.tenant_id=u.tenant_id AND trash.workspace_key=u.workspace_key
            AND trash.unit_id=u.id AND trash.deleted_at IS NOT NULL)) OFFSET 0
    ) u ON true
    LEFT JOIN public.object_ref subject ON subject.tenant_id=u.tenant_id AND subject.id=u.subject_object_ref_id
      AND subject.object_type=ANY(${DEVELOPMENT_SUBJECT_TYPES}::text[]) AND subject.deleted_at IS NULL
      AND NOT subject.no_ai_usage AND subject.visibility_scope IN ('tenant','scope')
    CROSS JOIN LATERAL (
      SELECT coalesce(json_agg(edge),'[]')::text AS data FROM (
        SELECT h.id,h.head_version::text,h.exposure_state,h.current_unit_id,h.current_assessment_id,h.contradiction_group_id
        ${readKnowledge('head').from} h
        WHERE h.tenant_id=u.tenant_id AND h.workspace_key=u.workspace_key AND h.id=m.head_id
          AND h.head_version=m.head_version AND ((h.exposure_state='active' AND h.current_unit_id=u.id)
            OR (h.exposure_state='contested' AND h.subject_object_ref_id=u.subject_object_ref_id
              AND h.primary_scope_object_ref_id=u.primary_scope_object_ref_id AND h.label_key=u.label_key
              AND h.label_semantic_major_version=u.label_schema_version)) OFFSET 0
      ) edge
    ) h
    CROSS JOIN LATERAL (
      SELECT coalesce(json_agg(edge),'[]')::text AS data FROM (
        SELECT x.id,x.unit_id,x.resolved_authority_class,x.support_state,x.confirmation_state
        ${readKnowledge('assessment').from} x
        WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.unit_id=u.id
        ORDER BY x.created_at DESC,x.id DESC OFFSET 0
      ) edge
    ) assessment
    CROSS JOIN LATERAL (
      SELECT coalesce(json_agg(edge),'[]')::text AS data FROM (
        SELECT x.id,x.unit_id,x.previous_state,x.next_state,x.transition_type,x.superseding_unit_id,x.reason_text,
          x.contradiction_group_id,x.created_at,x.effective_at,x.transaction_at,x.affected_head_key IS NOT NULL AS affected_head
        ${readKnowledge('transition').from} x
        WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.unit_id=u.id
        ORDER BY x.unit_sequence DESC,x.id DESC OFFSET 0
      ) edge
    ) t
    CROSS JOIN LATERAL (
      SELECT coalesce(json_agg(edge),'[]')::text AS data FROM (
        SELECT 'source' AS kind,x.unit_id,x.source_object_ref_id,x.source_version,encode(x.source_hash,'hex') AS source_hash,
          x.consumption_role,x.observed_at,x.policy_snapshot_json
        ${readKnowledge('source').from} x
        WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.unit_id=u.id
        ORDER BY x.canonical_address_hash,x.id OFFSET 0
      ) edge
    ) s
    CROSS JOIN LATERAL (
      SELECT coalesce(json_agg(edge),'[]')::text AS data FROM (
        SELECT 'evidence' AS kind,x.id,x.unit_id,x.evidence_object_ref_id,x.source_version,encode(x.source_hash,'hex') AS source_hash,
          x.evidence_role,x.observed_at,x.sensitivity,x.policy_snapshot_json,x.locator_json,x.locator_key_version,
          encode(x.locator_ciphertext,'hex') AS locator_ciphertext,encode(x.locator_nonce,'hex') AS locator_nonce,
          encode(x.locator_tag,'hex') AS locator_tag,x.quote_text
        ${readKnowledge('evidence').from} x
        WHERE x.tenant_id=u.tenant_id AND x.workspace_key=u.workspace_key AND x.unit_id=u.id
        ORDER BY x.canonical_address_hash,x.id OFFSET 0
      ) edge
    ) e
    ORDER BY req.ord NULLS LAST,m.d`.execute(trx), scope.nonDevelopment, 'force_generic_plan', { tenantId: scope.tenantId, ids: bindings.map(b => b.id) })

  const { knowledgePostingDigest } = await import('../../services/read-adapters/KnowledgeReadProjection')
  const loaded = new Set<string>()
  if (result.rows.length < bindings.length) throw new Error('KNOWLEDGE_ORDER_INCOMPLETE')
  for (const [index, raw] of result.rows.entries()) {
    // Let cancellation, worker heartbeats and other requests run between units.
    await setImmediate()
    scope.signal?.throwIfAborted()
    const { id, ord, head_id, head_version, version_digest, source_digest, flags, status, digest,
      value_text, qualifiers_text, heads: h, assessments: a, transitions: t, sources, evidence, ...unit } = raw
    if (!unit.subject_object_ref_id || (index < bindings.length && ord !== index + 1))
      throw new Error('KNOWLEDGE_ORDER_INCOMPLETE')
    const unitHeads = JSON.parse(h) as Head[]
    const unitAssessments = JSON.parse(a) as Assessment[]
    const unitTransitions = JSON.parse(t) as Transition[]
    const head = unitHeads[0]
    const contested = head?.exposure_state === 'contested'
    if ((head_id !== null && !head) || contested !== Boolean(flags & 32)
      || (contested && !unitTransitions.some(edge => edge.contradiction_group_id === head.contradiction_group_id)))
      throw new Error('KNOWLEDGE_ORDER_INCOMPLETE')
    const assessment = !contested && head?.current_assessment_id
      ? unitAssessments.find(item => item.id === head.current_assessment_id) : unitAssessments[0]
    const notice = Boolean(flags & 4)
    const latest = unitTransitions.find(edge => !edge.affected_head)
    const retired = latest && ['superseded','invalidated','expired','archived'].includes(latest.next_state)
    if (notice !== Boolean(retired) || (!notice && !assessment) || (head && !contested && !head.current_assessment_id))
      throw new Error('KNOWLEDGE_ORDER_INCOMPLETE')
    const retirement = notice ? unitTransitions.find(edge => !edge.affected_head && (edge.previous_state !== edge.next_state
      || ['user_retract','user_forget','retracted'].includes(edge.transition_type))) : undefined
    const effective = retirement && (['superseded','expired'].includes(retirement.next_state)
      || retirement.transition_type === 'user_retract') && (scope.mode === 'hook' || unit.label_key?.startsWith('dev.'))
    const edges = [...decodeEdges(sources), ...decodeEdges(evidence)]
    const addresses = edges.map(edge => [edge.source_object_ref_id ?? edge.evidence_object_ref_id,
      edge.source_version, edge.source_hash.toString('hex')]).sort()
    if (knowledgePostingDigest(digest, 'source', JSON.stringify(addresses)) !== source_digest)
      throw new Error('KNOWLEDGE_ORDER_INCOMPLETE')

    resolved.push({ id, head_id, head_version: head?.head_version ?? null, version_digest, source_digest, flags, status,
      ordinal: bindings[index]?.ordinal ?? '' })
    rows.push({
      ...unit, id, head_id, head_version,
      exposure_state: head?.exposure_state ?? (notice ? 'inactive' : 'active'),
      contradiction_group_id: head?.contradiction_group_id ?? null,
      assessment: assessment ?? null, lexical_score: 0,
      encrypted: Boolean(unit.value_ciphertext || unit.qualifiers_ciphertext),
      value_json: value_text === null || notice ? null : JSON.parse(value_text),
      qualifiers_json: qualifiers_text === null ? null : JSON.parse(qualifiers_text),
      is_retracted_notice: notice, retirement_state: notice ? latest?.next_state : null,
      retired_at: retirement ? new Date(effective ? retirement.effective_at : retirement.created_at) : null,
      retired_recorded_at: retirement ? new Date(retirement.transaction_at) : null,
      superseding_unit_id: retirement?.superseding_unit_id ?? null, reason_text: retirement?.reason_text ?? null,
    })
    heads.push(...unitHeads)
    // Heads bind versions, but the lineage itself is per unit. A second head
    // must not duplicate the evidence checked by the gateway.
    if (!loaded.has(id)) {
      loaded.add(id)
      for (const edge of edges) lineage.push(edge)
      for (const item of unitAssessments) assessments.push(item)
      for (const item of unitTransitions) transitions.push(item)
    }
  }
  return bundle
}

// Use the repository's existing projections. In particular, keep binary values, dates and
// numeric fields in their native PostgreSQL types throughout the compound query.
export function contextPageBundle(columns: typeof import('./atomicUnitPersistence').ATOMIC_UNIT_COLUMNS) {
  const contextColumns = {
    units: columns.atomic_unit.detail,
    assessments: [...columns.atomic_unit_assessment.detail, '__sara_latest'],
    sources: columns.atomic_unit_derivation_source.read,
    evidence: columns.atomic_unit_evidence.read,
    trash: ['unit_id'],
    members: ['contradiction_group_id', 'unit_id'],
    transitions: ['id','unit_id','unit_sequence','next_state','transition_type','reason_code','superseding_unit_id','created_at'],
    resolved: ['object_ref_id', 'object_type', 'object_id'],
  } as const

  type ContextSection = keyof typeof contextColumns
  type ContextRow = Record<string, unknown>
  type ContextRows = Record<ContextSection, ContextRow[]>

  function contextProjection() {
    // A null composite supplies each physical column's type without reading a second row.
    const blanks = new Map<string, ReturnType<typeof sql>>()
    for (const [table, fields] of [
      ['atomic_unit_transition', [...contextColumns.members, ...contextColumns.transitions]],
      ['atomic_unit', contextColumns.units],
      ['atomic_unit_assessment', columns.atomic_unit_assessment.detail],
      ['atomic_unit_derivation_source', contextColumns.sources],
      ['atomic_unit_evidence', contextColumns.evidence],
    ] as const) {
      for (const column of fields) {
        blanks.set(column, sql`(NULL::${sql.table(`public.${table}`)}).${sql.ref(column)}`)
      }
    }
    blanks.set('__sara_latest', sql`NULL::boolean`)
    blanks.set('object_ref_id', sql`NULL::uuid`)
    blanks.set('object_type', sql`NULL::text`)
    blanks.set('object_id', sql`NULL::text`)
    return sql.join(Object.entries(contextColumns).map(([section, columns]) => {
      const present = new Set<string>(columns)
      const fields = Array.from(blanks, ([name, blank]) =>
        present.has(name) ? sql.ref(name) : sql`${blank} AS ${sql.ref(name)}`
      )
      return sql`SELECT ${sql.lit(section)}::text AS section, ${sql.join(fields)} FROM ${sql.table(section)}`
    }), sql` UNION ALL `)
  }

  const contextUnion = contextProjection()

  return async function readContextRows(
    db: import('kysely').Kysely<import('./atomicUnitPersistence').AtomicUnitDatabase>,
    tenantId: string,
    workspaceKey: string,
    unitIds: string[],
    latestIds: string[],
    exactAssessments: string[],
    headIds: string[],
    groupIds: string[],
    includeTransitions: boolean
  ): Promise<ContextRows> {
    const result: ContextRows = { units: [], assessments: [], sources: [], evidence: [], trash: [], resolved: [], members: [], transitions: [] }
    if (!unitIds.length && !headIds.length) return result
    const scope = sql`tenant_id = ${tenantId}::uuid AND workspace_key = ${workspaceKey}::uuid`
    const selected = sql`${scope} AND unit_id IN (SELECT id FROM units)`
    const project = (columns: readonly string[]) => sql.join(columns.map((name) => sql.ref(name)))
    const assessment = project(columns.atomic_unit_assessment.detail)
    const statement = sql<ContextRow & { section: ContextSection }>`
      /* atomic_context_page_bundle_v1 */
      WITH visible_heads AS MATERIALIZED (
        SELECT subject_object_ref_id, primary_scope_object_ref_id, current_unit_id, current_assessment_id, contradiction_group_id, exposure_state
        ${readKnowledge('head').from} WHERE ${scope} AND id = ANY(${headIds}::uuid[])
      ), members AS MATERIALIZED (
        SELECT DISTINCT contradiction_group_id, unit_id ${readKnowledge('transition').from}
        WHERE ${scope} AND contradiction_group_id = ANY(${groupIds}::uuid[])
          AND contradiction_group_id IN (SELECT contradiction_group_id FROM visible_heads WHERE exposure_state='contested')
      ), units AS MATERIALIZED (
        SELECT ${project(contextColumns.units)} ${readKnowledge('unit').from}
        WHERE ${scope} AND id IN (SELECT unnest(${unitIds}::uuid[]) UNION SELECT unit_id FROM members)
      ), assessments AS MATERIALIZED (
        (SELECT DISTINCT ON (unit_id) ${assessment}, true AS __sara_latest
         ${readKnowledge('assessment').from}
         WHERE ${selected} AND unit_id IN (SELECT unnest(${latestIds}::uuid[]) UNION SELECT unit_id FROM members)
         ORDER BY unit_id, created_at DESC, id DESC)
        UNION ALL
        -- Same rows as: unit_id IN units AND id = ANY(exact) AND (unit_id,id) IN visible_heads. With the
        -- array inside the per-row probe PostgreSQL re-sorted all exact ids for every head (card 21.76
        -- S30, Demo 1,048 heads: assessments 1,031 -> 280 ms); filtering the heads first probes each once.
        SELECT ${assessment}, false AS __sara_latest ${readKnowledge('assessment').from}
        WHERE ${scope} AND (unit_id,id) IN (SELECT current_unit_id,current_assessment_id FROM visible_heads
          WHERE current_assessment_id = ANY(${exactAssessments}::uuid[]) AND current_unit_id IN (SELECT id FROM units))
      ), sources AS MATERIALIZED (
        SELECT ${project(contextColumns.sources)} ${readKnowledge('source').from} WHERE ${selected}
      ), evidence AS MATERIALIZED (
        SELECT ${project(contextColumns.evidence)} ${readKnowledge('evidence').from} WHERE ${selected}
      ), trash AS MATERIALIZED (
        SELECT unit_id ${readKnowledge('trash').from} WHERE ${selected} AND deleted_at IS NOT NULL
      ), transitions AS (
        SELECT ${project(contextColumns.transitions)} ${readKnowledge('transition').from}
        WHERE ${includeTransitions}::boolean AND tenant_id=${tenantId}::uuid
          AND (unit_id = ANY(ARRAY(SELECT id FROM units)) OR superseding_unit_id = ANY(ARRAY(SELECT id FROM units)))
      ), resolved AS (
        SELECT ref.object_ref_id, ref.object_type, ref.object_id
        FROM (
          SELECT unnest(ARRAY[subject_object_ref_id, primary_scope_object_ref_id]) AS id
          FROM visible_heads
          UNION SELECT subject_object_ref_id FROM units
          UNION SELECT primary_scope_object_ref_id FROM units
          UNION SELECT value_object_ref_id FROM units
          UNION SELECT source_object_ref_id FROM sources
          UNION SELECT evidence_object_ref_id FROM evidence
        ) requested
        CROSS JOIN LATERAL public.atomic_unit_resolve_object_ref_v1(${tenantId}::uuid, requested.id) ref
        WHERE requested.id IS NOT NULL
      )
      ${contextUnion}
      ORDER BY canonical_address_hash ASC NULLS LAST, id ASC NULLS LAST
    `
    const previous = await setPageVisibility(db as any, 'point', false, { tenantId, ids: unitIds })
    let completed = false
    try {
      const { rows } = await statement.execute(db)
      for (const row of rows) {
        const entry: ContextRow = {}
        for (const field of contextColumns[row.section]) entry[field] = row[field]
        result[row.section].push(entry)
      }
      completed = true
      return result
    } finally {
      if (completed) await restoreVisibility(db as any, previous)
      else await restoreVisibility(db as any, previous).catch(() => undefined)
    }
  }
}

export type ContextTransition = import('../../services/atomic-units/SemanticUnitRelationView').SemanticUnitRelationTransitionRecord & {
  id: string
  sequence: string
}

// Bind edges to the exact decoded version. They must never become part of a
// serialized assertion, its hash, or another reader's lookup by bare unit ID.
const edgesByUnit = new WeakMap<object, readonly ContextTransition[]>()
export function bindContextTransitions(unit: object, edges: readonly ContextTransition[]) {
  edgesByUnit.set(unit, edges)
}

export function contextTransitions(units: readonly object[]): ContextTransition[] | undefined {
  const edges = new Map<string, ContextTransition>()
  for (const unit of units) {
    const rows = edgesByUnit.get(unit)
    if (!rows) return undefined
    for (const row of rows) edges.set(row.id, row)
  }
  return [...edges.values()].sort((a,b) => a.unitId.localeCompare(b.unitId) ||
    (a.sequence === b.sequence ? a.id.localeCompare(b.id) : BigInt(a.sequence) > BigInt(b.sequence) ? -1 : 1))
}
