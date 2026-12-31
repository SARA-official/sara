import { sql, type Kysely, type QueryCreator } from 'kysely'
import type { Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'

const relations = {
  unit: 'atomic_unit',
  head: 'atomic_unit_head',
  assessment: 'atomic_unit_assessment',
  source: 'atomic_unit_derivation_source',
  evidence: 'atomic_unit_evidence',
  operation: 'atomic_unit_materialization_operation',
  link: 'atomic_unit_object_link',
  memory: 'atomic_unit_memory_lineage',
  promotion: 'atomic_unit_memory_promotion_link',
  transition: 'atomic_unit_transition',
  supersession: 'atomic_unit_supersession_note',
  trash: 'atomic_unit_trash',
  population: 'atomic_unit_search_population_v1',
  projection: 'object_projection_unit',
  revision: 'object_wiki_revision',
  ruleNumber: 'chat_fixed_rule_number',
  candidateSource: 'atomic_unit_candidate_source',
  candidateEvidence: 'atomic_unit_candidate_evidence',
} as const

type Relation = typeof relations
type KnowledgeTable = Relation[keyof Relation]

/**
 * Compile the read on the caller's bound connection. Every source is the native
 * invoker-RLS relation, including reads inside writes. Keep it planner-visible:
 * a materialized wrapper would defeat point lookups and change row locking.
 * No grants or row sets live here. Page hints only narrow the DB parent set.
 */
export function readKnowledge<K extends keyof Relation>(kind: K, schema: 'public' | 'local' = 'public') {
  const table = relations[kind]
  const qualified = `public.${table}` as const
  const source = schema === 'public' ? qualified : table
  return {
    select<DB extends Record<Relation[K], unknown>>(db: QueryCreator<DB>) {
      return db.selectFrom(table as Relation[K] & keyof DB & string)
    },
    selectAs<DB extends Record<Relation[K], unknown>, A extends string>(db: QueryCreator<DB>, alias: A) {
      const identifier = table as Relation[K] & keyof DB & string
      return db.selectFrom(`${identifier} as ${alias}` as const)
    },
    // Joins and correlated expression builders retain the surrounding query's types.
    table,
    as: <A extends string>(alias: A) => `${table} as ${alias}` as const,
    get from() { return sql`FROM ${sql.raw(source)}` },
    get join() { return sql`JOIN ${sql.raw(source)}` },
    // Standalone maintenance scripts use node-postgres instead of Kysely.
    qualified,
  }
}

export function knowledgeHistoryTable<T extends KnowledgeTable>(table: T): T {
  const kind = (Object.keys(relations) as (keyof Relation)[]).find(key => relations[key] === table)
  if (!kind) throw new Error('Unknown knowledge relation')
  return readKnowledge(kind).table as T
}

export type VisibilitySettings = { mode: string | null; ids: string | null; edges: string | null; plan_mode?: string }

// The settings only choose a query shape. An ID is never an authorization.
// Capture visibility and, only for the named bundle, the prior plan mode
// in the same statement before changing a borrowed snapshot.
type PageRoots = { tenantId: string; ids: readonly string[] } | { candidates: readonly string[] }

export async function setPageVisibility(db: Kysely<Database>, mode: 'bulk' | 'point' | 'scalar' | 'system_c' | 'today' | 'search',
  nonDevelopment = false, exact?: PageRoots, bundlePlan?: 'force_generic_plan') {
  const roots = exact && 'candidates' in exact
    ? sql`SELECT ${exact.candidates.length ? [...exact.candidates] : null}::uuid[]::text AS ids`
    : exact ? sql`
    SELECT CASE WHEN count(u.qualifiers_json #>> '{fields,issue_id}') > 0
        OR count(u.qualifiers_ciphertext) > 0 OR count(u.value_ciphertext) > 0
        OR bool_or(EXISTS (
          SELECT 1 ${readKnowledge('transition').from} t
          WHERE t.tenant_id=u.tenant_id AND t.workspace_key=u.workspace_key AND t.unit_id=u.id
            AND (t.contradiction_group_id IS NOT NULL OR (t.superseding_unit_id IS NOT NULL AND t.superseding_unit_id <> u.id)
              OR (t.prior_head_unit_id IS NOT NULL AND t.prior_head_unit_id <> u.id)
              OR (t.new_head_unit_id IS NOT NULL AND t.new_head_unit_id <> u.id))
        ))
      THEN NULL ELSE coalesce(array_agg(u.id), '{}'::uuid[])::text END AS ids
    ${readKnowledge('unit').from} u
    WHERE u.tenant_id = ${exact.tenantId}::uuid AND u.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
      AND u.id = ANY(${exact.ids}::uuid[])` : sql`SELECT NULL::text AS ids`
  // The parent lookup and the independent reference block are separate choices.
  const pointParents = mode === 'system_c' || mode === 'today'
  const parentMode = pointParents ? 'point' : mode === 'search' ? 'bulk' : mode
  const selectedMode = exact ? sql`'point'` : sql`${parentMode}`
  const scope = pointParents || mode === 'search' ? sql`${mode}` : nonDevelopment ? sql`'non_dev'` : sql`''`
  return (await sql<VisibilitySettings>`${exact && 'tenantId' in exact ? sql`/* named_plan:knowledge_id_roots_v1 */` : sql``}
    WITH prior AS MATERIALIZED (
      SELECT current_setting('app.atomic_unit_visibility_mode', true) AS mode,
        current_setting('app.knowledge_candidate_ids', true) AS ids,
        current_setting('app.knowledge_edge_scope', true) AS edges
        ${bundlePlan ? sql`, current_setting('plan_cache_mode') AS plan_mode` : sql``}
    ), roots AS MATERIALIZED (${roots})
    SELECT prior.*, set_config('app.atomic_unit_visibility_mode', ${selectedMode}, true) AS applied_mode,
      set_config('app.knowledge_candidate_ids', coalesce(roots.ids,''), true) AS applied_ids,
      set_config('app.knowledge_edge_scope', ${scope}, true) AS applied_scope
      ${bundlePlan ? sql`, set_config('plan_cache_mode', ${bundlePlan}, true)` : sql``}
    FROM prior CROSS JOIN roots`.execute(db)).rows[0]!
}

export async function restoreVisibility(db: Kysely<Database>, previous: VisibilitySettings) {
  await sql`SELECT set_config('app.atomic_unit_visibility_mode', ${previous.mode ?? ''}, true),
    set_config('app.knowledge_candidate_ids', ${previous.ids ?? ''}, true),
    set_config('app.knowledge_edge_scope', ${previous.edges ?? ''}, true)
    ${previous.plan_mode ? sql`, set_config('plan_cache_mode', ${previous.plan_mode}, true)` : sql``}`.execute(db)
}

async function withVisibility<T>(db: Kysely<Database>, mode: 'point' | 'today' | 'system_c', execute: () => Promise<T>, nonDevelopment = false, bundlePlan?: 'force_generic_plan', exact?: PageRoots): Promise<T> {
  const previous = await setPageVisibility(db, mode, nonDevelopment, exact, bundlePlan)
  let completed = false
  try {
    const result = await execute()
    completed = true
    return result
  } finally {
    // An aborted transaction rejects SET too. Preserve the original database error.
    if (completed) await restoreVisibility(db, previous)
    else await restoreVisibility(db, previous).catch(() => undefined)
  }
}

export function withPointVisibility<T>(db: Kysely<Database>, execute: () => Promise<T>, nonDevelopment = false, bundlePlan?: 'force_generic_plan', exact?: PageRoots) {
  return withVisibility(db, 'point', execute, nonDevelopment, bundlePlan, exact)
}

/**
 * The point branch of the parent policy: each linked row asks for its own unit instead of first
 * collecting every visible unit of the workspace. The same rows are admitted. Only for reads that
 * start from a few indexed subjects. Candidate ids and edge scope of the caller stay as they are.
 */
export function withPointParents<T>(db: Kysely<Database>, execute: (reader: Kysely<Database>) => Promise<T>): Promise<T> {
  const read = async (trx: Kysely<Database>) => {
    const previous = (await sql<{ mode: string | null }>`
      WITH prior AS MATERIALIZED (SELECT current_setting('app.atomic_unit_visibility_mode', true) AS mode)
      SELECT mode, set_config('app.atomic_unit_visibility_mode', 'point', true) AS applied FROM prior`
      .execute(trx)).rows[0]?.mode
    const restore = () => sql`SELECT set_config('app.atomic_unit_visibility_mode', ${previous ?? ''}, true)`.execute(trx)
    let result: T
    try {
      result = await execute(trx)
    } catch (error) {
      // An aborted transaction rejects SET too. Preserve the original database error.
      await restore().catch(() => undefined)
      throw error
    }
    await restore()
    return result
  }
  return db.isTransaction ? withRelationRead(db, () => read(db)) : db.transaction().execute(read)
}

// Relation lists and their links borrow the same transaction settings. Restore them before
// the next reader captures its prior mode, including when the preceding read failed.
const turns = new WeakMap<Kysely<Database>, Promise<unknown>>()

export function withRelationRead<T>(db: Kysely<Database>, read: () => Promise<T>): Promise<T> {
  if (!db.isTransaction) return read()
  const turn = (turns.get(db) ?? Promise.resolve()).then(read)
  turns.set(db, turn.catch(() => undefined))
  return turn
}

export function withKnowledgeReadMode<T>(db: Kysely<Database>, mode: 'today' | 'system_c' | 'point',
  execute: (reader: Kysely<Database>) => Promise<T>): Promise<T> {
  const read = (trx: Kysely<Database>) => withVisibility(trx, mode, () => execute(trx))
  return db.isTransaction ? read(db) : db.transaction().execute(read)
}
