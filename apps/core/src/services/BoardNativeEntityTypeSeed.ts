import { type Kysely, sql, type Transaction } from 'kysely'
import type { Database } from '../config/database'
import { OperationError } from '../utils/errors'
import { BOARD_NATIVE_TASK_ADAPTER_V1 } from './BoardNativeEntityAdapters'

/**
 * Lazy per-tenant seed of the native entity types, their adapter-projected system fields
 * and their title field.
 *
 * The BRD3 migrations wrote these rows only for the tenants that existed when they ran
 * (`V20260921190000__brd3_01_entity_registry_v1.sql`, the `$brd3_01_native_seed$` block, and
 * `V20260921190100__brd3_02_typed_fields_and_values_v1.sql`, the `$brd3_02_native_field_seed$`
 * block). A tenant created afterwards holds none of them, so its schema read, Board projection,
 * inline edit and primary-type binding have nothing to resolve. This module closes that gap on
 * first use instead of in tenant creation, which belongs to another lane.
 *
 * Four properties are load-bearing:
 *
 * 1. **Row shapes are the migrations' row shapes.** The constants below mirror the BRD3,
 *    Contact registration and Task query field migrations. The seed spec pins them to SQL.
 * 2. **It never rewrites a row.** Every insert is `ON CONFLICT DO NOTHING` without a conflict
 *    target, so any unique key -- `(tenant_id, key)`, the partial backing-object-type key, the
 *    object-scope field key -- skips instead of updating. The migrations' `DO UPDATE` exists to
 *    converge a re-run; here it would rewrite rows and advance the tenant's Board query epoch on
 *    every call. A tenant that holds a custom type under a native key keeps it.
 * 3. **It is cheap when there is nothing to do.** One read decides; a positive answer is cached per
 *    process per tenant in a bounded map. A negative answer is never cached as success; a failed
 *    tenant is only left alone for a short, bounded backoff window (30 s by default), which
 *    rate-limits the retry and its log line.
 * 4. **It is fail-open to today's behaviour.** It runs in its own short write transaction before
 *    any read transaction starts, under the ordinary request-scoped tenant context. Any failure is
 *    logged with identifiers only and swallowed, so the caller's read proceeds exactly as it did
 *    before this module existed.
 */

export interface BoardNativeEntityTypeSeedRow {
  readonly key: string
  readonly name_singular: string
  readonly name_plural: string
  readonly backing_object_type: string
  readonly backing_table: string
}

export interface BoardNativeFieldSeedRow {
  readonly entity_type_key: string
  readonly native_column: string
  readonly name: string
  readonly field_type: string
  readonly sort_order: number
}

export interface BoardNativeTitleSeedRow {
  readonly entity_type_key: string
  readonly title_column: string
}

const typeRow = (
  key: string,
  name_singular: string,
  name_plural: string,
  backing_object_type: string,
  backing_table: string
): BoardNativeEntityTypeSeedRow =>
  Object.freeze({ key, name_singular, name_plural, backing_object_type, backing_table })

const fieldRow = (
  entity_type_key: string,
  native_column: string,
  name: string,
  field_type: string,
  sort_order: number
): BoardNativeFieldSeedRow =>
  Object.freeze({ entity_type_key, native_column, name, field_type, sort_order })

/** Restated from the BRD3 registry and additive Contact registration migrations. */
export const BOARD_NATIVE_ENTITY_TYPE_SEED_V1: readonly BoardNativeEntityTypeSeedRow[] =
  Object.freeze([
    typeRow('task', 'Task', 'Tasks', 'task', 'task'),
    typeRow('note', 'Note', 'Notes', 'note', 'notes'),
    typeRow('company', 'Company', 'Companies', 'company', 'company'),
    typeRow('initiative', 'Initiative', 'Initiatives', 'initiative', 'initiative'),
    typeRow('initiative_goal', 'Goal', 'Goals', 'initiative_goal', 'initiative_goal'),
    typeRow(
      'initiative_deliverable',
      'Deliverable',
      'Deliverables',
      'initiative_deliverable',
      'initiative_deliverable'
    ),
    typeRow('ai_proposal', 'Proposal', 'Proposals', 'ai_proposal', 'ai_proposal'),
    typeRow(
      'calendar_event',
      'Calendar event',
      'Calendar events',
      'calendar_event',
      'calendar_event'
    ),
    typeRow('email_message', 'Email', 'Emails', 'email_message', 'email_message'),
    typeRow('email_thread', 'Email thread', 'Email threads', 'email_thread', 'email_thread'),
    typeRow('asset', 'Asset', 'Assets', 'asset', 'assets'),
    typeRow('contact', 'Contact', 'Contacts', 'contact', 'contact'),
  ])

