import {
  inspectionCacheReadable,
  inspectionChatOpened,
  inspectionChatSources,
  memoryInspectionContactMatches,
  memoryInspectionSubjects,
} from '../../db/repositories/atomicUnitInspectionSelectors'
import { sql, type Kysely } from 'kysely'
import { withoutDatabaseConnectionScope } from '../../config/database-connection-scope'

import { OBJECT_WIKI_OBJECT_TYPES } from '@sara/contracts'

import { mailboxReadSourcePredicate } from '../MailboxReadAccess'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { getDatabase, type Database } from '../../config/database'
import type { AtomicContextResponse, AtomicContextResponseV2 } from './AtomicContextService'
import { getAtomicUnitProductionRuntime } from './AtomicUnitProductionRuntime'
import {
  AtomicEvidenceProvenanceSchema,
  ObjectTypeSchema,
  type AtomicEvidenceProvenance,
} from './AtomicUnitTypes'

/**
 * Read-only inspection over the Atomic Unit store for the Settings "Memory" surface
 * (decided 2026-09-02: browse units and preview wiki pages per object type).
 *
 * Listing reads only unencrypted metadata columns (`label_key`, `unit_type`, `observed_at`,
 * counts) plus plain display columns of the subject tables; unit VALUES are never read here.
 * They come exclusively through the AU4 atomic-context read capability (`readObjectUnits`),
 * which owns decryption, policy filtering, and the rollout fence -- the same path the object
 * wiki assembler and the raw-units panel use.
 */
export const MEMORY_INSPECTION_OBJECT_TYPES = [
  'user',
  'tenant',
  'contact',
  'company',
  'initiative',
  'chat_thread',
  'email_thread',
] as const

export type MemoryInspectionObjectType = (typeof MEMORY_INSPECTION_OBJECT_TYPES)[number]

/**
 * Mirror of `OBJECT_WIKI_EXCLUDED_LABELS` in
 * `services/semantic-memory/wiki/ObjectWikiProjectionContracts.ts`. Duplicated as exact ids on
 * purpose: this module is not on the frozen semantic-memory consumer allowlist
 * (`SemanticMemoryF0Architecture.test.ts`), and the wiki contracts file itself argues for exact-id
 * duplication over a new boundary crossing for a two-line policy. A drift guard in
 * `AtomicUnitMemoryInspectionService.test.ts` (tests are exempt from the allowlist) fails the
 * build if the canonical list changes.
 */
export const MEMORY_INSPECTION_WIKI_EXCLUDED_LABELS = Object.freeze([
  'chat.current_goal',
  'chat.pending_action',
] as const)

const WIKI_EXCLUDED_LABEL_SET: ReadonlySet<string> = new Set(MEMORY_INSPECTION_WIKI_EXCLUDED_LABELS)

const WIKI_AVAILABLE_TYPES: ReadonlySet<string> = new Set(OBJECT_WIKI_OBJECT_TYPES)

const readableMemoryObjectRef = sql<boolean>`NOT o.no_ai_usage AND o.visibility_scope IN ('tenant','scope')`

/** Inspection includes dependents of trashed contacts, while retaining source authority. */
const readableMemoryContactSource = sql<boolean>`EXISTS (SELECT 1 FROM public.contact contact_source
  WHERE contact_source.tenant_id=o.tenant_id AND contact_source.id=o.object_id
    AND ${connectorContactAiVisibilityPredicate({
      tenantIdColumn: 'contact_source.tenant_id', contactIdColumn: 'contact_source.id',
    })})`

function readableMemorySubject(userId: string) {
  return sql<boolean>`${readableMemoryObjectRef}
    AND (o.object_type<>'user' OR o.object_id=${userId}::uuid)
    AND (o.object_type<>'contact' OR ${readableMemoryContactSource})
    AND (o.object_type<>'chat_thread' OR EXISTS (SELECT 1 FROM public.chat_threads thread
      WHERE thread.tenant_id=o.tenant_id AND thread.id=o.object_id
        AND thread.owner_user_id=${userId}::uuid AND thread.visibility='private'))
    AND (o.object_type<>'email_thread' OR EXISTS (SELECT 1 FROM public.email_thread mail
      WHERE mail.tenant_id=o.tenant_id AND mail.id=o.object_id
        AND ${mailboxReadSourcePredicate({tenantId:'mail.tenant_id',ownerUserId:'mail.user_id',sourceAccountId:'mail.source_account_id'}, userId)}))`
}

/** Expand the small active-head set before the equality join to object_ref. */

// Route factories may construct multiple service instances. Coalesce before acquiring a pool slot.
const overviewFlights = new Map<string, Promise<readonly MemoryInspectionOverviewRow[]>>()
const objectFlights = new Map<string, Promise<readonly MemoryInspectionObjectRow[]>>()

