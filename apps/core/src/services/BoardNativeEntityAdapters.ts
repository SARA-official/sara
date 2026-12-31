import { type Kysely, sql, type Transaction } from 'kysely'
import type { BoardEntityFieldType } from '@sara/contracts'
import { type Database, getDatabase } from '../config/database'

/**
 * BRD3 native entity adapter registry and its table census.
 *
 * The frozen contract (`docs/plans/boards/BRD3-entity-and-field-contract.md`, "Native adapter
 * contract") requires exactly this: *"The adapter registry is committed source, not tenant data: a
 * static map from `object_type` to its physical table, its title column, and its native field
 * descriptors."* Native entities are **projected** through these descriptors; the same section
 * states *"No native object is copied into `custom_entity_record`, and no generic row is created to
 * stand in for one"*, which is `non_goals[0]` — no second object-reference framework — in its
 * concrete form.
 *
 * The registry maps `object_type` to a relation AND a title column because `object_ref` addresses
 * objects by type while a query compiles against a relation. Contact reads the security-invoker
 * `contact` view over `person`; `note` reads `notes`, and `asset` reads `assets`.
 *
 * Nothing here writes. The census reads `to_regclass` and nothing else.
 */

type DbExecutor = Kysely<Database> | Transaction<Database>

/**
 * One adapter-projected native field.
 *
 * These become `entity_field_definition` rows with `is_system = TRUE` and `native_column` set. The
 * value tables' `CHECK (field_is_system = FALSE)` keeps native values out of the generic store.
 * A field from `query_fields` can name a compiler expression instead of a physical column.
 */
export interface BoardNativeFieldDescriptor {
  /** Stable field key, independent of the SQL column or expression used to read it. */
  readonly key: string
  readonly name: string
  readonly field_type: BoardEntityFieldType
  readonly native_column: string
  /** Scalar expression used for sorting while the stored value remains the filter/group key. */
  readonly sort_column?: string
  /** The Task compiler can enumerate this field's group options independently of matching rows. */
  readonly task_group_options?: true
}

export interface BoardNativeEntityAdapter {
  /** The `object_ref.object_type` this adapter addresses. */
  readonly object_type: string
  /** The stable `entity_type_definition.key` the seed will use. */
  readonly entity_type_key: string
  readonly name_singular: string
  readonly name_plural: string
  /** The table or view, unqualified; always resolved in `public`. */
  readonly backing_table: string
  /** The single column that renders an object's title. */
  readonly title_column: string
  /**
   * The column a committed read path already falls back to when `title_column` is NULL.
   *
   * Present on exactly the two entries where such a fallback exists in shipped code, so the
   * registry states what the product does instead of a tidier half of it. It is not a second
   * title and not a second identity — the title column is still one column; this names the
   * nullable case someone already had to solve.
   */
  readonly title_fallback_column?: string
  /** Server-owned display composition; it is not a stored native column. */
  readonly display_resolver?: 'contact_name'
  readonly native_fields: readonly BoardNativeFieldDescriptor[]
  /** Additional fields for explicit queries, outside the legacy native row projection. */
  readonly query_fields?: readonly BoardNativeFieldDescriptor[]
}

/**
 * An `object_type` this registry knowingly does NOT adapt in v1, and why.
 *
 * This exists so that "not adapted" is a stated result rather than an absence a caller has to
 * infer from a shorter list. An object type missing from both arrays is a gap; an object type in
 * this one is a decision.
 */
export interface BoardNativeEntityAdapterDeferral {
  readonly object_type: string
  readonly intended_table: string
  readonly reason: string
}

const field = (
  native_column: string,
  name: string,
  field_type: BoardEntityFieldType,
  query?: Pick<BoardNativeFieldDescriptor, 'sort_column' | 'task_group_options'>
): BoardNativeFieldDescriptor =>
  Object.freeze({ key: native_column, name, field_type, native_column, ...query })