/** Restated from the BRD3 fields and additive Contact registration migrations. */
export const BOARD_NATIVE_FIELD_SEED_V1: readonly BoardNativeFieldSeedRow[] = Object.freeze([
  fieldRow('task', 'title', 'Title', 'text', 0),
  fieldRow('task', 'description', 'Description', 'text', 1),
  fieldRow('task', 'status', 'Status', 'text', 2),
  fieldRow('task', 'priority', 'Priority', 'text', 3),
  fieldRow('task', 'due_date', 'Due date', 'datetime', 4),
  fieldRow('task', 'completed_at', 'Completed at', 'datetime', 5),

  fieldRow('note', 'title', 'Title', 'text', 0),
  fieldRow('note', 'preview_text', 'Preview', 'text', 1),
  fieldRow('note', 'word_count', 'Word count', 'number', 2),
  fieldRow('note', 'pinned', 'Pinned', 'checkbox', 3),

  fieldRow('company', 'name', 'Name', 'text', 0),
  fieldRow('company', 'industry', 'Industry', 'text', 1),
  fieldRow('company', 'website', 'Website', 'url', 2),
  fieldRow('company', 'size', 'Size', 'text', 3),

  fieldRow('initiative', 'name', 'Name', 'text', 0),
  fieldRow('initiative', 'definition', 'Definition', 'text', 1),
  fieldRow('initiative', 'status', 'Status', 'text', 2),
  fieldRow('initiative', 'start_date', 'Start date', 'date', 3),
  fieldRow('initiative', 'end_date', 'End date', 'date', 4),
  fieldRow('initiative', 'target_date', 'Target date', 'date', 5),
  fieldRow('initiative', 'priority', 'Priority', 'number', 6),

  fieldRow('initiative_goal', 'title', 'Title', 'text', 0),
  fieldRow('initiative_goal', 'status', 'Status', 'text', 1),
  fieldRow('initiative_goal', 'start_date', 'Start date', 'date', 2),
  fieldRow('initiative_goal', 'end_date', 'End date', 'date', 3),
  fieldRow('initiative_goal', 'target_value', 'Target value', 'number', 4),
  fieldRow('initiative_goal', 'priority', 'Priority', 'number', 5),

  fieldRow('initiative_deliverable', 'title', 'Title', 'text', 0),
  fieldRow('initiative_deliverable', 'description', 'Description', 'text', 1),
  fieldRow('initiative_deliverable', 'status', 'Status', 'text', 2),
  fieldRow('initiative_deliverable', 'due_date', 'Due date', 'date', 3),
  fieldRow('initiative_deliverable', 'sort_order', 'Sort order', 'number', 4),

  fieldRow('ai_proposal', 'title', 'Title', 'text', 0),
  fieldRow('ai_proposal', 'summary', 'Summary', 'text', 1),
  fieldRow('ai_proposal', 'type', 'Type', 'text', 2),
  fieldRow('ai_proposal', 'status', 'Status', 'text', 3),
  fieldRow('ai_proposal', 'accepted_at', 'Accepted at', 'datetime', 4),
  fieldRow('ai_proposal', 'executed_at', 'Executed at', 'datetime', 5),

  fieldRow('calendar_event', 'title', 'Title', 'text', 0),
  fieldRow('calendar_event', 'location', 'Location', 'text', 1),
  fieldRow('calendar_event', 'start_time', 'Starts at', 'datetime', 2),
  fieldRow('calendar_event', 'end_time', 'Ends at', 'datetime', 3),
  fieldRow('calendar_event', 'is_all_day', 'All day', 'checkbox', 4),

  fieldRow('email_message', 'subject', 'Subject', 'text', 0),
  fieldRow('email_message', 'from_email_norm', 'From', 'email', 1),
  fieldRow('email_message', 'sent_at', 'Sent at', 'datetime', 2),
  fieldRow('email_message', 'received_at', 'Received at', 'datetime', 3),
  fieldRow('email_message', 'has_attachments', 'Has attachments', 'checkbox', 4),

  fieldRow('email_thread', 'subject_norm', 'Subject', 'text', 0),
  fieldRow('email_thread', 'subject_canonical', 'Canonical subject', 'text', 1),
  fieldRow('email_thread', 'last_message_at', 'Last message at', 'datetime', 2),
  fieldRow('email_thread', 'message_count', 'Message count', 'number', 3),
  fieldRow('email_thread', 'participant_count', 'Participant count', 'number', 4),

  fieldRow('asset', 'title', 'Title', 'text', 0),
  fieldRow('asset', 'description', 'Description', 'text', 1),
  fieldRow('asset', 'original_filename', 'Original filename', 'text', 2),
  fieldRow('asset', 'mime', 'MIME type', 'text', 3),
  fieldRow('asset', 'size_bytes', 'Size in bytes', 'number', 4),

  fieldRow('contact', 'title_before', 'Title before', 'text', 0),
  fieldRow('contact', 'first_name', 'First name', 'text', 1),
  fieldRow('contact', 'last_name', 'Last name', 'text', 2),
  fieldRow('contact', 'title_after', 'Title after', 'text', 3),
])