export interface MemoryInspectionOverviewRow {
  readonly object_type: MemoryInspectionObjectType
  readonly object_count: number
  readonly unit_count: number
  readonly latest_observed_at: string | null
  readonly wiki_available: boolean
}

export interface MemoryInspectionOverviewSnapshot {
  readonly object_types: readonly MemoryInspectionOverviewRow[]
  readonly stale: boolean
  readonly computed_at: string | null
}

function emptyMemoryOverview(): readonly MemoryInspectionOverviewRow[] {
  return MEMORY_INSPECTION_OBJECT_TYPES.map((object_type) => ({
    object_type,
    object_count: 0,
    unit_count: 0,
    latest_observed_at: null,
    wiki_available: WIKI_AVAILABLE_TYPES.has(object_type),
  }))
}

export interface MemoryInspectionObjectRow {
  readonly object_type: MemoryInspectionObjectType
  readonly object_id: string
  readonly object_ref_id: string
  readonly display_name: string
  readonly unit_count: number
  readonly latest_observed_at: string
  readonly label_keys: readonly string[]
}

export interface MemoryInspectionObjectPage {
  readonly total: number
  readonly limit: number
  readonly offset: number
  readonly objects: readonly MemoryInspectionObjectRow[]
}

export interface MemoryInspectionObjectSnapshot extends MemoryInspectionObjectPage {
  readonly stale: boolean
  readonly computed_at: string | null
}

export interface MemoryInspectionUnit {
  readonly kind: string
  readonly provenance: MemoryInspectionProvenance
  readonly unit_id: string
  readonly unit_type: string
  readonly label_key: string
  readonly value_type: string
  readonly value: unknown
  readonly qualifiers: unknown
  readonly subject_assignment?: {
    readonly at: string
    readonly origin: 'chat' | 'relink' | 'merge'
  }
  readonly observed_at: string
  readonly valid_from: string | null
  readonly valid_until: string | null
  readonly head_version: number
  readonly head_updated_at: string
  readonly exposure_state: 'active' | 'contested'
  readonly contested: boolean
  readonly contradiction_group_id: string | null
  readonly support_state: string
  readonly confirmation_state: string
  readonly origin_kind: string
  readonly origin_ref: string
  readonly sources: ReadonlyArray<{
    readonly object_type: string
    readonly object_id: string
    readonly role: string
    readonly observed_at: string
  }>
  readonly evidence: ReadonlyArray<{
    readonly provenance?: AtomicEvidenceProvenance
    readonly object_type: string
    readonly object_id: string
    readonly locator_type: string
    readonly trust_tier: string
    readonly observed_at: string
  }>
  /** True when the object wiki page never renders this unit (ephemeral chat-state labels). */
  readonly excluded_from_wiki: boolean
}

export interface MemoryInspectionProvenance {
  readonly source: AtomicEvidenceProvenance['source'] | null
  readonly object_type?: AtomicEvidenceProvenance['object_type']
  readonly form: AtomicEvidenceProvenance['form'] | null
  readonly origin: AtomicEvidenceProvenance['origin'] | null
}

export interface MemoryInspectionSubject {
  readonly object_type: MemoryInspectionObjectType
  readonly object_id: string
  readonly object_ref_id: string
  readonly display_name: string
  /** Whether the object wiki projection exists for this object type at all. */
  readonly wiki_available: boolean
}

export interface MemoryInspectionUnitsResult {
  readonly subject: MemoryInspectionSubject
  readonly context_status: 'success' | 'partial' | 'unknown'
  readonly freshness_state: 'current' | 'stale' | 'mixed' | 'unknown'
  readonly units: readonly MemoryInspectionUnit[]
  readonly excluded_count: number
  readonly omitted_count: number
  readonly limitations: readonly string[]
  readonly continuation_ref: string | null
}

export class MemoryInspectionSubjectNotFoundError extends Error {
  readonly code = 'MEMORY_SUBJECT_NOT_FOUND'

  constructor(readonly reason: 'SUBJECT_UNKNOWN' | 'SUBJECT_NOT_READABLE') {
    super(`Memory inspection subject not found (${reason}).`)
    this.name = 'MemoryInspectionSubjectNotFoundError'
  }
}

/** Structural port over the AU4 read handler, mirroring `ObjectWikiContextReadPort`. */
export interface MemoryInspectionContextReadPort {
  execute(input: {
    readonly tenant_id: string
    readonly user_id: string
    readonly object_ref_id: string
    readonly profile: 'current'
    readonly limit: number
    readonly after?: string
  }): Promise<{ readonly context: AtomicContextResponse | AtomicContextResponseV2 | undefined }>
}

export interface MemoryInspectionSubjectPort {
  resolve(input: {
    readonly tenantId: string
    readonly objectType: MemoryInspectionObjectType
    readonly objectId: string
  }): Promise<{ object_ref_id: string; display_name: string } | null>
}