/**
 * The v1 registry.
 *
 * The boundary is measured, not chosen by taste: it is exactly the object-type vocabulary
 * `PreparedObjectRegistrationService` already writes into `object_ref` — the thirteen values in
 * `services/prepared-metadata/types.ts` — minus the one that cannot satisfy the registry shape,
 * which are recorded in `BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1` rather than dropped. That
 * vocabulary is the right boundary because `object_ref` is the bridge BRD3 extends, so an object
 * type nothing registers has no refs for a Board to address.
 *
 * `object_ref.object_type` is a plain `TEXT` column with no CHECK constraint, and three other
 * partial lists exist in the tree (`AtomicUnitTypes.ts`, the web citation labels, and
 * `ObjectRelationshipService`'s looser relation vocabulary). None is a superset of the others, and
 * none is authoritative. Contact joined this registry after the separately governed V1
 * type/field registration delta supplied its title field. Every table and column below was read from
 * `scripts/test-db/schema/public-schema.sql` rather than taken from any of those lists.
 */
export const BOARD_NATIVE_CONTACT_ADAPTER_V1: BoardNativeEntityAdapter = Object.freeze({
  object_type: 'contact',
  entity_type_key: 'contact',
  name_singular: 'Contact',
  name_plural: 'Contacts',
  backing_table: 'contact',
  title_column: 'first_name',
  display_resolver: 'contact_name',
  native_fields: Object.freeze([
    field('title_before', 'Title before', 'text'),
    field('first_name', 'First name', 'text'),
    field('last_name', 'Last name', 'text'),
    field('title_after', 'Title after', 'text'),
  ]),
})

/** Additional Task fields seeded as read-only system fields for Board queries. */
export const BOARD_NATIVE_TASK_QUERY_FIELDS_V1: readonly BoardNativeFieldDescriptor[] =
  Object.freeze([
    field('assignee_id', 'Assignee', 'select', { sort_column: 'assignee_name', task_group_options: true }),
    field('status_group', 'Status group', 'select', { task_group_options: true }),
    field('status_id', 'Board status', 'status'),
    field('area_id', 'Area', 'select', { sort_column: 'area_name', task_group_options: true }),
    field('milestone_id', 'Milestone', 'select', { sort_column: 'milestone_name', task_group_options: true }),
    field('category_id', 'Category', 'select', { sort_column: 'category_name', task_group_options: true }),
    field('board_id', 'Board', 'select'),
    field('tag_ids', 'Tags', 'multi_select'),
    field('start_date', 'Start date', 'datetime'),
    field('created_at', 'Created at', 'datetime'),
    field('updated_at', 'Updated at', 'datetime'),
    field('effort_minutes', 'Effort (minutes)', 'number'),
    field('with_agent', 'With a SARA employee', 'checkbox'),
    field('needs_me', 'Needs me', 'checkbox'),
    field('waits_on_my_decision', 'Waits on my decision', 'checkbox'),
    field('acceptance_without_evidence', 'Acceptance without evidence', 'checkbox'),
    field('not_moving', 'Not moving', 'checkbox'),
    field('overdue', 'Overdue', 'checkbox'),
    field('due_in_7_days', 'Due in the next 7 days', 'checkbox'),
    field('not_reviewed', 'Not reviewed', 'checkbox'),
  ])

export const BOARD_NATIVE_TASK_ADAPTER_V1 = Object.freeze({
  object_type: 'task',
  entity_type_key: 'task',
  name_singular: 'Task',
  name_plural: 'Tasks',
  backing_table: 'task',
  title_column: 'title',
  native_fields: Object.freeze([
    field('title', 'Title', 'text'),
    field('description', 'Description', 'text'),
    field('status', 'Status', 'text'),
    field('priority', 'Priority', 'text', { sort_column: 'priority_rank', task_group_options: true }),
    field('due_date', 'Due date', 'datetime'),
    field('completed_at', 'Completed at', 'datetime'),
  ]),
  query_fields: BOARD_NATIVE_TASK_QUERY_FIELDS_V1,
} satisfies BoardNativeEntityAdapter)