/** S7 extends the original BRD3 seed without changing its pinned field list. */
export const BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1: readonly BoardNativeFieldSeedRow[] =
  Object.freeze(
    BOARD_NATIVE_TASK_ADAPTER_V1.query_fields.map((field, index) =>
      fieldRow(
        BOARD_NATIVE_TASK_ADAPTER_V1.entity_type_key,
        field.native_column,
        field.name,
        field.field_type,
        BOARD_NATIVE_TASK_ADAPTER_V1.native_fields.length + index
      )
    )
  )

/** Restated from the BRD3 title registry and additive Contact registration migration. */
export const BOARD_NATIVE_TITLE_SEED_V1: readonly BoardNativeTitleSeedRow[] = Object.freeze(
  (
    [
      ['task', 'title'],
      ['note', 'title'],
      ['company', 'name'],
      ['initiative', 'name'],
      ['initiative_goal', 'title'],
      ['initiative_deliverable', 'title'],
      ['ai_proposal', 'title'],
      ['calendar_event', 'title'],
      ['email_message', 'subject'],
      ['email_thread', 'subject_norm'],
      ['asset', 'title'],
      ['contact', 'first_name'],
    ] as const
  ).map(([entity_type_key, title_column]) => Object.freeze({ entity_type_key, title_column }))
)

/** The registry migration's `format('Native %s entity, projected read-only from public.%s.', ...)`. */
export function nativeEntityTypeDescription(row: BoardNativeEntityTypeSeedRow): string {
  return `Native ${row.name_singular} entity, projected read-only from public.${row.backing_table}.`
}

/** The typed-fields migration's `format('Adapter-projected native field public.%s.%s.', ...)`. */
export function nativeFieldDescription(backingTable: string, nativeColumn: string): string {
  return `Adapter-projected native field public.${backingTable}.${nativeColumn}.`
}

export type BoardNativeEntityTypeEnsureStatus =
  /** A previous call in this process already proved the tenant complete. No query ran. */
  | 'cached'
  /** The probe found every expected native key present. Nothing was written. */
  | 'complete'
  /** The write transaction committed. Counts say what it actually inserted. */
  | 'seeded'
  /** The BRD3 registry tables are not in this database; there is nothing to seed. */
  | 'storage_absent'
  /** Something failed. Logged with identifiers only; the caller proceeds as before. */
  | 'failed'
  /**
   * A failure (or absent storage) for this tenant is younger than the backoff window, so nothing
   * ran and nothing was logged. Not a success: the tenant is retried once the window has passed.
   */
  | 'backing_off'