// A saved list has one authorization snapshot even when only a later page is requested.
// The SQL readers remove this internal field before returning any row.
function cacheWithChatAccess(rows: readonly unknown[], chatRefs: string[]) {
  return sql`jsonb_set(${JSON.stringify(rows)}::jsonb, '{0,_chat_refs}',
    ${chatRefs.length ? sql`to_jsonb(${chatRefs}::uuid[])` : sql`'[]'::jsonb`})`
}

interface MemoryInspectionDeps {
  readonly db: Kysely<Database>
  readonly contextRead: MemoryInspectionContextReadPort
  readonly subjects?: MemoryInspectionSubjectPort
}

export class AtomicUnitMemoryInspectionService {
  private readonly subjects: MemoryInspectionSubjectPort

  constructor(private readonly deps: MemoryInspectionDeps) {
    this.subjects = deps.subjects ?? new KyselyMemoryInspectionSubjectResolver(deps.db)
  }

  /** Saved state is the response; refresh owns a detached, bounded connection lease. */
  async cachedOverview(input: {
    tenantId: string
    userId: string
  }): Promise<MemoryInspectionOverviewSnapshot> {
    const saved = await sql<{
      object_types: MemoryInspectionOverviewRow[]
      computed_at: Date | null
      dirty: boolean
    }>`
      SELECT cache.object_types #- '{0,_chat_refs}' AS object_types, cache.computed_at, EXISTS (
        SELECT 1 FROM public.memory_inspection_overview_dirty dirty
        WHERE dirty.tenant_id = cache.tenant_id AND dirty.user_id = cache.user_id
      ) OR ${inspectionChatOpened} AS dirty
      FROM public.memory_inspection_overview_cache cache
      WHERE cache.tenant_id = ${input.tenantId}::uuid AND cache.user_id = ${input.userId}::uuid
        AND ${inspectionCacheReadable('object_types')}
    `.execute(this.deps.db)
    const row = saved.rows[0]
    const stale =
      row?.dirty === true || !row?.computed_at || Date.now() - row.computed_at.getTime() > 60_000
    if (stale) {
      void withoutDatabaseConnectionScope(() => this.runOverview(input, true)).catch(() => undefined)
    }
    return {
      object_types: row?.object_types ?? emptyMemoryOverview(),
      stale,
      computed_at: row?.computed_at?.toISOString() ?? null,
    }
  }

  /** Per-type object/unit counts for the Memory landing page; every known type is present. */
  async overview(input: {
    readonly tenantId: string
    readonly userId: string
  }): Promise<readonly MemoryInspectionOverviewRow[]> {
    return this.runOverview(input, false)
  }

  private async runOverview(input: { tenantId: string; userId: string }, persist: boolean) {
    const key = `${input.tenantId}:${input.userId}`
    const existing = overviewFlights.get(key)
    if (existing) return existing
    const flight = this.deps.db.connection().execute(async (connection) => {
      let locked = false
      if (persist) {
        await connection.transaction().execute(async (trx) => {
          await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
          await sql`SET LOCAL lock_timeout = '1s'`.execute(trx)
          await sql`INSERT INTO public.memory_inspection_overview_cache (tenant_id, user_id, object_types)
            VALUES (${input.tenantId}::uuid, ${input.userId}::uuid, ${JSON.stringify(emptyMemoryOverview())}::jsonb)
            ON CONFLICT (tenant_id, user_id) DO NOTHING`.execute(trx)
        })
      }
      try {
        return await connection.transaction().execute(async (trx) => {
          await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
          await sql`SET LOCAL lock_timeout = '1s'`.execute(trx)
          // Existing equivalent set-based RLS strategy for complete workspace reads.
          await sql`SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)`.execute(trx)
          const lock = await sql<{ acquired: boolean }>`SELECT pg_try_advisory_lock(
            hashtextextended(${key}, 0)) AS acquired`.execute(trx)
          locked = lock.rows[0]?.acquired === true
          if (!locked) throw new Error('Memory overview recomputation already running')
          if (persist) {
            // Consume only committed marks visible BEFORE the source read. A long mail
            // transaction committing later keeps its own distinct mark for the next refresh.
            // A failed computation rolls this deletion back together with the cache write.
            await sql`DELETE FROM public.memory_inspection_overview_dirty
              WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid`.execute(trx)
          }
          // Retain the cache revision fence against concurrent cache maintenance.
          const saved = persist
            ? await sql<{ revision: string }>`SELECT xmin::text AS revision
            FROM public.memory_inspection_overview_cache
            WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid`.execute(
                trx
              )
            : null
          const chatRefs = await inspectionChatSources(trx, input.tenantId, input.userId, MEMORY_INSPECTION_OBJECT_TYPES)
          const rows = await this.computeOverview(input, trx, chatRefs)
          if (saved?.rows[0]) {
            await sql`UPDATE public.memory_inspection_overview_cache
              SET object_types = ${cacheWithChatAccess(rows, chatRefs)}, computed_at = clock_timestamp()
              WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid
                AND xmin::text = ${saved.rows[0].revision}`.execute(trx)
          }
          return rows
        })
      } finally {
        // The transaction has committed/rolled back, including after statement_timeout.
        if (locked)
          await sql`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`.execute(connection)
      }
    })
    overviewFlights.set(key, flight)
    try {
      return await flight
    } catch (error) {
      if (persist) console.error('[Memory inspection] Background overview refresh failed', error)
      throw error
    } finally {
      overviewFlights.delete(key)
    }
  }