export const BOARD_NATIVE_ENTITY_ADAPTERS_V1: readonly BoardNativeEntityAdapter[] = Object.freeze([
  BOARD_NATIVE_TASK_ADAPTER_V1,
  Object.freeze({
    object_type: 'note',
    entity_type_key: 'note',
    name_singular: 'Note',
    name_plural: 'Notes',
    backing_table: 'notes',
    title_column: 'title',
    native_fields: Object.freeze([
      field('title', 'Title', 'text'),
      field('preview_text', 'Preview', 'text'),
      field('word_count', 'Word count', 'number'),
      field('pinned', 'Pinned', 'checkbox'),
    ]),
  }),
  Object.freeze({
    object_type: 'company',
    entity_type_key: 'company',
    name_singular: 'Company',
    name_plural: 'Companies',
    backing_table: 'company',
    title_column: 'name',
    native_fields: Object.freeze([
      field('name', 'Name', 'text'),
      field('industry', 'Industry', 'text'),
      field('website', 'Website', 'url'),
      field('size', 'Size', 'text'),
    ]),
  }),
  Object.freeze({
    object_type: 'initiative',
    entity_type_key: 'initiative',
    name_singular: 'Initiative',
    name_plural: 'Initiatives',
    backing_table: 'initiative',
    // `name`, not `title`. `initiative` is this product's Projects concept and the one object type
    // where the obvious guess is wrong.
    title_column: 'name',
    native_fields: Object.freeze([
      field('name', 'Name', 'text'),
      field('definition', 'Definition', 'text'),
      field('status', 'Status', 'text'),
      field('start_date', 'Start date', 'date'),
      field('end_date', 'End date', 'date'),
      field('target_date', 'Target date', 'date'),
      field('priority', 'Priority', 'number'),
    ]),
  }),
  Object.freeze({
    object_type: 'initiative_goal',
    entity_type_key: 'initiative_goal',
    name_singular: 'Goal',
    name_plural: 'Goals',
    backing_table: 'initiative_goal',
    title_column: 'title',
    native_fields: Object.freeze([
      field('title', 'Title', 'text'),
      field('status', 'Status', 'text'),
      field('start_date', 'Start date', 'date'),
      field('end_date', 'End date', 'date'),
      field('target_value', 'Target value', 'number'),
      field('priority', 'Priority', 'number'),
    ]),
  }),
  Object.freeze({
    object_type: 'initiative_deliverable',
    entity_type_key: 'initiative_deliverable',
    name_singular: 'Deliverable',
    name_plural: 'Deliverables',
    backing_table: 'initiative_deliverable',
    title_column: 'title',
    native_fields: Object.freeze([
      field('title', 'Title', 'text'),
      field('description', 'Description', 'text'),
      field('status', 'Status', 'text'),
      field('due_date', 'Due date', 'date'),
      field('sort_order', 'Sort order', 'number'),
    ]),
  }),
  Object.freeze({
    object_type: 'ai_proposal',
    entity_type_key: 'ai_proposal',
    name_singular: 'Proposal',
    name_plural: 'Proposals',
    backing_table: 'ai_proposal',
    title_column: 'title',
    native_fields: Object.freeze([
      field('title', 'Title', 'text'),
      field('summary', 'Summary', 'text'),
      field('type', 'Type', 'text'),
      field('status', 'Status', 'text'),
      field('accepted_at', 'Accepted at', 'datetime'),
      field('executed_at', 'Executed at', 'datetime'),
    ]),
  }),
  Object.freeze({
    object_type: 'calendar_event',
    entity_type_key: 'calendar_event',
    name_singular: 'Calendar event',
    name_plural: 'Calendar events',
    backing_table: 'calendar_event',
    title_column: 'title',
    native_fields: Object.freeze([
      field('title', 'Title', 'text'),
      field('location', 'Location', 'text'),
      field('start_time', 'Starts at', 'datetime'),
      field('end_time', 'Ends at', 'datetime'),
      field('is_all_day', 'All day', 'checkbox'),
    ]),
  }),
  Object.freeze({
    object_type: 'email_message',
    entity_type_key: 'email_message',
    name_singular: 'Email',
    name_plural: 'Emails',
    backing_table: 'email_message',
    title_column: 'subject',
    native_fields: Object.freeze([
      field('subject', 'Subject', 'text'),
      field('from_email_norm', 'From', 'email'),
      field('sent_at', 'Sent at', 'datetime'),
      field('received_at', 'Received at', 'datetime'),
      field('has_attachments', 'Has attachments', 'checkbox'),
    ]),
  }),
  Object.freeze({
    object_type: 'email_thread',
    entity_type_key: 'email_thread',
    name_singular: 'Email thread',
    name_plural: 'Email threads',
    backing_table: 'email_thread',
    // Both columns are nullable, and AtomicUnitMemoryInspectionService already resolves this
    // subject as coalesce(subject_norm, subject_canonical).
    title_column: 'subject_norm',
    title_fallback_column: 'subject_canonical',
    native_fields: Object.freeze([
      field('subject_norm', 'Subject', 'text'),
      field('subject_canonical', 'Canonical subject', 'text'),
      field('last_message_at', 'Last message at', 'datetime'),
      field('message_count', 'Message count', 'number'),
      field('participant_count', 'Participant count', 'number'),
    ]),
  }),
  Object.freeze({
    object_type: 'asset',
    entity_type_key: 'asset',
    name_singular: 'Asset',
    name_plural: 'Assets',
    backing_table: 'assets',
    // `assets.title` is nullable; `original_filename` is NOT NULL and is what
    // PreparedObjectRegistrationService already falls back to.
    title_column: 'title',
    title_fallback_column: 'original_filename',
    native_fields: Object.freeze([
      field('title', 'Title', 'text'),
      field('description', 'Description', 'text'),
      field('original_filename', 'Original filename', 'text'),
      field('mime', 'MIME type', 'text'),
      field('size_bytes', 'Size in bytes', 'number'),
    ]),
  }),
  BOARD_NATIVE_CONTACT_ADAPTER_V1,
])

