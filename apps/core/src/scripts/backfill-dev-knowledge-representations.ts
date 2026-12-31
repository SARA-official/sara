import { readKnowledge } from '../db/repositories/knowledgeRead'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'
import { getDatabase, suppressDatabaseQueryLog, type Database } from '../config/database'
import { SARA_OWNER_TENANT_ID } from '../config/ownerTenant'
import { keysetPage } from '../db/paging'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantAccessService } from '../services/TenantAccessService'
import { TENANT_WORKSPACE_KEY } from '../services/atomic-units/AtomicUnitStoreDomain'
import { PreparedRetrievalPipelineService } from '../services/prepared-work/PreparedRetrievalPipelineService'

const OWNER_OPERATION_ID = 'owner-representation-generation-fix-20261209'

function counts() {
  return { queued: 0, unchanged: 0, blocked: 0, blocked_by_reason: {} as Record<string, number> }
}

function recordBlocked(result: ReturnType<typeof counts>, reason: string) {
  result.blocked++
  result.blocked_by_reason[reason] = (result.blocked_by_reason[reason] ?? 0) + 1
}

async function enqueue(
  db: Kysely<Database>,
  pipeline: PreparedRetrievalPipelineService,
  result: ReturnType<typeof counts>,
  objectRefId: string,
  operationId?: string,
) {
  const tenantId = SARA_OWNER_TENANT_ID
  try {
    const job = await pipeline.ensureRepresentations({ tenantId, objectRefId, operationId })
    if (!job) {
      recordBlocked(result, operationId ? 'NO_CURRENT_OWNER_HEADS' : 'NO_DEVELOPMENT_UNITS')
      return
    }
    const row = await db.selectFrom('prepared_job').select(['status', 'error_json'])
      .where('tenant_id', '=', tenantId).where('id', '=', job.id).executeTakeFirst()
    switch (row?.status) {
      case 'pending':
      case 'running':
      case 'retry_scheduled':
        result.queued++
        break
      case 'completed':
        result.unchanged++
        break
      case undefined:
        // The ledger can return an existing archived job.
        recordBlocked(result, 'PREPARED_JOB_ARCHIVED')
        break
      default: {
        const message = row.error_json?.message
        const reason = operationId && typeof message === 'string' && /^[A-Z0-9_]+$/.test(message)
          ? message
          : `PREPARED_JOB_${row.status.toUpperCase()}`
        recordBlocked(result, reason)
      }
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message.split(':', 1)[0] : ''
    recordBlocked(result, reason && /^[A-Z0-9_]+$/.test(reason) ? reason : 'ENQUEUE_FAILED')
  }
}

interface OwnerSource {
  object_ref_id: string
  object_type: string
  lineage_hash: string
  source_hash: string
  source_blocked: boolean
  owner_user_id: string | null
  creator_user_id: string | null
}

interface FailedJobs { since: Date; message: string }

async function backfillOwnerHeads(db: Kysely<Database>, pipeline: PreparedRetrievalPipelineService, failed?: FailedJobs) {
  const tenantId = SARA_OWNER_TENANT_ID
  const bySourceType = new Map<string, ReturnType<typeof counts>>()
  const seen = new Set<string>()
  const scan = async (threadOwnerId: string | null) => {
    const candidates = sql<OwnerSource>`(
      SELECT DISTINCT source.id AS object_ref_id, source.object_type,
        encode(lineage.source_hash, 'hex') AS lineage_hash, source.source_hash,
        (source.no_ai_usage OR source.deleted_at IS NOT NULL) AS source_blocked,
        source.owner_user_id, source.creator_user_id
      ${readKnowledge('head').from} AS head
      ${readKnowledge('source').join} AS lineage
        ON lineage.tenant_id = head.tenant_id AND lineage.workspace_key = head.workspace_key
        AND lineage.unit_id = head.current_unit_id
      JOIN public.object_ref AS source
        ON source.tenant_id = lineage.tenant_id AND source.id = lineage.source_object_ref_id
      WHERE head.tenant_id = ${tenantId}::uuid AND head.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
        AND head.exposure_state = 'active' AND head.label_key NOT LIKE 'dev.%'
        ${threadOwnerId ? sql`AND head.label_key = 'sara.chat_note'` : sql`AND head.label_key <> 'sara.chat_note'`}
        AND NOT EXISTS (
          SELECT 1 FROM public.atomic_unit_representation_binding AS binding
          WHERE binding.tenant_id = head.tenant_id AND binding.workspace_key = head.workspace_key
            AND binding.owner_atomic_unit_id = head.current_unit_id AND binding.exposure_state = 'active'
        )
        ${failed ? sql`AND EXISTS (
          SELECT 1 FROM public.prepared_job AS job
          WHERE job.tenant_id = source.tenant_id AND job.object_ref_id = source.id
            AND job.lane = 'prepared.embedding' AND job.status = 'permanent_error'
            AND job.updated_at >= ${failed.since} AND job.error_json->>'message' = ${failed.message}
        )` : sql``}
    )`
    const query = db.selectFrom(candidates.as('candidate')).selectAll()
    let after: string | null = null
    do {
      const page = await keysetPage({ query, key: ['object_ref_id', 'lineage_hash'], after, size: 500 })
      for (const source of page.rows) {
        const key = `${source.object_ref_id}:${source.lineage_hash}`
        if (seen.has(key)) continue
        seen.add(key)

        let result = bySourceType.get(source.object_type)
        if (!result) {
          result = counts()
          bySourceType.set(source.object_type, result)
        }
        const actor = threadOwnerId ?? source.owner_user_id ?? source.creator_user_id
        if (source.source_blocked) {
          recordBlocked(result, 'POLICY_SOURCE_UNAVAILABLE')
        } else if (source.lineage_hash !== source.source_hash) {
          recordBlocked(result, 'STALE_SOURCE_HASH')
        } else if (!actor) {
          recordBlocked(result, 'ATOMIC_REPRESENTATION_ACTOR_UNAVAILABLE')
        } else {
          await runWithDatabaseTenantContext({ tenantId, userId: actor }, () =>
            enqueue(db, pipeline, result, source.object_ref_id, OWNER_OPERATION_ID),
          )
        }
      }
      after = page.next
    } while (after)
  }

  const threadOwners = await db.selectFrom('chat_threads').select('owner_user_id').distinct()
    .where('tenant_id', '=', tenantId).where('is_archived', '=', false).execute()
  for (const { owner_user_id: userId } of threadOwners) {
    // The existing chat-note policy admits only the owning user's non-archived threads.
    await runWithDatabaseTenantContext({ tenantId, userId }, () => scan(userId))
  }
  // A note's source can also support another head. Enqueue it first with the note's owner.
  await scan(null)
  return Object.fromEntries(bySourceType)
}

async function backfill(db: Kysely<Database>, userId: string, failed?: FailedJobs) {
  const tenantId = SARA_OWNER_TENANT_ID
  return runWithDatabaseTenantContext({ tenantId, userId }, async () => {
    const access = await new TenantAccessService({ db }).resolveTenantContextFresh({
      requestedTenantId: tenantId, userId,
    })
    if (access.tenantId !== tenantId || !['admin', 'user'].includes(access.tenantRole)) {
      throw new Error('BACKFILL_WORKSPACE_ACCESS_DENIED')
    }

    const pipeline = new PreparedRetrievalPipelineService(db)
    const ownerBySourceType = await backfillOwnerHeads(db, pipeline, failed)
    // A repair of named failures never widens into the complete development backfill.
    if (failed) return { ...Object.values(ownerBySourceType).reduce((sum, row) => ({ ...sum,
      queued: sum.queued + row.queued, unchanged: sum.unchanged + row.unchanged, blocked: sum.blocked + row.blocked }), counts()),
    owner_by_source_type: ownerBySourceType }
    const sources = db.selectFrom('object_ref as source')
      .select('source.id')
      .where('source.tenant_id', '=', tenantId)
      .where('source.object_type', '=', 'dev_ledger_event')
      .where(sql<boolean>`EXISTS (
        SELECT 1
        ${readKnowledge('source').from} AS lineage
        ${readKnowledge('unit').join} AS unit
          ON unit.tenant_id = lineage.tenant_id AND unit.workspace_key = lineage.workspace_key
          AND unit.id = lineage.unit_id
        WHERE lineage.tenant_id = source.tenant_id AND lineage.workspace_key = ${TENANT_WORKSPACE_KEY}::uuid
          AND lineage.source_object_ref_id = source.id AND unit.label_key LIKE 'dev.%'
          AND NOT EXISTS (
            -- owner_shape_check sets owner_atomic_unit_id only for stored_unit, so this
            -- term changes no row; it lets the probe use the stored-owner partial index
            -- instead of a binding seq scan per dev unit (~20M blocks per page before).
            SELECT 1 FROM public.atomic_unit_representation_binding AS binding
            WHERE binding.tenant_id = unit.tenant_id AND binding.workspace_key = unit.workspace_key
              AND binding.owner_kind = 'stored_unit'
              AND binding.owner_atomic_unit_id = unit.id AND binding.exposure_state = 'active'
          )
      )`)
    const result = counts()
    let after: string | null = null
    do {
      const page = await keysetPage({ query: sources, key: { column: 'id', notNull: true }, after, size: 500 })
      for (const { id } of page.rows) {
        await enqueue(db, pipeline, result, id)
      }
      after = page.next
    } while (after)
    return { ...result, owner_by_source_type: ownerBySourceType }
  })
}

async function main() {
  const expected = process.argv.indexOf('--expected-database')
  const url = new URL(process.env.DATABASE_URL!)
  const target = `${url.hostname}:${url.port || '5432'}${url.pathname}`
  if (expected < 0 || process.argv[expected + 1] !== target) {
    throw new Error('BACKFILL_DATABASE_IDENTITY_MISMATCH')
  }
  const userId = z.string().uuid().parse(process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID)
  const option = (name: string) => process.argv.includes(name) ? process.argv[process.argv.indexOf(name) + 1] : undefined
  const since = option('--failed-since'), message = option('--failed-message')
  if (Boolean(since) !== Boolean(message)) throw new Error('BACKFILL_FAILED_FILTER_INCOMPLETE')
  const failed = since && message
    ? { since: new Date(z.string().datetime({ offset: true }).parse(since)), message } : undefined
  suppressDatabaseQueryLog()
  const db = getDatabase()
  try {
    const identity = await sql<{ database: string }>`SELECT current_database() AS database`.execute(db)
    if (identity.rows[0]?.database !== decodeURIComponent(url.pathname.slice(1))) {
      throw new Error('BACKFILL_DATABASE_IDENTITY_MISMATCH')
    }
    const result = await backfill(db, userId, failed)
    process.stdout.write(`${JSON.stringify(result)}\n`)
    if (result.blocked) process.exitCode = 1
  } finally {
    await db.destroy()
  }
}

if (/backfill-dev-knowledge-representations\.(?:ts|js)$/.test(process.argv[1] ?? '')) {
  main().catch((error: unknown) => {
    const reason = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message) ? error.message : 'UNCLASSIFIED'
    process.stderr.write(`DEV_KNOWLEDGE_REPRESENTATION_BACKFILL_FAILED ${reason}\n`)
    process.exitCode = 1
  })
}