  private async computeOverview(input: { tenantId: string; userId: string }, db: Kysely<Database>, chatRefs: string[]) {
    const { tenantId, userId } = input
    const result = await sql<{
      object_type: string
      object_count: number
      unit_count: number
      latest_observed_at: Date | null
    }>`
      ${memoryInspectionSubjects(tenantId, userId, chatRefs)}
      SELECT o.object_type,
             count(DISTINCT o.id)::int AS object_count,
             count(DISTINCT au.id)::int AS unit_count,
             max(au.observed_at) AS latest_observed_at
      FROM hu au
      JOIN subjects subject ON subject.unit_id = au.id
      JOIN public.object_ref o ON o.tenant_id = au.tenant_id AND o.id = subject.object_ref_id
      WHERE au.tenant_id = ${tenantId}::uuid
        AND o.deleted_at IS NULL
        AND ${readableMemorySubject(userId)}
        AND o.object_type IN (${sql.join(MEMORY_INSPECTION_OBJECT_TYPES.map((t) => sql`${t}`))})
        AND (o.object_type <> 'user' OR o.object_id = ${userId})
        AND (o.object_type <> 'tenant' OR o.object_id = ${tenantId})
      GROUP BY o.object_type
    `.execute(db)

    const byType = new Map(result.rows.map((row) => [row.object_type, row]))
    return MEMORY_INSPECTION_OBJECT_TYPES.map((objectType) => {
      const row = byType.get(objectType)
      return {
        object_type: objectType,
        object_count: row?.object_count ?? 0,
        unit_count: row?.unit_count ?? 0,
        latest_observed_at: row?.latest_observed_at?.toISOString() ?? null,
        wiki_available: WIKI_AVAILABLE_TYPES.has(objectType),
      }
    })
  }