export interface BoardNativeContactDisplayParts {
  readonly title_before?: string | null
  readonly first_name?: string | null
  readonly last_name?: string | null
  readonly title_after?: string | null
  readonly nickname?: string | null
  readonly contacts?: {
    readonly email?: string | null
    readonly phone?: string | null
    readonly emails?: readonly { readonly value?: string | null; readonly email?: string | null }[]
  } | null
}

/**
 * Format only data returned by the canonical authorized Contact read path. A missing or denied
 * read supplies null, which deliberately does not become an object id or guessed label. The
 * Titled names match ContactService's formatter; absent names fall back to the Contacts list's
 * nickname, primary email and phone order.
 */
export function resolveBoardNativeContactDisplayTitle(
  contact: BoardNativeContactDisplayParts | null
): string | null {
  if (!contact) return null
  const part = (value: string | null | undefined) => value?.trim() || null
  const name = [
    part(contact.title_before),
    part(contact.first_name),
    part(contact.last_name),
    part(contact.title_after),
  ]
    .filter(Boolean)
    .join(' ')
  return (
    name ||
    part(contact.nickname) ||
    part(contact.contacts?.email) ||
    part(contact.contacts?.emails?.[0]?.value) ||
    part(contact.contacts?.emails?.[0]?.email) ||
    part(contact.contacts?.phone) ||
    null
  )
}

/**
 * The object type in that same registration vocabulary that v1 does NOT adapt, and why.
 *
 * This list exists so that "not adapted" is a stated result rather than an absence a caller has to
 * infer from a shorter list. An object type in neither array is a gap; an object type here is a
 * decision, with the measurement that produced it.
 */
export const BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1: readonly BoardNativeEntityAdapterDeferral[] =
  Object.freeze([
    Object.freeze({
      object_type: 'agent_todo',
      intended_table: 'agent_todos',
      reason:
        'public.agent_todos has no title or name column at all — description is its only text — ' +
        'and it carries no tenant_id, so it cannot satisfy the tenant-composite reference every ' +
        'BRD3 table requires.',
    }),
  ])

const adapterByObjectType = new Map(
  BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => [adapter.object_type, adapter])
)

/** The static `object_type` -> adapter map the contract calls for. */
export function boardNativeEntityAdapter(objectType: string): BoardNativeEntityAdapter | undefined {
  return adapterByObjectType.get(objectType)
}

export function boardNativeEntityAdapterObjectTypes(): readonly string[] {
  return BOARD_NATIVE_ENTITY_ADAPTERS_V1.map((adapter) => adapter.object_type)
}

/**
 * Whether a mapped relation exists.
 *
 * `unknown` is not a nicer word for `absent`. It means the check did not produce an answer, and the
 * whole point of this census is that a caller must never render "this table is missing" when what
 * actually happened is "we could not look". Every `unknown` carries a reason.
 */
export type BoardNativeAdapterTablePresence = 'present' | 'absent' | 'unknown'

export interface BoardNativeAdapterCensusEntry {
  readonly object_type: string
  readonly entity_type_key: string
  readonly backing_table: string
  readonly title_column: string
  readonly native_field_count: number
  readonly table_presence: BoardNativeAdapterTablePresence
  /** Non-null if and only if `table_presence` is `unknown`. */
  readonly unmeasured_reason: string | null
}