export interface BoardNativeEntityTypeEnsureOutcome {
  readonly status: BoardNativeEntityTypeEnsureStatus
  readonly inserted_types: number
  readonly inserted_fields: number
  readonly titled_types: number
  /** Native keys this tenant holds as a custom type; they are left alone. */
  readonly shadowed_keys: readonly string[]
}

export interface BoardNativeEntityTypeEnsurerOptions {
  /**
   * Upper bound on each per-tenant map: the positive cache and the negative backoff. Oldest entry
   * is evicted first.
   */
  readonly maxCachedTenants?: number
  /** How long a failed tenant is left alone before the next attempt. Default 30 s. */
  readonly failureBackoffMs?: number
  /** Clock, in milliseconds. Injectable so the backoff is testable without timers. */
  readonly now?: () => number
  readonly warn?: (message: string, fields: Record<string, unknown>) => void
}

/** The narrow surface the Board services depend on, so a test can replace it. */
export interface BoardNativeEntityTypeEnsurerLike {
  ensure(db: Kysely<Database>, tenantId: string): Promise<BoardNativeEntityTypeEnsureOutcome>
}

const DEFAULT_MAX_CACHED_TENANTS = 10_000
const DEFAULT_FAILURE_BACKOFF_MS = 30_000
const UNDEFINED_TABLE = '42P01'

interface ProbeRow {
  key: string
  entity_kind: string | null
  task_query_fields_missing: boolean
}

interface InsertedTypeRow {
  id: string
  key: string
  backing_table: string
}

interface InsertedFieldRow {
  id: string
  entity_type_id: string
  key: string
}

function outcome(
  status: BoardNativeEntityTypeEnsureStatus,
  counts: Partial<Omit<BoardNativeEntityTypeEnsureOutcome, 'status'>> = {}
): BoardNativeEntityTypeEnsureOutcome {
  return {
    status,
    inserted_types: counts.inserted_types ?? 0,
    inserted_fields: counts.inserted_fields ?? 0,
    titled_types: counts.titled_types ?? 0,
    shadowed_keys: counts.shadowed_keys ?? [],
  }
}

function errorCode(error: unknown): string | null {
  if (error !== null && typeof error === 'object' && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : null
  }
  return null
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : typeof error
}

function activeTaskTypeLookup(trx: Transaction<Database>, tenantId: string) {
  return trx
    .selectFrom('entity_type_definition')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('key', '=', 'task')
    .where('entity_kind', '=', 'system')
    .where('backing_type', '=', 'native_table')
    .where('backing_object_type', '=', 'task')
    .where('backing_table', '=', 'task')
    .where('status', '=', 'active')
    .where('archived_at', 'is', null)
    .forShare()
}