  /** Page only the saved full list; recomputation never delays the response. */
  async cachedObjects(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: MemoryInspectionObjectType
    readonly limit: number
    readonly offset: number
  }): Promise<MemoryInspectionObjectSnapshot> {
    const saved = await sql<{
      objects: MemoryInspectionObjectRow[]
      total: number
      computed_at: Date | null
      dirty: boolean
    }>`
      SELECT cache.total, cache.computed_at, EXISTS (
        SELECT 1 FROM public.memory_inspection_object_dirty dirty
        WHERE dirty.tenant_id = cache.tenant_id AND dirty.user_id = cache.user_id
          AND dirty.object_type = cache.object_type
      ) OR ${inspectionChatOpened} AS dirty, COALESCE((
        SELECT jsonb_agg(page.object ORDER BY page.ordinality)
        FROM (
          SELECT object - '_chat_refs' AS object, ordinality
          FROM jsonb_array_elements(cache.objects) WITH ORDINALITY AS entry(object, ordinality)
          ORDER BY ordinality
          LIMIT ${input.limit} OFFSET ${input.offset}
        ) page
      ), '[]'::jsonb) AS objects
      FROM public.memory_inspection_object_cache cache
      WHERE cache.tenant_id = ${input.tenantId}::uuid AND cache.user_id = ${input.userId}::uuid
        AND cache.object_type = ${input.objectType}
        AND (cache.total = 0 OR ${inspectionCacheReadable('objects')})
    `.execute(this.deps.db)
    const row = saved.rows[0]
    const stale = row?.dirty === true || !row?.computed_at || Date.now() - row.computed_at.getTime() > 60_000
    if (stale) {
      void withoutDatabaseConnectionScope(() => this.runObjects(input)).catch(() => undefined)
    }
    return {
      objects: row?.objects ?? [],
      total: row?.total ?? 0,
      limit: input.limit,
      offset: input.offset,
      stale,
      computed_at: row?.computed_at?.toISOString() ?? null,
    }
  }

  private async runObjects(input: {
    tenantId: string
    userId: string
    objectType: MemoryInspectionObjectType
  }): Promise<readonly MemoryInspectionObjectRow[]> {
    const key = `${input.tenantId}:${input.userId}:${input.objectType}`
    const existing = objectFlights.get(key)
    if (existing) return existing
    const flight = this.deps.db.connection().execute(async (connection) => {
      // Seed before reading sources so concurrent invalidation has a row to mark.
      await connection.transaction().execute(async (trx) => {
        await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
        await sql`SET LOCAL lock_timeout = '1s'`.execute(trx)
        await sql`INSERT INTO public.memory_inspection_object_cache
          (tenant_id, user_id, object_type, objects, total)
          VALUES (${input.tenantId}::uuid, ${input.userId}::uuid, ${input.objectType}, '[]'::jsonb, 0)
          ON CONFLICT (tenant_id, user_id, object_type) DO NOTHING`.execute(trx)
      })
      let locked = false
      try {
        return await connection.transaction().execute(async (trx) => {
          await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
          await sql`SET LOCAL lock_timeout = '1s'`.execute(trx)
          await sql`SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)`.execute(trx)
          const lock = await sql<{ acquired: boolean }>`SELECT pg_try_advisory_lock(
            hashtextextended(${key}, 0)) AS acquired`.execute(trx)
          locked = lock.rows[0]?.acquired === true
          if (!locked) throw new Error('Memory object list recomputation already running')
          // Consume committed marks before reading sources; rollback restores them on failure.
          await sql`DELETE FROM public.memory_inspection_object_dirty
            WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid
              AND object_type = ${input.objectType}`.execute(trx)
          const saved = await sql<{ revision: string }>`SELECT xmin::text AS revision
            FROM public.memory_inspection_object_cache
            WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid
              AND object_type = ${input.objectType}`.execute(trx)
          const chatRefs = await inspectionChatSources(trx, input.tenantId, input.userId, [input.objectType])
          const objects = await this.computeObjectPage(input, trx, chatRefs)
          if (saved.rows[0]) {
            // Retain the cache revision fence against concurrent cache maintenance.
            await sql`UPDATE public.memory_inspection_object_cache
              SET objects = ${cacheWithChatAccess(objects, chatRefs)}, total = ${objects.length},
                computed_at = clock_timestamp()
              WHERE tenant_id = ${input.tenantId}::uuid AND user_id = ${input.userId}::uuid
                AND object_type = ${input.objectType} AND xmin::text = ${saved.rows[0].revision}`.execute(trx)
          }
          return objects
        })
      } finally {
        if (locked)
          await sql`SELECT pg_advisory_unlock(hashtextextended(${key}, 0))`.execute(connection)
      }
    })
    objectFlights.set(key, flight)
    try {
      return await flight
    } catch (error) {
      console.error('[Memory inspection] Background object list refresh failed', error)
      throw error
    } finally {
      objectFlights.delete(key)
    }
  }

  /** Objects of one type that HAVE units, newest activity first. Metadata only, never values. */
  async listObjects(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: MemoryInspectionObjectType
    readonly limit: number
    readonly offset: number
  }): Promise<MemoryInspectionObjectPage> {
    return this.deps.db.transaction().execute(async (trx) => {
      await sql`SET LOCAL statement_timeout = '5s'`.execute(trx)
      await sql`SET LOCAL lock_timeout = '1s'`.execute(trx)
      await sql`SELECT set_config('app.atomic_unit_visibility_mode', 'bulk', true)`.execute(trx)
      const chatRefs = await inspectionChatSources(trx, input.tenantId, input.userId, [input.objectType])
      const objects = await this.computeObjectPage(input, trx, chatRefs)
      return {
        total: objects.length,
        limit: input.limit,
        offset: input.offset,
        objects: objects.slice(input.offset, input.offset + input.limit),
      }
    })
  }

  private async computeObjectPage(
    input: {
      tenantId: string
      userId: string
      objectType: MemoryInspectionObjectType
    },
    db: Kysely<Database>,
    chatRefs: string[]
  ): Promise<readonly MemoryInspectionObjectRow[]> {
    const { tenantId, userId, objectType } = input
    const aggregate = objectType === 'contact' ? sql`
      ${memoryInspectionContactMatches(tenantId, userId, chatRefs,
        sql<boolean>`${readableMemoryObjectRef} AND ${readableMemoryContactSource}`)}
      SELECT object_id,
             object_ref_id::text AS object_ref_id,
             count(DISTINCT unit_id)::int AS unit_count,
             max(observed_at) AS latest_observed_at,
             array_agg(DISTINCT label_key) AS label_keys
      FROM matched
      GROUP BY object_ref_id, object_id
      ORDER BY max(observed_at) DESC, matched.object_ref_id DESC
    ` : sql`
      ${memoryInspectionSubjects(tenantId, userId, chatRefs)}
      SELECT o.object_id,
             o.id::text AS object_ref_id,
             count(DISTINCT au.id)::int AS unit_count,
             max(au.observed_at) AS latest_observed_at,
             array_agg(DISTINCT au.label_key) AS label_keys
      FROM hu au
      JOIN subjects subject ON subject.unit_id = au.id
      JOIN public.object_ref o ON o.tenant_id = au.tenant_id AND o.id = subject.object_ref_id
      WHERE au.tenant_id = ${tenantId}::uuid
        AND o.deleted_at IS NULL
        AND ${readableMemorySubject(userId)}
        AND o.object_type = ${objectType}
        AND (${objectType} <> 'user' OR o.object_id = ${userId})
        AND (${objectType} <> 'tenant' OR o.object_id = ${tenantId})
      GROUP BY o.id, o.object_id
      ORDER BY max(au.observed_at) DESC, o.id DESC
    `
    const pageResult = await sql<{
      object_id: string
      object_ref_id: string
      unit_count: number
      latest_observed_at: Date
      label_keys: string[]
    }>`${aggregate}`.execute(db)

    const names = await lookupDisplayNames(
      db,
      tenantId,
      objectType,
      pageResult.rows.map((row) => row.object_id)
    )

    return pageResult.rows.map((row) => ({
      object_type: objectType,
      object_id: row.object_id,
      object_ref_id: row.object_ref_id,
      display_name: names.get(row.object_id) ?? row.object_id.slice(0, 8),
      unit_count: row.unit_count,
      latest_observed_at: row.latest_observed_at.toISOString(),
      label_keys: [...row.label_keys].sort(),
    }))
  }

  /**
   * The unit list of one object, through the AU4 read capability (decryption, policy filtering,
   * rollout fence). Contradiction groups are flattened the way the wiki assembler flattens them,
   * and units the wiki page hides are flagged instead of hidden: this surface is the inspection
   * tool, so it may show what the wiki omits -- marked, never silently. Scratchpad notes stay
   * in the chat notebook and knowledge search; this surface counts them as omitted.
   */
  async readObjectUnits(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: MemoryInspectionObjectType
    readonly objectId: string
    readonly limit: number
    readonly after?: string
  }): Promise<MemoryInspectionUnitsResult> {
    if (input.objectType === 'user' && input.objectId !== input.userId) {
      throw new MemoryInspectionSubjectNotFoundError('SUBJECT_NOT_READABLE')
    }
    if (input.objectType === 'tenant' && input.objectId !== input.tenantId) {
      throw new MemoryInspectionSubjectNotFoundError('SUBJECT_NOT_READABLE')
    }

    const resolved = await this.subjects.resolve({
      tenantId: input.tenantId,
      objectType: input.objectType,
      objectId: input.objectId,
    })
    if (!resolved) throw new MemoryInspectionSubjectNotFoundError('SUBJECT_UNKNOWN')

    const admitted = await sql<{id: string; trashed: boolean}>`SELECT o.id,
      EXISTS (SELECT 1 FROM public.contact c WHERE c.tenant_id=o.tenant_id
        AND c.id=o.object_id AND c.deleted_at IS NOT NULL AND o.object_type='contact') AS trashed
      FROM public.object_ref o WHERE o.tenant_id=${input.tenantId}::uuid
        AND o.id=${resolved.object_ref_id}::uuid AND o.deleted_at IS NULL
        AND ${readableMemorySubject(input.userId)}`.execute(this.deps.db)
    if (!admitted.rows[0]) throw new MemoryInspectionSubjectNotFoundError('SUBJECT_NOT_READABLE')

    const { context } = await this.deps.contextRead.execute({
      tenant_id: input.tenantId,
      user_id: input.userId,
      object_ref_id: resolved.object_ref_id,
      profile: 'current',
      limit: input.limit,
      after: input.after,
    })
    if (!context) throw new MemoryInspectionSubjectNotFoundError('SUBJECT_NOT_READABLE')

    const current =
      context.schema === 'sara.atomic-context-result.v2'
        ? context.current
        : { units: context.units, contradictions: context.contradictions }

    const units: MemoryInspectionUnit[] = []
    const assertions = [...current.units.map(entry => entry.assertion),
      ...current.contradictions.flatMap(group => group.assertions)]
    // These identities have already passed AU4 policy filtering. Read only the message role,
    // never its body, and retain the same tenant/thread visibility boundary for legacy evidence.
    const messageIds = [...new Set(assertions.flatMap(assertion =>
      assertion.lineage.evidence_refs.filter(ref => ref.object_type === 'chat_message' && !ref.provenance)
        .map(ref => ref.object_id)))]
    const roles = new Map<string, string>()
    if (messageIds.length) {
      const messages = await this.deps.db.selectFrom('chat_messages as message')
        .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
        .select(['message.id', 'message.role'])
        .where('thread.tenant_id', '=', input.tenantId)
        .where('message.id', 'in', messageIds)
        .where('message.deleted_at', 'is', null)
        .where(eb => eb.or([eb('thread.visibility', '=', 'tenant'), eb('thread.owner_user_id', '=', input.userId)]))
        .execute()
      for (const message of messages) roles.set(message.id, message.role)
    }
    for (const entry of current.units) {
      if (entry.assertion.label_key === 'sara.chat_note') continue
      units.push(mapUnit(entry.assertion, entry.head, false, null, roles))
    }
    for (const group of current.contradictions) {
      for (const assertion of group.assertions) {
        if (assertion.label_key === 'sara.chat_note') continue
        units.push(mapUnit(assertion, group.head, true, group.contradiction_group_id, roles))
      }
    }

    if (context.schema === 'sara.atomic-context-result.v2') {
      for (let index = 0; index < units.length; index++) {
        const assignment = context.relations?.entries.find(link => link.relation_class === 'object_link' &&
          link.unit_id === units[index]!.unit_id && link.related_object_ref_id === resolved.object_ref_id &&
          /^about:(chat|relink|merge)$/.test(link.reason_code))
        if (assignment) units[index] = { ...units[index]!, subject_assignment: {
          at: assignment.observed_at, origin: assignment.reason_code.split(':')[1] as 'chat' | 'relink' | 'merge',
        } }
      }
    }

    return {
      subject: {
        object_type: input.objectType,
        object_id: input.objectId,
        object_ref_id: resolved.object_ref_id,
        display_name: resolved.display_name,
        wiki_available: WIKI_AVAILABLE_TYPES.has(input.objectType) && !admitted.rows[0].trashed,
      },
      context_status: context.status,
      freshness_state: context.freshness.state,
      units,
      excluded_count: units.filter((unit) => unit.excluded_from_wiki).length,
      omitted_count: context.omitted_count + assertions.filter(assertion => assertion.label_key === 'sara.chat_note').length,
      limitations: [...new Set([...context.limitations, ...context.coverage.limitations])],
      continuation_ref:
        context.coverage.continuation_available && context.continuation_ref
          ? context.continuation_ref
          : null,
    }
  }
}

