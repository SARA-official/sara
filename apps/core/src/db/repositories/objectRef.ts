import { sql, type InsertObject, type Kysely, type QueryExecutorProvider, type RawBuilder } from 'kysely'
import type { Database, ObjectRefEnrichmentState } from '../../config/database'
import type { RegisterObjectRefInput } from '../../services/prepared-metadata/types'
import { resolveTenantConnection } from '../connection'
import { keysetPage } from '../paging'

/** The one check for a task that is closed to AI, or whose reference was withdrawn. Every way SARA reads tasks uses it:
 * lists, counts, searches and details. The user's own screens do not. */
export function taskOpenToAi(alias: string) {
  return sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref source WHERE source.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
    AND source.object_type = 'task' AND source.object_id = ${sql.ref(`${alias}.id`)} AND (source.no_ai_usage OR source.deleted_at IS NOT NULL))`
}

/** The same check for tasks a service without a database of its own has already read. */
export async function findTasksClosedToAi(db: Kysely<Database>, tenantId: string, taskIds: readonly string[]): Promise<Set<string>> {
  if (!taskIds.length) return new Set()
  const { rows } = await sql<{ id: string }>`SELECT task.id FROM public.task WHERE task.tenant_id = ${tenantId}::uuid
    AND task.id = ANY(${[...new Set(taskIds)]}::uuid[]) AND NOT ${taskOpenToAi('task')}`.execute(db)
  return new Set(rows.map(row => row.id))
}

/** How many tasks of the whole workspace are closed to AI. Never under the filters of a read: under a search word the
 * number would tell what a closed task contains. */
export async function countTasksClosedToAi(db: Kysely<Database>, tenantId: string): Promise<number> {
  const { rows } = await sql<{ closed: string }>`SELECT count(*) AS closed FROM public.object_ref source
    JOIN public.task ON task.id = source.object_id AND task.tenant_id = source.tenant_id AND task.deleted_at IS NULL
    WHERE source.tenant_id = ${tenantId}::uuid AND source.object_type = 'task' AND source.no_ai_usage`.execute(db)
  return Number(rows[0]?.closed ?? 0)
}

export const tasksClosedToAiNote = (closed: number) => closed === 0 ? [] : [
  `${closed} ${closed === 1 ? 'task' : 'tasks'} of this workspace, open or done, ${closed === 1 ? 'is' : 'are'} closed to AI and in no list, count or search here. Tell the user this number with the list. Titles and content cannot be read.`,
]

/** An unregistered workspace object keeps its row visibility; a registered denial takes precedence. */
export function workspaceObjectAiVisibility(
  objectType: 'task' | 'initiative' | 'calendar_event', alias: 't' | 'i' | 'ce', actorId: string,
) {
  return sql<boolean>`NOT EXISTS (SELECT 1 FROM public.object_ref source
    WHERE source.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
      AND source.object_type = ${objectType}
      AND source.object_id = ${sql.ref(`${alias}.id`)}
      AND (source.no_ai_usage OR source.deleted_at IS NOT NULL OR
        (source.visibility_scope <> 'tenant' AND source.owner_user_id IS DISTINCT FROM ${actorId}::uuid)))`
}

/** Preserve the caller's connection and its transaction for run admission. */
export function findRunSourceVisibility(db: Kysely<Database>, tenantId: string, runId: string) {
  return db.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['no_ai_usage', 'deleted_at', 'visibility_scope'])
    .where('object_type', '=', 'chat_run').where('object_id', '=', runId).executeTakeFirst()
}

export function findWithheldKnowledgeSources(
  db: Kysely<Database>, tenantId: string, scope: { threadId?: string | null; turnId?: string | null; sourceMessageId?: string | null; userId: string }, role: string,
) {
  return sql<{ withheld: boolean }>`SELECT EXISTS (SELECT 1 FROM object_ref ref
    WHERE ref.tenant_id=${tenantId}::uuid
      AND ((ref.object_type='chat_thread' AND ref.object_id=${scope.threadId}::uuid)
        OR (ref.object_type='chat_turn' AND ref.object_id=${scope.turnId}::uuid)
        OR (ref.object_type='chat_message' AND ref.object_id=${scope.sourceMessageId}::uuid))
      AND (ref.no_ai_usage OR ref.deleted_at IS NOT NULL OR
        (ref.object_type='chat_message' AND ${role}='user' AND
          (ref.source_kind<>'user_created' OR ref.creator_user_id IS DISTINCT FROM ${scope.userId}::uuid)))) AS withheld`.execute(db)
}

function objectRefInsertValues(
  input: RegisterObjectRefInput,
  sourceHash: string,
  noAiUsage: boolean,
) {
  const enrichmentState: ObjectRefEnrichmentState = noAiUsage ? 'blocked_by_policy' : 'pending'
  return {
    tenant_id: input.tenantId,
    workspace_id: input.workspaceId ?? null,
    object_type: input.objectType,
    object_id: input.objectId,
    source_kind: input.sourceKind ?? 'unknown',
    source_provider: input.sourceProvider ?? null,
    source_external_id: input.sourceExternalId ?? null,
    source_account_id: input.sourceAccountId ?? null,
    owner_user_id: input.ownerUserId ?? null,
    creator_user_id: input.creatorUserId ?? null,
    active_hat_id: input.activeHatId ?? null,
    source_hash: sourceHash,
    source_version: 1,
    visibility_scope: input.visibilityScope ?? 'tenant',
    privacy_flags: sql<Record<string, unknown>>`${JSON.stringify(input.privacyFlags ?? {})}::jsonb`,
    no_ai_usage: noAiUsage,
    ai_enrichment_state: enrichmentState,
    enrichment_error: null,
  } satisfies InsertObject<Database, 'object_ref'>
}

/** Preserve the caller's connection and existing registration conflict behavior. */
export function upsertObjectRef(
  db: Kysely<Database>,
  input: RegisterObjectRefInput,
  sourceHash: string,
  effectiveNoAiUsage: boolean,
) {
  const values = objectRefInsertValues(input, sourceHash, effectiveNoAiUsage)
  return db
    .insertInto('object_ref')
    .values(values)
    .onConflict((oc) =>
      oc.columns(['tenant_id', 'object_type', 'object_id']).doUpdateSet({
        workspace_id: values.workspace_id,
        source_kind: values.source_kind,
        source_provider: values.source_provider,
        source_external_id: values.source_external_id,
        source_account_id: values.source_account_id,
        owner_user_id: values.owner_user_id,
        creator_user_id: values.creator_user_id,
        active_hat_id: values.active_hat_id,
        source_hash: sourceHash,
        source_version: sql<number>`CASE WHEN object_ref.source_hash IS DISTINCT FROM ${sourceHash} THEN object_ref.source_version + 1 ELSE object_ref.source_version END`,
        visibility_scope: values.visibility_scope,
        privacy_flags: values.privacy_flags,
        no_ai_usage: effectiveNoAiUsage,
        ai_enrichment_state: effectiveNoAiUsage
          ? 'blocked_by_policy'
          : sql<ObjectRefEnrichmentState>`CASE WHEN object_ref.source_hash IS DISTINCT FROM ${sourceHash} THEN 'stale' ELSE object_ref.ai_enrichment_state END`,
        enrichment_error: null,
        updated_at: new Date(),
      }).where(sql<boolean>`(
        object_ref.workspace_id IS DISTINCT FROM EXCLUDED.workspace_id
        OR object_ref.source_kind IS DISTINCT FROM EXCLUDED.source_kind
        OR object_ref.source_provider IS DISTINCT FROM EXCLUDED.source_provider
        OR object_ref.source_external_id IS DISTINCT FROM EXCLUDED.source_external_id
        OR object_ref.source_account_id IS DISTINCT FROM EXCLUDED.source_account_id
        OR object_ref.owner_user_id IS DISTINCT FROM EXCLUDED.owner_user_id
        OR object_ref.creator_user_id IS DISTINCT FROM EXCLUDED.creator_user_id
        OR object_ref.active_hat_id IS DISTINCT FROM EXCLUDED.active_hat_id
        OR object_ref.source_hash IS DISTINCT FROM EXCLUDED.source_hash
        OR object_ref.visibility_scope IS DISTINCT FROM EXCLUDED.visibility_scope
        OR object_ref.privacy_flags IS DISTINCT FROM EXCLUDED.privacy_flags
        OR object_ref.no_ai_usage IS DISTINCT FROM EXCLUDED.no_ai_usage
        OR object_ref.enrichment_error IS NOT NULL
        OR (EXCLUDED.no_ai_usage AND object_ref.ai_enrichment_state IS DISTINCT FROM 'blocked_by_policy')
      )`)
    )
    .modifyEnd(sql`/* repo:object_ref.upsert_object_ref */`)
    .execute()
}

/** Insert a reference without changing an existing registration. */
export function insertObjectRefIfMissing(
  db: Kysely<Database>,
  input: RegisterObjectRefInput,
  sourceHash: string,
) {
  return db
    .insertInto('object_ref')
    .values(objectRefInsertValues(input, sourceHash, input.noAiUsage ?? false))
    .onConflict((oc) => oc.columns(['tenant_id', 'object_type', 'object_id']).doNothing())
    .returning('id')
    .modifyEnd(sql`/* repo:object_ref.insert_object_ref_if_missing */`)
    .executeTakeFirst()
}

/** Resolve an existing source identity without changing its admission policy. */
export function findObjectRefId(
  db: Kysely<Database>, tenantId: string, objectType: string, objectId: string,
) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref')
    .where('tenant_id', '=', tenantId)
    .select('id')
    .where('object_type', '=', objectType)
    .where('object_id', '=', objectId)
    .executeTakeFirst()
}

/** Single-row source and policy reads retain the caller's transaction when present. */
export function findVisibleObjectRefIdentity(db: Kysely<Database>, tenantId: string, objectType: string, objectId: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['id', 'object_type', 'object_id']).where('object_type', '=', objectType)
    .where('object_id', '=', objectId).where('deleted_at', 'is', null)
    .where('no_ai_usage', '=', false).executeTakeFirst()
}

export function findObjectRefDetail(db: Kysely<Database>, tenantId: string, id: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .selectAll().where('id', '=', id).executeTakeFirst()
}

export function findObjectRefPolicy(db: Kysely<Database>, tenantId: string, id: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['source_version', 'source_hash', 'deleted_at', 'no_ai_usage'])
    .where('id', '=', id).executeTakeFirst()
}

export function findObjectRefFenceByObjectId(db: Kysely<Database>, tenantId: string, objectId: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['id', 'source_version', 'updated_at', 'deleted_at', 'no_ai_usage'])
    .where('object_id', '=', objectId).executeTakeFirst()
}

export function findObjectRefFenceByIdentity(db: Kysely<Database>, tenantId: string, objectType: string, objectId: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['source_version', 'updated_at', 'deleted_at', 'no_ai_usage'])
    .where('object_type', '=', objectType).where('object_id', '=', objectId).executeTakeFirst()
}

export function findVisibleObjectRefVersion(db: Kysely<Database>, tenantId: string, objectType: string, objectId: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['id', 'source_hash', 'source_version']).where('object_type', '=', objectType)
    .where('object_id', '=', objectId).where('deleted_at', 'is', null)
    .where('no_ai_usage', '=', false).executeTakeFirst()
}

export function findObjectRefVisibility(db: Kysely<Database>, tenantId: string, objectType: string, objectId: string) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  return connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['no_ai_usage', 'deleted_at']).where('object_type', '=', objectType)
    .where('object_id', '=', objectId).executeTakeFirst()
}

/** Page references for a bounded asset/version identity set. */
export function pageAssetObjectRefs(db: Kysely<Database>, tenantId: string, assetId: string, versionId: string, after: string | null) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const query = connection.selectFrom('object_ref').where('tenant_id', '=', tenantId).selectAll()
    .where(eb => eb.or([
      eb.and([eb('object_type', '=', 'asset'), eb('object_id', '=', assetId)]),
      eb.and([eb('object_type', '=', 'asset_version'), eb('object_id', '=', versionId)]),
    ]))
  return keysetPage({ query, key: 'id', after })
}

/** Page visible references for the physical document pages in a prepared asset. */
export function pageVisibleDocumentPageRefs(db: Kysely<Database>, tenantId: string, objectIds: string[], after: string | null) {
  const connection = db.isTransaction ? db : resolveTenantConnection(tenantId)
  const query = connection.selectFrom('object_ref').where('tenant_id', '=', tenantId)
    .select(['id', 'object_id']).where('object_type', '=', 'prepared_document_page')
    .where('object_id', 'in', objectIds).where('deleted_at', 'is', null)
    .where('no_ai_usage', '=', false)
  return keysetPage({ query, key: 'id', after })
}

export function countActiveTaskRefsByBoard(
  db: Kysely<Database>,
  tenantId: string,
  boardIds?: readonly string[],
  openToAi = false
) {
  let query = db
    .selectFrom('board_membership as membership')
    .innerJoin('object_ref as ref', (join) =>
      join
        .onRef('ref.id', '=', 'membership.object_ref_id')
        .onRef('ref.tenant_id', '=', 'membership.tenant_id')
    )
    .innerJoin('task', (join) =>
      join.onRef('task.id', '=', 'ref.object_id').onRef('task.tenant_id', '=', 'ref.tenant_id')
    )
    .select(['membership.board_id', (eb) => eb.fn.count<string>('membership.id').as('count')])
    .where('membership.tenant_id', '=', tenantId)
    .where('membership.is_active', '=', true)
    .where('ref.object_type', '=', 'task')
    .where('ref.deleted_at', 'is', null)
    .where('task.deleted_at', 'is', null)
    .groupBy('membership.board_id')
    .modifyEnd(sql`/* repo:object_ref.count_active_task_refs_by_board */`)
  if (boardIds) query = query.where('membership.board_id', '=', sql<string>`any(${boardIds}::uuid[])`)
  if (openToAi) query = query.where(taskOpenToAi('task'))
  return query.execute()
}

export function countActiveCustomRecordRefsByBoard(
  db: Kysely<Database>,
  tenantId: string,
  boardIds?: readonly string[]
) {
  let query = db
    .selectFrom('task_board as board')
    .innerJoin('entity_type_definition as entity', (join) =>
      join
        .onRef('entity.id', '=', 'board.primary_entity_type_id')
        .onRef('entity.tenant_id', '=', 'board.tenant_id')
    )
    .select('board.id as board_id')
    .select((eb) =>
      eb.selectFrom('board_membership as membership')
        .innerJoin('object_ref as ref', 'ref.id', 'membership.object_ref_id')
        .innerJoin('custom_entity_record as record', 'record.id', 'ref.object_id')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .whereRef('membership.board_id', '=', 'board.id')
        .whereRef('membership.tenant_id', '=', 'board.tenant_id')
        .where('membership.is_active', '=', true)
        .whereRef('ref.tenant_id', '=', 'board.tenant_id')
        .whereRef('ref.entity_type_definition_id', '=', 'entity.id')
        .where('ref.object_type', '=', 'custom_entity_record')
        .where('ref.deleted_at', 'is', null)
        .whereRef('record.tenant_id', '=', 'board.tenant_id')
        .whereRef('record.entity_type_id', '=', 'entity.id')
        .where('record.archived_at', 'is', null)
        .as('count')
    )
    .where('board.tenant_id', '=', tenantId)
    .where('entity.entity_kind', '=', 'custom')
    .where('entity.backing_type', '=', 'generic_record')
    .where('entity.status', '=', 'active')
    .where('entity.archived_at', 'is', null)
    .modifyEnd(sql`/* repo:object_ref.count_active_custom_record_refs_by_board */`)
  if (boardIds) query = query.where('board.id', '=', sql<string>`any(${boardIds}::uuid[])`)
  return query.execute()
}

export function readTestObjectMarkers(db: QueryExecutorProvider, tenantId: string, refs: readonly string[]) {
  return sql<{ object_ref: string; reason: string }>`/* repo:object_ref.read_test_object_markers */
    WITH scope AS NOT MATERIALIZED (SELECT ${tenantId}::uuid AS tenant_id, ${refs}::text[] AS refs),
    requested AS (
      SELECT ref, split_part(ref, ':', 1) AS kind,
        CASE WHEN split_part(ref, ':', 2) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN split_part(ref, ':', 2)::uuid END AS object_id,
        CASE WHEN split_part(ref, ':', 3) ~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
          THEN split_part(ref, ':', 3)::uuid END AS board_object_ref_id
      FROM scope, unnest(scope.refs) AS requested_ref(ref)
    ), test_boards AS MATERIALIZED (
      SELECT board.id, board.name, coalesce(marker.reason, 'TEST prefix (10.78 K4 / 5.64)') AS reason
      FROM scope JOIN public.task_board board ON board.tenant_id=scope.tenant_id
      LEFT JOIN public.test_object_marker marker ON marker.tenant_id=scope.tenant_id AND marker.object_ref='board:'||board.id::text
      WHERE left(board.name,5)='TEST ' OR marker.object_ref IS NOT NULL
    ), board_links AS (
      SELECT requested.ref, board.id, board.name, board.reason
      FROM scope JOIN requested ON requested.kind='task'
      JOIN public.task task ON task.tenant_id=scope.tenant_id AND task.id=requested.object_id
      JOIN test_boards board ON board.id=task.board_id
      UNION ALL
      SELECT requested.ref, board.id, board.name, board.reason
      FROM scope JOIN requested ON requested.kind<>'board_record'
      JOIN public.object_ref object ON object.tenant_id=scope.tenant_id
        AND object.object_type=requested.kind AND object.object_id=requested.object_id
      JOIN public.board_membership membership ON membership.tenant_id=scope.tenant_id
        AND membership.object_ref_id=object.id AND membership.is_active AND membership.resolved_effect='include'
      JOIN test_boards board ON board.id=membership.board_id
      UNION ALL
      SELECT requested.ref, board.id, board.name, board.reason
      FROM scope JOIN requested ON requested.kind='board_record'
      JOIN public.board_membership membership ON membership.tenant_id=scope.tenant_id
        AND membership.board_id=requested.object_id AND membership.object_ref_id=requested.board_object_ref_id
        AND membership.is_active AND membership.resolved_effect='include'
      JOIN test_boards board ON board.id=membership.board_id
    ), markers AS (
      SELECT marker.object_ref, marker.reason, 0 AS priority
      FROM scope JOIN public.test_object_marker marker ON marker.tenant_id=scope.tenant_id AND marker.object_ref=ANY(scope.refs)
      UNION ALL
      SELECT links.ref, 'Board "'||links.name||'": '||links.reason, 1 FROM board_links links
    )
    SELECT DISTINCT ON (object_ref) object_ref, reason FROM markers ORDER BY object_ref, priority, reason`.execute(db)
}

export function readPreparedSourceFamilyQueue(db: Kysely<Database>, input: {
  tenantIds?: readonly string[] | null
  lanes?: readonly string[] | null
  now: Date
  limit: number
  sourceFamilyQueue: RawBuilder<{ id: string; tenant_id: string; family_position: string }> | null
  discoveryPriority: RawBuilder<string>
  eligibility: RawBuilder<boolean>
}) {
  const { discoveryPriority, now } = input
  let eligible = db
    .selectFrom('prepared_job as job')
    .innerJoin('prepared_object_requirement as requirement', (join) =>
      join
        .onRef('requirement.tenant_id', '=', 'job.tenant_id')
        .onRef('requirement.id', '=', 'job.requirement_id')
    )
    .innerJoin('object_ref as object_ref', (join) =>
      join
        .onRef('object_ref.tenant_id', '=', 'job.tenant_id')
        .onRef('object_ref.id', '=', 'job.object_ref_id')
    )
    .select([
      'job.id',
      'job.tenant_id',
      'job.object_ref_id',
      'job.lane',
      'job.priority_class',
      'job.run_after',
      'job.created_at',
      'job.lane_registry_hash',
      'object_ref.object_type',
      'requirement.requirement_key',
      'requirement.lane_variant',
    ])
    // Already required by the inner requirement join; stated explicitly for the due-lane partial index.
    .where('job.requirement_id', 'is not', null)
    .where('job.status', 'in', ['pending', 'retry_scheduled'])
    .where('job.run_after', '<=', now)
    .where(input.eligibility)
  if (input.tenantIds?.length) eligible = eligible.where('job.tenant_id', 'in', input.tenantIds)
  if (input.lanes?.length) eligible = eligible.where('job.lane', 'in', [...input.lanes])

  return db
    .with((cte) => cte('discovery_eligible').materialized(), () => eligible)
    .with(
      (cte) => cte('source_family_queue').materialized(),
      () => sql<{ id: string; tenant_id: string; family_position: string }>`(${
        input.sourceFamilyQueue ??
        sql`SELECT NULL::uuid AS id,NULL::uuid AS tenant_id,NULL::bigint AS family_position WHERE FALSE`
      })`
    )
    .selectFrom('discovery_eligible as job')
    .leftJoin('source_family_queue', 'source_family_queue.id', 'job.id')
    .select([
      'job.id',
      'job.tenant_id',
      'job.object_ref_id',
      'job.lane',
      'job.requirement_key',
      'job.lane_variant',
    ])
    .select(discoveryPriority.as('discovery_priority'))
    .select(
      sql<number>`ROW_NUMBER() OVER (
        PARTITION BY job.lane
        ORDER BY ${discoveryPriority},
          source_family_queue.family_position ASC NULLS LAST,
          job.run_after,job.created_at,job.id
      )`.as('lane_round')
    )
    // Every lane offers its admission head before another lane's second row. Keep
    // rounds continuous across priorities: aged retrieval must not hide a native
    // source head, and younger priorities must not jump an older head in their lane.
    .orderBy('lane_round', 'asc')
    .orderBy('discovery_priority', 'asc')
    .orderBy('job.lane', 'asc')
    .orderBy('job.run_after', 'asc')
    .orderBy('job.created_at', 'asc')
    .orderBy('job.id', 'asc')
    .limit(input.limit)
    .modifyEnd(sql`/* named_plan:prepared_source_family_queue_v1 */`)
    .execute()
}

export function readSummaryObjectRefIdentities(db: Kysely<Database>, tenantId: string, refs: readonly string[]) {
  return db.selectFrom('object_ref')
    .select(['id', 'object_type', 'object_id', 'updated_at'])
    .where('tenant_id', '=', tenantId)
    .where((eb) => eb.or(refs.map((ref) => {
      const separator = ref.indexOf(':')
      return eb.and([
        eb('object_type', '=', ref.slice(0, separator)),
        eb('object_id', '=', ref.slice(separator + 1)),
      ])
    })))
    .modifyEnd(sql`/* repo:object_ref.read_summary_identities */`)
    .execute()
}

export function findSummaryObjectRefIdentity(db: Kysely<Database>, tenantId: string, objectType: string, objectId: string) {
  return db.selectFrom('object_ref')
    .select(['id', 'updated_at'])
    .where('tenant_id', '=', tenantId)
    .where('object_type', '=', objectType)
    .where('object_id', '=', objectId)
    .modifyEnd(sql`/* repo:object_ref.find_summary_identity */`)
    .executeTakeFirst()
}

/** For a condition that means the reference of a record whatever its type. No index starts with the record id, so the
 * types in use are named (skip scan, one probe per type) and the unique index is asked per type and id:
 * `object_type = ANY(${...})`. The same rows as without the condition. */
export const everyObjectType = (tenantId: string) => sql`ARRAY(WITH RECURSIVE kinds(kind) AS (
  (SELECT object_type FROM public.object_ref WHERE tenant_id=${tenantId}::uuid ORDER BY object_type LIMIT 1)
  UNION ALL SELECT (SELECT object_type FROM public.object_ref WHERE tenant_id=${tenantId}::uuid AND object_type > kinds.kind
    ORDER BY object_type LIMIT 1) FROM kinds WHERE kind IS NOT NULL) SELECT kind FROM kinds WHERE kind IS NOT NULL)`