/**
 * - `complete`   — every mapped table produced a present/absent answer.
 * - `partial`    — the query ran but did not answer for every table.
 * - `unmeasured` — the census could not run at all; nothing is known about any table.
 */
export type BoardNativeAdapterCensusStatus = 'complete' | 'partial' | 'unmeasured'

export interface BoardNativeAdapterCensus {
  readonly measured_at: string
  readonly status: BoardNativeAdapterCensusStatus
  readonly counts: {
    readonly present: number
    readonly absent: number
    readonly unknown: number
    readonly deferred: number
  }
  readonly adapters: readonly BoardNativeAdapterCensusEntry[]
  readonly deferred: readonly BoardNativeEntityAdapterDeferral[]
}

interface RegclassRow {
  relname: string
  present: boolean | null
}

function describeError(error: unknown): string {
  if (error instanceof Error) return `${error.name}: ${error.message}`
  return String(error)
}

function entry(
  adapter: BoardNativeEntityAdapter,
  table_presence: BoardNativeAdapterTablePresence,
  unmeasured_reason: string | null
): BoardNativeAdapterCensusEntry {
  return {
    object_type: adapter.object_type,
    entity_type_key: adapter.entity_type_key,
    backing_table: adapter.backing_table,
    title_column: adapter.title_column,
    native_field_count: adapter.native_fields.length,
    table_presence,
    unmeasured_reason,
  }
}

/**
 * Report, per mapped table, whether the relation actually exists.
 *
 * One `to_regclass` per registry entry, in one round trip. This is the check the contract's
 * migration seed will use — *"The migration seeds one `entity_type_definition` row per tenant for
 * each registry entry whose physical table actually exists, checked with `to_regclass`. A registry
 * entry with no table is skipped and named in the migration receipt rather than failing the run"* —
 * made available before any migration exists, so the skip list can be read rather than discovered
 * during a run.
 *
 * The function never throws and never returns null on a failed dependency. A failure becomes
 * `status: 'unmeasured'` with every entry `unknown` and the error named, because a caller that gets
 * an exception has to guess, and a caller that gets `absent` has been told something false.
 */
export async function censusBoardNativeEntityAdapters(
  executor: DbExecutor = getDatabase()
): Promise<BoardNativeAdapterCensus> {
  const measured_at = new Date().toISOString()
  const adapters = BOARD_NATIVE_ENTITY_ADAPTERS_V1
  const tables = adapters.map((adapter) => adapter.backing_table)

  let rows: RegclassRow[]
  try {
    const result = await sql<RegclassRow>`
      SELECT candidate.relname AS relname,
             to_regclass('public.' || candidate.relname) IS NOT NULL AS present
      FROM unnest(${tables}::text[]) AS candidate(relname)
    `.execute(executor)
    rows = result.rows
  } catch (error) {
    const reason = `census_query_failed: ${describeError(error)}`
    return {
      measured_at,
      status: 'unmeasured',
      counts: {
        present: 0,
        absent: 0,
        unknown: adapters.length,
        deferred: BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1.length,
      },
      adapters: adapters.map((adapter) => entry(adapter, 'unknown', reason)),
      deferred: BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1,
    }
  }

  const answered = new Map<string, boolean | null>()
  for (const row of rows) answered.set(row.relname, row.present)

  const entries = adapters.map((adapter) => {
    if (!answered.has(adapter.backing_table)) {
      return entry(
        adapter,
        'unknown',
        'census_query_returned_no_row_for_this_table: the query ran but did not answer for this relation'
      )
    }
    const present = answered.get(adapter.backing_table)
    if (typeof present !== 'boolean') {
      return entry(
        adapter,
        'unknown',
        `census_query_returned_non_boolean: ${JSON.stringify(present ?? null)}`
      )
    }
    return entry(adapter, present ? 'present' : 'absent', null)
  })

  const counts = {
    present: entries.filter((item) => item.table_presence === 'present').length,
    absent: entries.filter((item) => item.table_presence === 'absent').length,
    unknown: entries.filter((item) => item.table_presence === 'unknown').length,
    deferred: BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1.length,
  }

  return {
    measured_at,
    status: counts.unknown === 0 ? 'complete' : 'partial',
    counts,
    adapters: entries,
    deferred: BOARD_NATIVE_ENTITY_ADAPTERS_DEFERRED_V1,
  }
}