type ContextAssertion = AtomicContextResponse['units'][number]['assertion']
type ContextHead = AtomicContextResponse['units'][number]['head']

function mapUnit(
  assertion: ContextAssertion,
  head: ContextHead,
  contested: boolean,
  contradictionGroupId: string | null,
  messageRoles: ReadonlyMap<string, string>
): MemoryInspectionUnit {
  return {
    kind: assertion.label_key === 'sara.working_note' ? 'working_method' : assertion.unit_type,
    provenance: memoryInspectionProvenance(assertion, messageRoles),
    unit_id: assertion.unit_id,
    unit_type: assertion.unit_type,
    label_key: assertion.label_key,
    value_type: assertion.value_type,
    value: assertion.value,
    qualifiers: assertion.qualifiers,
    observed_at: assertion.observed_at,
    valid_from: assertion.valid_from ?? null,
    valid_until: assertion.valid_until ?? null,
    head_version: head.head_version,
    head_updated_at: head.updated_at,
    exposure_state: head.exposure_state,
    contested: contested || head.exposure_state === 'contested',
    contradiction_group_id: contradictionGroupId,
    support_state: assertion.assessment.support_state,
    confirmation_state: assertion.assessment.confirmation_state,
    origin_kind: assertion.lineage.origin_kind,
    origin_ref: assertion.lineage.origin_ref,
    sources: assertion.lineage.sources.map((source) => ({
      object_type: source.object_type,
      object_id: source.object_id,
      role: source.role,
      observed_at: source.observed_at,
    })),
    evidence: assertion.lineage.evidence_refs.map((evidence) => ({
      ...(evidence.provenance ? { provenance: evidence.provenance } : {}),
      object_type: evidence.object_type,
      object_id: evidence.object_id,
      locator_type: evidence.locator_type,
      trust_tier: evidence.trust_tier,
      observed_at: evidence.observed_at,
    })),
    excluded_from_wiki: WIKI_EXCLUDED_LABEL_SET.has(assertion.label_key),
  }
}