async function insertNativeEntityTypes(
  trx: Transaction<Database>,
  tenantId: string,
  types: readonly BoardNativeEntityTypeSeedRow[],
  existingTaskNeedsQueryFields = false
) {
  let typeRows: InsertedTypeRow[] = []
  if (types.length > 0) {
    const insertedTypes = await sql<InsertedTypeRow>`
      INSERT INTO public.entity_type_definition (
        tenant_id, key, name_singular, name_plural, description, entity_kind,
        backing_type, backing_object_type, backing_table, schema_version, status
      )
      SELECT
        ${tenantId}::uuid, registry.key, registry.name_singular, registry.name_plural,
        registry.description, 'system', 'native_table', registry.backing_object_type,
        registry.backing_table, 1, 'active'
      FROM unnest(
        ${types.map((row) => row.key)}::text[],
        ${types.map((row) => row.name_singular)}::text[],
        ${types.map((row) => row.name_plural)}::text[],
        ${types.map(nativeEntityTypeDescription)}::text[],
        ${types.map((row) => row.backing_object_type)}::text[],
        ${types.map((row) => row.backing_table)}::text[]
      ) AS registry(key, name_singular, name_plural, description, backing_object_type, backing_table)
      WHERE to_regclass(format('public.%I', registry.backing_table)) IS NOT NULL
      ON CONFLICT DO NOTHING
      RETURNING id, key, backing_table
    `.execute(trx)
    typeRows = insertedTypes.rows
  }

  const fieldSeed = [...BOARD_NATIVE_FIELD_SEED_V1, ...BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1]
  const fields = typeRows.flatMap((type) =>
    fieldSeed.filter((field) => field.entity_type_key === type.key).map(
      (field) => ({ type, field })
    )
  )
  // Old Core can register a Task type between the migration snapshot and publication. It can
  // also win the type insert after our probe. Complete the additions against the active native
  // type in either case. Existing fields and the title remain untouched.
  if (
    !typeRows.some((type) => type.key === 'task') &&
    (existingTaskNeedsQueryFields || types.some((type) => type.key === 'task'))
  ) {
    const existing = await activeTaskTypeLookup(trx, tenantId).executeTakeFirst()
    if (existing) {
      const type = { id: existing.id, key: 'task', backing_table: 'task' }
      fields.push(...BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1.map((field) => ({ type, field })))
    }
  }
  if (fields.length === 0) return { typeRows, fieldRows: [], titled: 0 }

  const insertedFields = await sql<InsertedFieldRow>`
    INSERT INTO public.entity_field_definition (
      tenant_id, entity_type_id, board_id, key, name, description, field_type, scope,
      is_system, native_column, sort_order, introduced_in_schema_version
    )
    SELECT
      ${tenantId}::uuid, registry.entity_type_id, NULL, registry.native_column, registry.name,
      registry.description, registry.field_type, 'object', TRUE, registry.native_column,
      registry.sort_order, 1
    FROM unnest(
      ${fields.map(({ type }) => type.id)}::uuid[],
      ${fields.map(({ field }) => field.native_column)}::text[],
      ${fields.map(({ field }) => field.name)}::text[],
      ${fields.map(({ type, field }) => nativeFieldDescription(type.backing_table, field.native_column))}::text[],
      ${fields.map(({ field }) => field.field_type)}::text[],
      ${fields.map(({ field }) => field.sort_order)}::int4[]
    ) AS registry(entity_type_id, native_column, name, description, field_type, sort_order)
    ON CONFLICT DO NOTHING
    RETURNING id, entity_type_id, key
  `.execute(trx)

  const titles = typeRows.flatMap((type) => {
    const titleColumn = BOARD_NATIVE_TITLE_SEED_V1.find(
      (row) => row.entity_type_key === type.key
    )?.title_column
    const titleField = insertedFields.rows.find(
      (field) => field.entity_type_id === type.id && field.key === titleColumn
    )
    return titleField ? [{ typeId: type.id, fieldId: titleField.id }] : []
  })
  if (titles.length === 0) return { typeRows, fieldRows: insertedFields.rows, titled: 0 }

  const titled = await sql`
    UPDATE public.entity_type_definition AS entity_type
    SET title_field_id = title.field_id,
        updated_at = NOW()
    FROM unnest(
      ${titles.map((row) => row.typeId)}::uuid[],
      ${titles.map((row) => row.fieldId)}::uuid[]
    ) AS title(entity_type_id, field_id)
    WHERE entity_type.tenant_id = ${tenantId}::uuid
      AND entity_type.id = title.entity_type_id
      AND entity_type.entity_kind = 'system'
      AND entity_type.title_field_id IS NULL
  `.execute(trx)

  return {
    typeRows,
    fieldRows: insertedFields.rows,
    titled: Number(titled.numAffectedRows ?? 0),
  }
}

/** Resolve the native type for the existing NULL-to-Task Board binding inside its transaction. */
export async function ensureBoardTaskTypeWithinTransaction(
  trx: Transaction<Database>,
  tenantId: string
): Promise<string> {
  const query = activeTaskTypeLookup(trx, tenantId)
  const existing = await query.executeTakeFirst()
  if (existing) return existing.id

  await insertNativeEntityTypes(
    trx,
    tenantId,
    BOARD_NATIVE_ENTITY_TYPE_SEED_V1.filter((row) => row.key === 'task')
  )
  const seeded = await query.executeTakeFirst()
  if (!seeded) {
    throw new OperationError(
      'The query entity type is unavailable for this Board.',
      'entity_type_not_supported',
      400
    )
  }
  return seeded.id
}