/** Legacy provenance is a read projection; no historical record is rewritten. */
export function memoryInspectionProvenance(
  assertion: Pick<ContextAssertion, 'label_key' | 'label_schema_version' | 'lineage'>,
  messageRoles: ReadonlyMap<string, string> = new Map()
): MemoryInspectionProvenance {
  const evidence = assertion.lineage.evidence_refs ?? []
  for (const ref of evidence) {
    const stored = AtomicEvidenceProvenanceSchema.safeParse(ref.provenance)
    if (stored.success) return stored.data
  }
  const workingMethod = assertion.label_key === 'sara.working_note'
  let source: MemoryInspectionProvenance['source'] = workingMethod ? 'sara' : null
  let objectType: AtomicEvidenceProvenance['object_type']
  for (const ref of [...evidence, ...(assertion.lineage.sources ?? [])]) {
    if (source) break
    if (['email_message', 'email_thread', 'email_attachment'].includes(ref.object_type)) source = 'mail'
    else if (['document', 'asset', 'asset_version', 'prepared_document_page', 'prepared_document_table', 'source_text_segment'].includes(ref.object_type)) source = 'document'
    else if (['task', 'company', 'contact', 'calendar_event', 'initiative', 'user', 'tenant', 'hat'].includes(ref.object_type)) {
      const type = ObjectTypeSchema.safeParse(ref.object_type)
      if (type.success) { source = 'record'; objectType = type.data }
    }
    else if (ref.object_type === 'chat_message') {
      const role = messageRoles.get(ref.object_id)
      if (role === 'user') source = 'owner'
      else if (role === 'assistant') source = 'sara'
    }
  }
  const form = workingMethod ? 'inferred'
    : assertion.label_key === 'chat.source_fact' && [1, 2].includes(assertion.label_schema_version) ? 'literal'
      : assertion.label_key.startsWith('email.') ? 'summarized' : null
  const origin = source === 'mail' && assertion.label_key.startsWith('email.') ? 'mail_pipeline'
    : source === 'document' ? 'document_pipeline' : null
  return { source, form, origin, ...(objectType ? { object_type: objectType } : {}) }
}

/**
 * `{object_type, object_id}` to the tenant's `object_ref` row plus a display name, following
 * `KyselyObjectWikiSubjectResolver` but covering every inspectable type. Display columns are
 * plain text on their tables (names, titles, normalized subjects); no encrypted value is read.
 */
export class KyselyMemoryInspectionSubjectResolver implements MemoryInspectionSubjectPort {
  constructor(private readonly db: Kysely<Database>) {}

  async resolve(input: {
    readonly tenantId: string
    readonly objectType: MemoryInspectionObjectType
    readonly objectId: string
  }): Promise<{ object_ref_id: string; display_name: string } | null> {
    const ref = await sql<{ id: string }>`
      SELECT id::text AS id FROM public.object_ref
      WHERE tenant_id = ${input.tenantId}::uuid
        AND object_type = ${input.objectType}
        AND object_id = ${input.objectId}
        AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1
    `.execute(this.db)
    const objectRefId = ref.rows[0]?.id
    if (!objectRefId) return null
    const names = await lookupDisplayNames(this.db, input.tenantId, input.objectType, [
      input.objectId,
    ])
    return {
      object_ref_id: objectRefId,
      display_name: names.get(input.objectId) ?? input.objectId.slice(0, 8),
    }
  }
}

/** Batched display names for object ids; a failed lookup degrades to id prefixes. */
export async function lookupDisplayNames(
  db: Kysely<Database>,
  tenantId: string,
  objectType: MemoryInspectionObjectType,
  objectIds: readonly string[],
  strict = false
): Promise<ReadonlyMap<string, string>> {
  if (objectIds.length === 0) return new Map()
  try {
    let rows: ReadonlyArray<{ id: string; name: string | null }>
    switch (objectType) {
      case 'user': {
        rows = objectIds.map((id) => ({ id, name: null }))
        break
      }
      case 'tenant': {
        rows = objectIds.map((id) => ({ id, name: null }))
        break
      }
      case 'contact': {
        const result = await sql<{ id: string; name: string | null }>`
          SELECT id::text AS id, nullif(trim(concat_ws(' ', first_name, last_name)), '') AS name
          FROM public.contact
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${objectIds}::uuid[])
        `.execute(db)
        rows = result.rows
        break
      }
      case 'company': {
        const result = await sql<{ id: string; name: string | null }>`
          SELECT id::text AS id, name FROM public.company
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${objectIds}::uuid[])
        `.execute(db)
        rows = result.rows
        break
      }
      case 'initiative': {
        const result = await sql<{ id: string; name: string | null }>`
          SELECT id::text AS id, name FROM public.initiative
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${objectIds}::uuid[])
        `.execute(db)
        rows = result.rows
        break
      }
      case 'chat_thread': {
        const result = await sql<{ id: string; name: string | null }>`
          SELECT id::text AS id, title AS name FROM public.chat_threads
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${objectIds}::uuid[])
        `.execute(db)
        rows = result.rows
        break
      }
      case 'email_thread': {
        const result = await sql<{ id: string; name: string | null }>`
          SELECT id::text AS id, coalesce(subject_norm, subject_canonical) AS name
          FROM public.email_thread
          WHERE tenant_id = ${tenantId}::uuid AND id = ANY(${objectIds}::uuid[])
        `.execute(db)
        rows = result.rows
        break
      }
    }
    return new Map(rows.flatMap((row) => (row.name ? ([[row.id, row.name]] as const) : [])))
  } catch (error) {
    if (strict) throw error
    return new Map()
  }
}

export function createAtomicUnitMemoryInspectionService(
  db: Kysely<Database> = getDatabase()
): AtomicUnitMemoryInspectionService {
  return new AtomicUnitMemoryInspectionService({
    db,
    contextRead: getAtomicUnitProductionRuntime(db, undefined, { ignoreHistoryWindow: true }).contextRead,
  })
}