export class BoardNativeEntityTypeEnsurer implements BoardNativeEntityTypeEnsurerLike {
  private readonly completeTenants = new Map<string, true>()
  /** Tenant -> clock value before which no new attempt is made. Never read as success. */
  private readonly failedUntil = new Map<string, number>()
  private readonly reportedShadows = new Set<string>()
  private readonly maxCachedTenants: number
  private readonly failureBackoffMs: number
  private readonly now: () => number
  private readonly warn: (message: string, fields: Record<string, unknown>) => void

  constructor(options: BoardNativeEntityTypeEnsurerOptions = {}) {
    this.maxCachedTenants = Math.max(1, options.maxCachedTenants ?? DEFAULT_MAX_CACHED_TENANTS)
    this.failureBackoffMs = Math.max(0, options.failureBackoffMs ?? DEFAULT_FAILURE_BACKOFF_MS)
    this.now = options.now ?? (() => Date.now())
    this.warn = options.warn ?? ((message, fields) => console.warn(message, fields))
  }

  /** Whether this process has already proved the tenant complete. */
  isCachedComplete(tenantId: string): boolean {
    return this.completeTenants.has(tenantId)
  }

  get cachedTenantCount(): number {
    return this.completeTenants.size
  }

  /** Whether a recent failure for this tenant is still inside its backoff window. */
  isBackingOff(tenantId: string): boolean {
    const until = this.failedUntil.get(tenantId)
    return until !== undefined && this.now() < until
  }

  get backingOffTenantCount(): number {
    return this.failedUntil.size
  }

  clearCache(): void {
    this.completeTenants.clear()
    this.failedUntil.clear()
    this.reportedShadows.clear()
  }

  /**
   * Make sure the tenant holds every native entity type the migrations would have given it.
   *
   * `db` must be the root database handle, never a transaction: the seed opens and commits its
   * own transaction, which is what lets a failure be swallowed without aborting the caller's work
   * and what lets a read-only caller start its read transaction afterwards.
   *
   * Never throws.
   */
  async ensure(
    db: Kysely<Database>,
    tenantId: string
  ): Promise<BoardNativeEntityTypeEnsureOutcome> {
    if (this.completeTenants.has(tenantId)) return outcome('cached')
    if (this.isBackingOff(tenantId)) return outcome('backing_off')
    this.failedUntil.delete(tenantId)
    try {
      if (db.isTransaction) {
        this.warn('[BoardNativeEntityTypeSeed] Refused to seed inside a caller transaction', {
          tenant_id: tenantId,
        })
        return outcome('failed')
      }
      return await this.ensureUncached(db, tenantId)
    } catch (error) {
      const code = errorCode(error)
      this.rememberFailure(tenantId)
      if (code === UNDEFINED_TABLE) return outcome('storage_absent')
      this.warn('[BoardNativeEntityTypeSeed] Native entity type seed failed; read proceeds', {
        tenant_id: tenantId,
        error_code: code,
        error_name: errorName(error),
      })
      return outcome('failed')
    }
  }

  private async ensureUncached(
    db: Kysely<Database>,
    tenantId: string
  ): Promise<BoardNativeEntityTypeEnsureOutcome> {
    const probe = await this.probe(db, tenantId)
    const shadowedKeys = probe
      .filter((row) => row.entity_kind !== null && row.entity_kind !== 'system')
      .map((row) => row.key)
    this.reportShadows(tenantId, shadowedKeys)

    const missingKeys = new Set(probe.filter((row) => row.entity_kind === null).map((r) => r.key))
    const taskQueryFieldsMissing = probe.some((row) => row.task_query_fields_missing)
    if (missingKeys.size === 0 && !taskQueryFieldsMissing) {
      this.rememberComplete(tenantId)
      return outcome('complete', { shadowed_keys: shadowedKeys })
    }

    const types = BOARD_NATIVE_ENTITY_TYPE_SEED_V1.filter((row) => missingKeys.has(row.key))
    const result = await db.transaction().execute(async (trx) => {
      await sql`SELECT set_config('lock_timeout', '5s', true), set_config('statement_timeout', '10s', true)`.execute(
        trx
      )

      return insertNativeEntityTypes(trx, tenantId, types, taskQueryFieldsMissing)
    })

    // Committed: every expected key is now present, either written here or by whoever held the
    // conflicting row this transaction waited on.
    this.rememberComplete(tenantId)
    return outcome('seeded', {
      inserted_types: result.typeRows.length,
      inserted_fields: result.fieldRows.length,
      titled_types: result.titled,
      shadowed_keys: shadowedKeys,
    })
  }

  /**
   * One row per native key whose backing table exists, with the kind of whatever row this tenant
   * holds under that key (null when it holds none). A native key whose backing table is absent is
   * not expected, exactly as the registry migration skipped it.
   */
  private async probe(db: Kysely<Database>, tenantId: string): Promise<ProbeRow[]> {
    const result = await sql<ProbeRow>`
      SELECT registry.key, existing.entity_kind,
        CASE WHEN existing.key = 'task'
          AND existing.entity_kind = 'system'
          AND existing.backing_type = 'native_table'
          AND existing.backing_object_type = 'task'
          AND existing.backing_table = 'task'
          AND existing.status = 'active'
          AND existing.archived_at IS NULL
        THEN EXISTS (
          SELECT 1
          FROM unnest(${BOARD_NATIVE_TASK_QUERY_FIELD_SEED_V1.map((field) => field.native_column)}::text[]) AS expected(key)
          WHERE NOT EXISTS (
            SELECT 1 FROM public.entity_field_definition AS field
            WHERE field.tenant_id = existing.tenant_id
              AND field.entity_type_id = existing.id
              AND field.board_id IS NULL
              AND field.key = expected.key
          )
        ) ELSE FALSE END AS task_query_fields_missing
      FROM unnest(
        ${BOARD_NATIVE_ENTITY_TYPE_SEED_V1.map((row) => row.key)}::text[],
        ${BOARD_NATIVE_ENTITY_TYPE_SEED_V1.map((row) => row.backing_table)}::text[]
      ) AS registry(key, backing_table)
      LEFT JOIN public.entity_type_definition AS existing
        ON existing.tenant_id = ${tenantId}::uuid
       AND existing.key = registry.key
      WHERE to_regclass(format('public.%I', registry.backing_table)) IS NOT NULL
      ORDER BY registry.key
    `.execute(db)
    return result.rows
  }

  /** Rate-limits the retry and its log line; it is never consulted as a success. */
  private rememberFailure(tenantId: string): void {
    this.failedUntil.delete(tenantId)
    while (this.failedUntil.size >= this.maxCachedTenants) {
      const oldest = this.failedUntil.keys().next().value
      if (oldest === undefined) break
      this.failedUntil.delete(oldest)
    }
    this.failedUntil.set(tenantId, this.now() + this.failureBackoffMs)
  }

  private rememberComplete(tenantId: string): void {
    this.failedUntil.delete(tenantId)
    if (this.completeTenants.has(tenantId)) return
    while (this.completeTenants.size >= this.maxCachedTenants) {
      const oldest = this.completeTenants.keys().next().value
      if (oldest === undefined) break
      this.completeTenants.delete(oldest)
    }
    this.completeTenants.set(tenantId, true)
  }

  private reportShadows(tenantId: string, keys: readonly string[]): void {
    for (const key of keys) {
      const marker = `${tenantId}:${key}`
      if (this.reportedShadows.has(marker)) continue
      if (this.reportedShadows.size >= this.maxCachedTenants) this.reportedShadows.clear()
      this.reportedShadows.add(marker)
      this.warn('[BoardNativeEntityTypeSeed] Native key held by a custom entity type; left as is', {
        tenant_id: tenantId,
        entity_type_key: key,
      })
    }
  }
}

/** The process-wide instance; its positive cache is the per-process cache. */
export const boardNativeEntityTypeEnsurer = new BoardNativeEntityTypeEnsurer()

/** Convenience entry point over the process-wide instance. Never throws. */
export function ensureNativeEntityTypes(
  db: Kysely<Database>,
  tenantId: string
): Promise<BoardNativeEntityTypeEnsureOutcome> {
  return boardNativeEntityTypeEnsurer.ensure(db, tenantId)
}
