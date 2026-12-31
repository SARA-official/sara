import { auditLogService } from './logging/AuditLogService'
import { randomUUID } from 'node:crypto'
import { type Kysely, sql, type Transaction } from 'kysely'
import {
  type BoardEntityField,
  type BoardEntityFieldOption,
  type BoardEntityFieldType,
  type BoardEntitySchemaMode,
  type BoardEntitySchemaResponse,
  type BoardEntityType,
  type BoardEntityTypeDisclosure,
  type BoardFieldRuleCode,
  type BoardFieldScope,
  BoardFieldValueInputSchema,
  BoardStableKeySchema,
  normalizeBoardFieldFormatConfig,
  boardFieldIsRelation,
  boardFieldStoresValueRow,
  boardFieldSupportsOptions,
  boardFieldValueInputColumns,
  boardFieldValueInputOptionKeys,
  evaluateBoardFieldDefinitionRules,
  evaluateBoardFieldValueRules,
} from '@sara/contracts'
import { type Database, getDatabase } from '../config/database'
import { env } from '../config/env'
import { OperationError } from '../utils/errors'
import {
  type BoardNativeEntityTypeEnsurerLike,
  boardNativeEntityTypeEnsurer,
} from './BoardNativeEntityTypeSeed'

type DbExecutor = Kysely<Database> | Transaction<Database>

/**
 * The eight tenant-owned tables the frozen contract names, in the order the three forward
 * migrations create them. The census below asks the database for all eight rather than for the
 * one a given call touches: a half-applied migration set is precisely the "not wired" state the
 * disclosure contract has to be able to name, and answering it per-table would let a read report
 * "no schema" for a database whose registry landed and whose value tables did not.
 */
export const BOARD_ENTITY_SCHEMA_TABLES = [
  'entity_type_definition',
  'custom_entity_record',
  'entity_field_definition',
  'entity_field_option',
  'entity_field_value',
  'entity_field_value_option',
  'board_membership_field_value',
  'board_membership_field_value_option',
] as const

export type BoardEntitySchemaTable = (typeof BOARD_ENTITY_SCHEMA_TABLES)[number]

/**
 * The `to_regclass` census over all eight BRD3 tables, shared by both BRD3 services.
 *
 * It lives here, next to the table list, rather than being written a second time in
 * `EntityValueService`: two census implementations would be two answers to "is the storage
 * present", and the disclosure contract's whole point is that there is one.
 */
export async function hasBoardEntitySchemaStorage(executor: DbExecutor): Promise<boolean> {
  const census = await executor
    .selectNoFrom(
      BOARD_ENTITY_SCHEMA_TABLES.map((table) =>
        sql<string | null>`to_regclass(${`public.${table}`})::text`.as(table)
      )
    )
    .executeTakeFirst()
  if (!census) return false
  const row = census as Record<string, unknown>
  return BOARD_ENTITY_SCHEMA_TABLES.every((table) => Boolean(row[table]))
}

/**
 * The two value tables whose rows carry the optimistic-concurrency token a Board cell edit
 * compares against. Their `*_option` children carry no revision of their own: a child change bumps
 * the parent's revision, so the parent row is the whole token.
 */
export const BOARD_VALUE_REVISION_TABLES = [
  'entity_field_value',
  'board_membership_field_value',
] as const

/**
 * The four triggers the compare-and-set depends on, in the exact shape the revision migration's
 * postcheck (`V20260925002000__board_value_revisions.sql`) verifies: the parent stamp is a BEFORE
 * INSERT OR UPDATE row trigger on `board_value_revision_stamp_v1()`, the child bump an AFTER INSERT
 * OR UPDATE OR DELETE row trigger on `board_value_revision_bump_parent_v1()`. `tgtype` bits: ROW 1,
 * BEFORE 2, INSERT 4, DELETE 8, UPDATE 16.
 */
export const BOARD_VALUE_REVISION_TRIGGERS = [
  {
    table: 'entity_field_value',
    name: 'entity_field_value_value_revision',
    fn: 'board_value_revision_stamp_v1()',
    tgtype: 1 | 2 | 4 | 16,
  },
  {
    table: 'board_membership_field_value',
    name: 'board_membership_field_value_value_revision',
    fn: 'board_value_revision_stamp_v1()',
    tgtype: 1 | 2 | 4 | 16,
  },
  {
    table: 'entity_field_value_option',
    name: 'entity_field_value_option_value_revision',
    fn: 'board_value_revision_bump_parent_v1()',
    tgtype: 1 | 4 | 8 | 16,
  },
  {
    table: 'board_membership_field_value_option',
    name: 'board_membership_field_value_option_value_revision',
    fn: 'board_value_revision_bump_parent_v1()',
    tgtype: 1 | 4 | 8 | 16,
  },
] as const

/** The census column that counts matching, enabled revision triggers. */
export const BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS = 'value_revision_triggers'

/**
 * Whether the compare-and-set a Board cell edit relies on is actually installed.
 *
 * The column alone proves nothing: without the stamp trigger an `UPDATE ... WHERE value_revision =
 * $n` still matches, never advances the revision, and every later writer holding the same token
 * wins — last-write-wins with extra steps. So the census asks for both `value_revision` columns
 * and all four revision triggers, each on its reviewed function and event shape and each enabled
 * (`tgenabled = 'O'`). Relations and functions are resolved with `to_regclass` /
 * `to_regprocedure`, so anything absent is a non-match rather than an error.
 *
 * Lives beside `hasBoardEntitySchemaStorage` for the same reason that census does: one answer to
 * "is this storage present". A census that fails is reported as absent — a write that cannot prove
 * its compare-and-set exists must not run.
 */
export async function hasBoardValueRevisionStorage(executor: DbExecutor): Promise<boolean> {
  const triggerPredicates = BOARD_VALUE_REVISION_TRIGGERS.map(
    (trigger) => sql`(
      trigger_record.tgrelid = to_regclass(${`public.${trigger.table}`})
      AND trigger_record.tgname = ${trigger.name}
      AND trigger_record.tgfoid = to_regprocedure(${`public.${trigger.fn}`})
      AND trigger_record.tgtype = ${trigger.tgtype}
    )`
  )
  let census: unknown
  try {
    census = await executor
      .selectNoFrom([
        ...BOARD_VALUE_REVISION_TABLES.map((table) =>
          sql<boolean>`EXISTS (
            SELECT 1
            FROM pg_catalog.pg_attribute AS attribute
            WHERE attribute.attrelid = to_regclass(${`public.${table}`})
              AND attribute.attname = 'value_revision'
              AND attribute.attnum > 0
              AND NOT attribute.attisdropped
          )`.as(`${table}__value_revision`)
        ),
        sql<number>`(
          SELECT count(*)::int
          FROM pg_catalog.pg_trigger AS trigger_record
          WHERE NOT trigger_record.tgisinternal
            AND trigger_record.tgenabled = 'O'
            AND (${sql.join(triggerPredicates, sql` OR `)})
        )`.as(BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS),
      ])
      .executeTakeFirst()
  } catch {
    return false
  }
  if (!census) return false
  const row = census as Record<string, unknown>
  const columnsPresent = BOARD_VALUE_REVISION_TABLES.every(
    (table) => row[`${table}__value_revision`] === true
  )
  return (
    columnsPresent &&
    Number(row[BOARD_VALUE_REVISION_TRIGGER_CENSUS_ALIAS]) === BOARD_VALUE_REVISION_TRIGGERS.length
  )
}

/** Why a field refuses a direct value write. */
export type BoardFieldValueWriteBlock =
  | 'field_retired'
  | 'system_field'
  | 'relation_field'
  | 'computed_field'

export type BoardFieldValueWriteability =
  | { readonly writable: true; readonly reason: null }
  | { readonly writable: false; readonly reason: BoardFieldValueWriteBlock }

/**
 * Whether a field accepts a direct, single-value write — the schema side of the inline-edit
 * authority rule.
 *
 * The schema owns this answer, not the value service, because every input is a property of the
 * definition: a retired field takes no new values, an adapter-projected native field (`is_system`)
 * is unrepresentable in the value tables (`CHECK (field_is_system = FALSE)`), a `relation` field
 * stores edges in `object_relationship` rather than a value row, and `formula`/`rollup` are
 * computed and stored nowhere. The storage facts come from `@sara/contracts` rather than being
 * restated, so a storage-shape change cannot leave this answer stale.
 */
export function boardFieldValueWriteability(field: {
  readonly field_type: BoardEntityFieldType
  readonly is_system: boolean
  readonly retired_in_schema_version: number | null
}): BoardFieldValueWriteability {
  if (field.retired_in_schema_version !== null) return { writable: false, reason: 'field_retired' }
  if (field.is_system) return { writable: false, reason: 'system_field' }
  if (boardFieldIsRelation(field.field_type)) return { writable: false, reason: 'relation_field' }
  if (!boardFieldStoresValueRow(field.field_type)) {
    return { writable: false, reason: 'computed_field' }
  }
  return { writable: true, reason: null }
}

/**
 * Structurally compatible with `CoreEngineActor`, declared here so the service layer does not
 * depend on the CoreEngine module graph. `automation` and `import` are accepted because the seed
 * and manifest paths use them; only `agent` is fenced.
 */
export type EntitySchemaActorType = 'user' | 'agent' | 'system' | 'automation' | 'import'

export interface EntitySchemaActor {
  readonly type: EntitySchemaActorType
  readonly id: string
}

export interface EntitySchemaFieldOptionInput {
  readonly key: string
  readonly label: string
  readonly color?: string | null
  readonly sort_order?: number
  readonly is_default?: boolean
}

export interface EntitySchemaTitleFieldInput {
  readonly key?: string
  readonly name?: string
}

export interface CreateEntityTypeInput {
  readonly key: string
  readonly name_singular: string
  readonly name_plural: string
  readonly description?: string | null
  readonly icon?: string | null
  readonly color?: string | null
  readonly title_field?: EntitySchemaTitleFieldInput
  readonly expected_schema_version?: number
}

export interface UpdateEntityTypeInput {
  readonly name_singular?: string
  readonly name_plural?: string
  readonly description?: string | null
  readonly icon?: string | null
  readonly color?: string | null
  readonly title_field_id?: string | null
  readonly expected_schema_version?: number
}

export interface CreateFieldInput {
  readonly entity_type_id: string
  readonly expected_schema_version?: number
  readonly board_id?: string | null
  readonly key: string
  readonly name: string
  readonly description?: string | null
  readonly field_type: BoardEntityFieldType
  readonly scope: BoardFieldScope
  readonly is_required?: boolean
  readonly is_unique?: boolean
  readonly default_value?: unknown
  readonly validation_json?: Record<string, unknown>
  readonly config_json?: Record<string, unknown>
  readonly sort_order?: number
  readonly options?: readonly EntitySchemaFieldOptionInput[]
}

export interface UpdateFieldInput {
  readonly expected_schema_version?: number
  readonly name?: string
  readonly description?: string | null
  readonly is_required?: boolean
  readonly is_unique?: boolean
  readonly default_value?: unknown
  readonly validation_json?: Record<string, unknown>
  readonly config_json?: Record<string, unknown>
  readonly sort_order?: number
}

export interface ReadSchemaInput {
  readonly tenantId: string
  readonly boardId?: string | null
  readonly entityTypeIds?: readonly string[]
  readonly includeArchived?: boolean
}

export interface EntityTypeSchemaResult {
  readonly entity_type: BoardEntityType
  readonly fields: readonly BoardEntityField[]
  readonly disclosure: BoardEntityTypeDisclosure
  readonly storage_present: boolean
  readonly mode: BoardEntitySchemaMode
}

/** Canonical server-side capability derivation for an entity-schema field descriptor. */
export function boardEntityFieldCapabilities(
  mode: BoardEntitySchemaMode,
  field: {
    readonly archived_at: Date | string | null
    readonly retired_in_schema_version: number | null
    readonly is_system: boolean
    readonly field_type: BoardEntityFieldType
  }
): Pick<BoardEntityField, 'readable' | 'writable'> {
  const readable = field.archived_at === null && field.retired_in_schema_version === null
  return {
    readable,
    writable:
      readable &&
      mode === 'schema' &&
      !field.is_system &&
      (boardFieldStoresValueRow(field.field_type) || boardFieldIsRelation(field.field_type)),
  }
}

/** Only these two columns of an adapter-projected native field are tenant-mutable. */
const SYSTEM_FIELD_MUTABLE_KEYS = ['name', 'sort_order'] as const

function toIso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function ruleViolation(codes: readonly BoardFieldRuleCode[]): OperationError {
  return new OperationError(
    `Field definition violates the frozen BRD3 contract: ${codes.join(', ')}`,
    'BOARD_FIELD_RULE_VIOLATION',
    400
  )
}

function assertExpectedSchemaVersion(actual: number, expected?: number): void {
  if (expected !== undefined && expected !== actual) {
    throw new OperationError(
      'The entity type schema version changed before this approval was executed',
      'CONFLICT',
      409
    )
  }
}

/**
 * A field's `default_value`, judged when it is authored rather than when the first record trips on
 * it.
 *
 * A default is written by `boards.records.create` through the ordinary value path, so it has to be
 * what that path accepts: a `BoardFieldValueInput` whose populated members are the ones the frozen
 * storage table allows for this `field_type` — the same `evaluateBoardFieldValueRules` a value
 * write is judged by. A unique field cannot have a default at all: the second record created
 * without naming it would collide with the first. `null` (no default) is always admissible.
 * Option-key existence is left to the write, which resolves keys against the live option set.
 */
function assertDefaultValueAuthorable(
  field: { key?: string; field_type: BoardEntityFieldType; is_unique: boolean },
  defaultValue: unknown
): void {
  if (defaultValue === null || defaultValue === undefined) return
  const subject = field.key ? `Field "${field.key}"` : 'This field'
  if (field.is_unique) {
    throw new OperationError(
      `${subject} is unique and cannot carry a default value`,
      'BOARD_FIELD_DEFAULT_ON_UNIQUE',
      400
    )
  }
  const parsed = BoardFieldValueInputSchema.safeParse(defaultValue)
  if (!parsed.success) {
    throw new OperationError(
      `${subject} default_value is not a value write: ${parsed.error.issues.map((issue) => issue.message).join(', ')}`,
      'BOARD_FIELD_DEFAULT_INVALID',
      400
    )
  }
  const violations = evaluateBoardFieldValueRules({
    field_type: field.field_type,
    field_is_system: false,
    populated_columns: boardFieldValueInputColumns(parsed.data),
    option_mapping_count: boardFieldValueInputOptionKeys(parsed.data).length,
    value_date: parsed.data.date ?? null,
    value_date_end: parsed.data.date_end ?? null,
  })
  if (violations.length > 0) {
    throw new OperationError(
      `${subject} default_value does not fit a ${field.field_type} field: ${violations.join(', ')}`,
      'BOARD_FIELD_DEFAULT_INVALID',
      400
    )
  }
}

function assertStableKey(value: string, subject: string): string {
  const parsed = BoardStableKeySchema.safeParse(value)
  if (!parsed.success) {
    throw new OperationError(
      `${subject} is not a valid stable key: ${parsed.error.issues.map((issue) => issue.message).join(', ')}`,
      'BOARD_STABLE_KEY_INVALID',
      400
    )
  }
  return parsed.data
}

/**
 * The schema half of the BRD3 runtime: entity types, field definitions, option sets and the
 * monotonic `schema_version` that ties them together.
 *
 * Three properties are load-bearing and are asserted by the committed static suite rather than
 * left to review:
 *
 * 1. **Every rule comes from `@sara/contracts`.** `evaluateBoardFieldDefinitionRules` is the single
 *    statement of the service-boundary field rules; restating "Board-local fields cannot be
 *    required" here would be a second source of truth for a rule whose whole point is to have one.
 * 2. **Every write is one transaction.** A field create that bumps `schema_version` and inserts an
 *    option set either lands whole or not at all, exactly as the contract requires.
 * 3. **Agent-originated schema writes are fail-closed inside the service.** The executor fences
 *    agent sources too, but a fence that exists only in the executor is one refactor away from
 *    being gone; this one holds even when the intent is invoked directly.
 */
export class EntitySchemaService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly mode: BoardEntitySchemaMode = env.SARA_BOARD_ENTITY_SCHEMA_MODE,
    private readonly nativeEntityTypes: BoardNativeEntityTypeEnsurerLike = boardNativeEntityTypeEnsurer
  ) {}

  get rolloutMode(): BoardEntitySchemaMode {
    return this.mode
  }

  /** `read_only` and `schema` expose the schema; `legacy` exposes nothing. */
  get allowsSchemaReads(): boolean {
    return this.mode === 'read_only' || this.mode === 'schema'
  }

  /** Only `schema` permits a schema mutation. Default is `legacy`, so nothing changes on deploy. */
  get allowsSchemaMutations(): boolean {
    return this.mode === 'schema'
  }

  private assertSchemaReadEnabled(): void {
    if (!this.allowsSchemaReads) {
      throw new OperationError(
        'Board entity schema reads are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is read_only or schema',
        'FEATURE_DISABLED',
        503
      )
    }
  }

  private assertSchemaMutationEnabled(): void {
    if (!this.allowsSchemaMutations) {
      throw new OperationError(
        'Board entity schema mutations are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is schema',
        'FEATURE_DISABLED',
        503
      )
    }
  }

  /**
   * The fail-closed fence the contract states in one sentence: "An agent may read the schema and
   * set values through a governed intent; it may not create or alter an entity type, a field
   * definition, or an option set."
   *
   * It is a deny-list of exactly one actor type rather than an allow-list, so a new non-agent actor
   * type does not silently lose the ability to author schema — and an agent cannot acquire it by
   * arriving under a name this file has never heard of.
   */
  private normalizeFieldConfig(fieldType: BoardEntityFieldType, config: Record<string, unknown>, existing?: Record<string, unknown>): Record<string, unknown> {
    try {
      return normalizeBoardFieldFormatConfig(fieldType, config, existing)
    } catch (error) {
      throw new OperationError(error instanceof Error ? error.message : 'Invalid field display format', 'VALIDATION_ERROR', 400)
    }
  }

  private assertSchemaAuthoringAllowed(actor: EntitySchemaActor): void {
    if (actor.type === 'agent') {
      throw new OperationError(
        'Agents cannot create or alter an entity type, a field definition, or an option set',
        'POLICY_VIOLATION',
        403
      )
    }
  }

  /**
   * Read the schema revision a pending Board schema approval must bind to. The mutation path
   * checks the same revision again under its existing row lock; this read only stamps the
   * approval request with the version the human saw before accepting it.
   */
  async observeApprovalSchemaVersion(
    tenantId: string,
    intent: string,
    payload: Record<string, unknown>
  ): Promise<number> {
    let version: number | undefined
    if (intent === 'boards.entity_types.create') {
      const existing = await this.db
        .selectFrom('entity_type_definition')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('key', '=', String(payload.key ?? ''))
        .executeTakeFirst()
      if (existing) {
        throw new OperationError('An entity type with this key already exists', 'CONFLICT', 409)
      }
      return 0
    }

    if (intent === 'boards.entity_types.update' || intent === 'boards.entity_types.archive') {
      const row = await this.db
        .selectFrom('entity_type_definition')
        .select('schema_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', String(payload.entity_type_id ?? ''))
        .executeTakeFirst()
      version = row?.schema_version
    } else if (intent === 'boards.fields.create') {
      const row = await this.db
        .selectFrom('entity_type_definition')
        .select('schema_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', String(payload.entity_type_id ?? ''))
        .executeTakeFirst()
      version = row?.schema_version
    } else if (
      intent === 'boards.fields.update' ||
      intent === 'boards.fields.archive' ||
      intent === 'boards.field_options.replace'
    ) {
      const row = await this.db
        .selectFrom('entity_field_definition as field')
        .innerJoin(
          'entity_type_definition as entity_type',
          'entity_type.id',
          'field.entity_type_id'
        )
        .select('entity_type.schema_version')
        .where('field.tenant_id', '=', tenantId)
        .where('field.id', '=', String(payload.field_id ?? ''))
        .executeTakeFirst()
      version = row?.schema_version
    } else {
      throw new OperationError('Unsupported Board schema approval intent', 'VALIDATION_ERROR', 400)
    }

    if (typeof version !== 'number') {
      throw new OperationError('Board schema target not found for tenant', 'NOT_FOUND', 404)
    }
    return version
  }

  /** `to_regclass` census over all eight tables. Returns false if any one of them is absent. */
  private async hasSchemaStorage(executor: DbExecutor): Promise<boolean> {
    return hasBoardEntitySchemaStorage(executor)
  }

  private async assertSchemaStorage(executor: DbExecutor): Promise<void> {
    if (!(await this.hasSchemaStorage(executor))) {
      throw new OperationError(
        'Board entity schema storage is not present in this database',
        'SCHEMA_STORAGE_ABSENT',
        503
      )
    }
  }

  private async adapterTablePresent(
    executor: DbExecutor,
    backingTable: string | null
  ): Promise<boolean | null> {
    if (backingTable === null) return null
    const census = await executor
      .selectNoFrom([sql<string | null>`to_regclass(${backingTable})::text`.as('adapter_table')])
      .executeTakeFirst()
    return Boolean(census?.adapter_table)
  }

  // ---------------------------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------------------------

  /**
   * A schema read that never returns null on a failed dependency.
   *
   * `storage_present: false` means the BRD3 tables are not in this database. Per entity type,
   * `disclosure` separately states whether the type resolved, whether its adapter table exists, and
   * which of its fields are retired — so a surface can tell "no fields" from "not loaded" from
   * "not wired" instead of rendering one empty state for all three.
   */
  async readSchema(input: ReadSchemaInput): Promise<BoardEntitySchemaResponse> {
    this.assertSchemaReadEnabled()
    if (!(await this.hasSchemaStorage(this.db))) {
      return {
        storage_present: false,
        mode: this.mode,
        board_id: input.boardId ?? null,
        entity_types: [],
      }
    }

    // A tenant created after the BRD3 migrations holds no native entity types until this runs. It
    // commits its own short write transaction before the reads below and never throws: on failure
    // the read answers exactly what it answered before the seed existed.
    await this.nativeEntityTypes.ensure(this.db, input.tenantId)

    let typeQuery = this.db
      .selectFrom('entity_type_definition')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
    if (!input.includeArchived) typeQuery = typeQuery.where('status', '=', 'active')
    if (input.entityTypeIds && input.entityTypeIds.length > 0) {
      typeQuery = typeQuery.where('id', 'in', [...input.entityTypeIds])
    }
    const typeRows = await typeQuery.orderBy('key', 'asc').execute()

    const entityTypes: BoardEntitySchemaResponse['entity_types'] = []
    for (const typeRow of typeRows) {
      const fields = await this.loadFields(
        this.db,
        input.tenantId,
        typeRow.id,
        input.boardId ?? null
      )
      const adapterPresent = await this.adapterTablePresent(this.db, typeRow.backing_table)
      entityTypes.push({
        entity_type: this.toEntityType(typeRow),
        fields: fields.map((field) => ({ ...field })),
        disclosure: this.buildDisclosure(typeRow, fields, adapterPresent, true),
      })
    }

    return {
      storage_present: true,
      mode: this.mode,
      board_id: input.boardId ?? null,
      entity_types: entityTypes,
    }
  }

  private buildDisclosure(
    typeRow: EntityTypeRow,
    fields: readonly BoardEntityField[],
    adapterTablePresent: boolean | null,
    storagePresent: boolean
  ): BoardEntityTypeDisclosure {
    const retiredFieldKeys = fields
      .filter((field) => field.retired_in_schema_version !== null)
      .map((field) => field.key)
    const unavailableReason: BoardEntityTypeDisclosure['unavailable_reason'] =
      storagePresent === false
        ? 'schema_storage_absent'
        : typeRow.status === 'archived'
          ? 'entity_type_archived'
          : adapterTablePresent === false
            ? 'adapter_table_missing'
            : null
    return {
      entity_type_key: typeRow.key,
      resolved: storagePresent && unavailableReason === null,
      adapter_table_present: adapterTablePresent,
      retired_field_keys: retiredFieldKeys,
      unavailable_reason: unavailableReason,
    }
  }

  private async loadFields(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string,
    boardId: string | null
  ): Promise<BoardEntityField[]> {
    let query = executor
      .selectFrom('entity_field_definition')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', entityTypeId)
    // A Board-scoped read answers object-scoped fields plus that one Board's local fields, and
    // never another Board's. Without the board filter a Board A surface would render Board B's
    // Board-local schema, which is the leak the storage contract makes physically impossible for
    // values and which the read path has to refuse for definitions too.
    query =
      boardId === null
        ? query.where('board_id', 'is', null)
        : query.where((eb) => eb.or([eb('board_id', 'is', null), eb('board_id', '=', boardId)]))
    const rows = await query.orderBy('sort_order', 'asc').orderBy('key', 'asc').execute()
    const fieldIds = rows.map((row) => row.id)
    const options =
      fieldIds.length === 0 ? [] : await this.loadOptions(executor, tenantId, fieldIds)
    const byField = new Map<string, BoardEntityFieldOption[]>()
    for (const option of options) {
      const bucket = byField.get(option.field_definition_id)
      if (bucket) bucket.push(option)
      else byField.set(option.field_definition_id, [option])
    }
    return rows.map((row) => this.toField(row, byField.get(row.id) ?? []))
  }

  private async loadOptions(
    executor: DbExecutor,
    tenantId: string,
    fieldIds: readonly string[]
  ): Promise<BoardEntityFieldOption[]> {
    const rows = await executor
      .selectFrom('entity_field_option')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('field_definition_id', 'in', [...fieldIds])
      .orderBy('sort_order', 'asc')
      .orderBy('key', 'asc')
      .execute()
    return rows.map((row) => ({
      id: row.id,
      field_definition_id: row.field_definition_id,
      key: row.key,
      label: row.label,
      color: row.color,
      sort_order: row.sort_order,
      is_default: row.is_default,
      archived_at: toIso(row.archived_at),
    }))
  }

  private toEntityType(row: EntityTypeRow): BoardEntityType {
    return {
      id: row.id,
      key: row.key,
      name_singular: row.name_singular,
      name_plural: row.name_plural,
      description: row.description,
      icon: row.icon,
      color: row.color,
      entity_kind: row.entity_kind,
      backing_type: row.backing_type,
      backing_object_type: row.backing_object_type,
      backing_table: row.backing_table,
      title_field_id: row.title_field_id,
      schema_version: row.schema_version,
      status: row.status,
      archived_at: toIso(row.archived_at),
    }
  }

  private toField(row: FieldRow, options: readonly BoardEntityFieldOption[]): BoardEntityField {
    const lifecycle = {
      archived_at: toIso(row.archived_at),
      retired_in_schema_version: row.retired_in_schema_version,
      is_system: row.is_system,
      field_type: row.field_type,
    }
    return {
      id: row.id,
      entity_type_id: row.entity_type_id,
      board_id: row.board_id,
      key: row.key,
      name: row.name,
      description: row.description,
      field_type: row.field_type,
      scope: row.scope,
      is_system: row.is_system,
      native_column: row.native_column,
      is_required: row.is_required,
      is_unique: row.is_unique,
      default_value: (row.default_value ?? null) as BoardEntityField['default_value'],
      validation_json: asRecord(row.validation_json),
      config_json: asRecord(row.config_json),
      sort_order: row.sort_order,
      introduced_in_schema_version: row.introduced_in_schema_version,
      retired_in_schema_version: row.retired_in_schema_version,
      archived_at: lifecycle.archived_at,
      ...boardEntityFieldCapabilities(this.mode, lifecycle),
      options: options.map((option) => ({ ...option })),
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Entity type mutations
  // ---------------------------------------------------------------------------------------------

  /**
   * Create a tenant-owned custom entity type and its title field in one transaction.
   *
   * `entity_kind` is not an input. A `system` type is an adapter projection seeded by migration
   * against a physical table; letting a tenant declare one would mint an entity type whose
   * `backing_table` names a table nobody checked, and the contract's
   * `entity_kind = 'system' -> backing_type = 'native_table'` rule would then be satisfied by a
   * lie. Tenant-created types are always `custom` / `generic_record` with both backing columns null.
   */
  async createEntityType(
    tenantId: string,
    input: CreateEntityTypeInput,
    actor: EntitySchemaActor
  ): Promise<EntityTypeSchemaResult> {
    const prepared = this.prepareEntityTypeCreate(input, actor)
    return this.db
      .transaction()
      .execute((trx) => this.createEntityTypeWithPrepared(trx, tenantId, input, prepared))
  }

  /** Create a custom type and required title field inside a caller-owned transaction. */
  async createEntityTypeWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: CreateEntityTypeInput,
    actor: EntitySchemaActor
  ): Promise<EntityTypeSchemaResult> {
    const prepared = this.prepareEntityTypeCreate(input, actor)
    return this.createEntityTypeWithPrepared(trx, tenantId, input, prepared)
  }

  private prepareEntityTypeCreate(
    input: CreateEntityTypeInput,
    actor: EntitySchemaActor
  ): { readonly key: string; readonly titleKey: string } {
    this.assertSchemaMutationEnabled()
    this.assertSchemaAuthoringAllowed(actor)
    if (input.expected_schema_version !== undefined && input.expected_schema_version !== 0) {
      throw new OperationError(
        'The entity type schema version changed before approval',
        'CONFLICT',
        409
      )
    }
    return {
      key: assertStableKey(input.key, 'Entity type key'),
      titleKey: assertStableKey(input.title_field?.key ?? 'title', 'Title field key'),
    }
  }

  private async createEntityTypeWithPrepared(
    trx: Transaction<Database>,
    tenantId: string,
    input: CreateEntityTypeInput,
    prepared: { readonly key: string; readonly titleKey: string }
  ): Promise<EntityTypeSchemaResult> {
    const { key, titleKey } = prepared
    await this.assertSchemaStorage(trx)
    const duplicate = await trx
      .selectFrom('entity_type_definition')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('key', '=', key)
      .executeTakeFirst()
    if (duplicate) {
      throw new OperationError(
        `An entity type with key "${key}" already exists for this tenant`,
        'CONFLICT',
        409
      )
    }

    const entityTypeId = randomUUID()
    const titleFieldId = randomUUID()
    const now = new Date()

    await trx
      .insertInto('entity_type_definition')
      .values({
        id: entityTypeId,
        tenant_id: tenantId,
        key,
        name_singular: input.name_singular.trim(),
        name_plural: input.name_plural.trim(),
        description: input.description ?? null,
        icon: input.icon ?? null,
        color: input.color ?? null,
        entity_kind: 'custom',
        backing_type: 'generic_record',
        backing_object_type: null,
        backing_table: null,
        title_field_id: null,
        schema_version: 1,
        status: 'active',
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()

    const titleDefinition = {
      field_type: 'text' as const,
      scope: 'object' as const,
      board_id: null,
      is_system: false,
      native_column: null,
      is_required: true,
      is_unique: false,
      introduced_in_schema_version: 1,
      retired_in_schema_version: null,
    }
    const violations = evaluateBoardFieldDefinitionRules(titleDefinition)
    if (violations.length > 0) throw ruleViolation(violations)

    await trx
      .insertInto('entity_field_definition')
      .values({
        id: titleFieldId,
        tenant_id: tenantId,
        entity_type_id: entityTypeId,
        board_id: null,
        key: titleKey,
        name: input.title_field?.name?.trim() || 'Title',
        description: null,
        field_type: 'text',
        scope: 'object',
        is_system: false,
        native_column: null,
        is_required: true,
        is_unique: false,
        default_value: null,
        validation_json: {},
        config_json: {},
        sort_order: 0,
        introduced_in_schema_version: 1,
        retired_in_schema_version: null,
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()

    await trx
      .updateTable('entity_type_definition')
      .set({ title_field_id: titleFieldId, updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityTypeId)
      .execute()

    return this.loadResult(trx, tenantId, entityTypeId, null)
  }

  /**
   * Update an entity type's presentation metadata and its title pointer.
   *
   * This does not bump `schema_version`. The contract bumps the version on "any change to its
   * fields or their options"; a name, icon or colour is not a field, and bumping on it would make
   * a manifest re-export look like a schema change to every consumer that compares versions.
   */
  async updateEntityType(
    tenantId: string,
    entityTypeId: string,
    input: UpdateEntityTypeInput,
    actor: EntitySchemaActor
  ): Promise<EntityTypeSchemaResult> {
    this.assertSchemaMutationEnabled()
    this.assertSchemaAuthoringAllowed(actor)

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const current = await this.loadEntityTypeForUpdate(trx, tenantId, entityTypeId)
      assertExpectedSchemaVersion(current.schema_version, input.expected_schema_version)
      if (current.status === 'archived') {
        throw new OperationError('An archived entity type cannot be updated', 'CONFLICT', 409)
      }
      if (input.title_field_id !== undefined && input.title_field_id !== null) {
        const titleField = await trx
          .selectFrom('entity_field_definition')
          .select(['id', 'scope', 'retired_in_schema_version'])
          .where('tenant_id', '=', tenantId)
          .where('entity_type_id', '=', entityTypeId)
          .where('id', '=', input.title_field_id)
          .executeTakeFirst()
        if (!titleField) {
          throw new OperationError(
            'The title field must be a live field of this entity type',
            'NOT_FOUND',
            404
          )
        }
        if (titleField.scope !== 'object' || titleField.retired_in_schema_version !== null) {
          throw new OperationError(
            'The title field must be a live object-scoped field',
            'BOARD_FIELD_RULE_VIOLATION',
            400
          )
        }
      }

      await trx
        .updateTable('entity_type_definition')
        .set({
          ...(input.name_singular === undefined
            ? {}
            : { name_singular: input.name_singular.trim() }),
          ...(input.name_plural === undefined ? {} : { name_plural: input.name_plural.trim() }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.icon === undefined ? {} : { icon: input.icon }),
          ...(input.color === undefined ? {} : { color: input.color }),
          ...(input.title_field_id === undefined ? {} : { title_field_id: input.title_field_id }),
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', entityTypeId)
        .execute()

      return this.loadResult(trx, tenantId, entityTypeId, null)
    })
  }

  /** Archive is `status = 'archived'` plus `archived_at`; the contract has no delete path. */
  async archiveEntityType(
    tenantId: string,
    entityTypeId: string,
    actor: EntitySchemaActor,
    expectedSchemaVersion?: number
  ): Promise<EntityTypeSchemaResult> {
    this.assertSchemaMutationEnabled()
    this.assertSchemaAuthoringAllowed(actor)

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const current = await this.loadEntityTypeForUpdate(trx, tenantId, entityTypeId)
      assertExpectedSchemaVersion(current.schema_version, expectedSchemaVersion)
      if (current.entity_kind === 'system') {
        throw new OperationError(
          'A system entity type is an adapter projection and cannot be archived by a tenant',
          'POLICY_VIOLATION',
          403
        )
      }
      if (current.status === 'archived') {
        return this.loadResult(trx, tenantId, entityTypeId, null)
      }
      const now = new Date()
      await trx
        .updateTable('entity_type_definition')
        .set({ status: 'archived', archived_at: now, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', entityTypeId)
        .execute()
      return this.loadResult(trx, tenantId, entityTypeId, null)
    })
  }

  // ---------------------------------------------------------------------------------------------
  // Field mutations
  // ---------------------------------------------------------------------------------------------

  /**
   * Create a field definition, its option set when it has one, and bump the owning entity type's
   * `schema_version` — all in one transaction, which is the contract's own worked example of the
   * "every write is one transaction" rule.
   */
  async createField(
    tenantId: string,
    input: CreateFieldInput,
    actor: EntitySchemaActor
  ): Promise<EntityTypeSchemaResult> {
    const prepared = this.prepareFieldCreate(input, actor)
    return this.db
      .transaction()
      .execute((trx) => this.createFieldWithPrepared(trx, tenantId, input, prepared))
  }

  /** Create a field and option set inside a caller-owned transaction. */
  async createFieldWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: CreateFieldInput,
    actor: EntitySchemaActor
  ): Promise<EntityTypeSchemaResult> {
    const prepared = this.prepareFieldCreate(input, actor)
    return this.createFieldWithPrepared(trx, tenantId, input, prepared)
  }

  private prepareFieldCreate(
    input: CreateFieldInput,
    actor: EntitySchemaActor
  ): { readonly key: string; readonly options: readonly EntitySchemaFieldOptionInput[] } {
    this.assertSchemaMutationEnabled()
    this.assertSchemaAuthoringAllowed(actor)
    const key = assertStableKey(input.key, 'Field key')
    const options = input.options ?? []
    for (const option of options) assertStableKey(option.key, 'Field option key')
    return { key, options }
  }

  private async createFieldWithPrepared(
    trx: Transaction<Database>,
    tenantId: string,
    input: CreateFieldInput,
    prepared: { readonly key: string; readonly options: readonly EntitySchemaFieldOptionInput[] }
  ): Promise<EntityTypeSchemaResult> {
    const { key, options } = prepared
    await this.assertSchemaStorage(trx)
    const entityType = await this.loadEntityTypeForUpdate(trx, tenantId, input.entity_type_id)
    assertExpectedSchemaVersion(entityType.schema_version, input.expected_schema_version)
    if (entityType.status === 'archived') {
      throw new OperationError(
        'A field cannot be added to an archived entity type',
        'CONFLICT',
        409
      )
    }
    const config = this.normalizeFieldConfig(input.field_type, input.config_json ?? {})
    const nextVersion = entityType.schema_version + 1
    const definition = {
      field_type: input.field_type,
      scope: input.scope,
      board_id: input.board_id ?? null,
      // `is_system` is not an input. Native fields are adapter projections seeded by migration;
      // the governed path can never mint one, so the flag is pinned false here rather than
      // validated after the fact.
      is_system: false,
      native_column: null,
      is_required: input.is_required ?? false,
      is_unique: input.is_unique ?? false,
      introduced_in_schema_version: nextVersion,
      retired_in_schema_version: null,
      has_options: options.length > 0,
    }
    const violations = evaluateBoardFieldDefinitionRules(definition)
    if (violations.length > 0) throw ruleViolation(violations)
    this.assertOptionSetShape(input.field_type, options)
    assertDefaultValueAuthorable(
      { key, field_type: input.field_type, is_unique: definition.is_unique },
      input.default_value
    )

    if (definition.board_id !== null) {
      const board = await trx
        .selectFrom('task_board')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', definition.board_id)
        .where('archived_at', 'is', null)
        .executeTakeFirst()
      if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    }

    const duplicate = await this.findFieldByKey(
      trx,
      tenantId,
      input.entity_type_id,
      definition.board_id,
      key
    )
    if (duplicate) {
      throw new OperationError(
        `A field with key "${key}" already exists in this scope`,
        'CONFLICT',
        409
      )
    }

    const fieldId = randomUUID()
    const now = new Date()
    await trx
      .insertInto('entity_field_definition')
      .values({
        id: fieldId,
        tenant_id: tenantId,
        entity_type_id: input.entity_type_id,
        board_id: definition.board_id,
        key,
        name: input.name.trim(),
        description: input.description ?? null,
        field_type: input.field_type,
        scope: input.scope,
        is_system: false,
        native_column: null,
        is_required: definition.is_required,
        is_unique: definition.is_unique,
        default_value: input.default_value ?? null,
        validation_json: input.validation_json ?? {},
        config_json: config,
        sort_order: input.sort_order ?? 0,
        introduced_in_schema_version: nextVersion,
        retired_in_schema_version: null,
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()

    if (options.length > 0) {
      await this.insertOptions(trx, tenantId, fieldId, options, now)
    }

    await this.bumpSchemaVersion(trx, tenantId, input.entity_type_id, nextVersion, now)
    await auditLogService.logPrincipalMailProvenance(trx, {
      tenantId, tableName: 'entity_field_definition', recordPk: fieldId,
    })
    return this.loadResult(trx, tenantId, input.entity_type_id, definition.board_id)
  }

  /**
   * Update a field definition and bump the owning type's `schema_version`.
   *
   * An `is_system` row accepts exactly `name` and `sort_order`, as the native adapter contract
   * states. Anything else is a tenant mutation of a platform projection and is refused, naming the
   * keys that were refused rather than failing generically.
   */
  async updateField(
    tenantId: string,
    fieldId: string,
    input: UpdateFieldInput,
    actor: EntitySchemaActor
  ): Promise<EntityTypeSchemaResult> {
    this.assertSchemaMutationEnabled()
    this.assertSchemaAuthoringAllowed(actor)

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const field = await this.loadFieldForUpdate(trx, tenantId, fieldId)
      if (field.retired_in_schema_version !== null) {
        throw new OperationError('A retired field cannot be updated', 'CONFLICT', 409)
      }
      const entityType = await this.loadEntityTypeForUpdate(trx, tenantId, field.entity_type_id)
      assertExpectedSchemaVersion(entityType.schema_version, input.expected_schema_version)

      if (field.is_system) {
        const requested = Object.keys(input).filter(
          (candidate) =>
            candidate !== 'expected_schema_version' &&
            (input as Record<string, unknown>)[candidate] !== undefined
        )
        const refused = requested.filter(
          (candidate) => !(SYSTEM_FIELD_MUTABLE_KEYS as readonly string[]).includes(candidate)
        )
        if (refused.length > 0) {
          throw new OperationError(
            `A native adapter field accepts only ${SYSTEM_FIELD_MUTABLE_KEYS.join(' and ')}; refused: ${refused.join(', ')}`,
            'POLICY_VIOLATION',
            403
          )
        }
      }

      const merged = {
        field_type: field.field_type,
        scope: field.scope,
        board_id: field.board_id,
        is_system: field.is_system,
        native_column: field.native_column,
        is_required: input.is_required ?? field.is_required,
        is_unique: input.is_unique ?? field.is_unique,
        introduced_in_schema_version: field.introduced_in_schema_version,
        retired_in_schema_version: null,
      }
      const violations = evaluateBoardFieldDefinitionRules(merged)
      if (violations.length > 0) throw ruleViolation(violations)
      // Judged whenever the update touches either half of the pair, against the merged result: a
      // new default on a unique field, and `is_unique: true` on a field that already has a default,
      // are the same conflict. An update touching neither leaves a legacy default alone.
      if (input.default_value !== undefined || input.is_unique !== undefined) {
        assertDefaultValueAuthorable(
          { key: field.key, field_type: field.field_type, is_unique: merged.is_unique },
          input.default_value === undefined ? field.default_value : input.default_value
        )
      }

      const config = input.config_json === undefined ? undefined : this.normalizeFieldConfig(field.field_type, input.config_json, asRecord(field.config_json))
      const nextVersion = entityType.schema_version + 1
      const now = new Date()
      await trx
        .updateTable('entity_field_definition')
        .set({
          ...(input.name === undefined ? {} : { name: input.name.trim() }),
          ...(input.description === undefined ? {} : { description: input.description }),
          ...(input.is_required === undefined ? {} : { is_required: merged.is_required }),
          ...(input.is_unique === undefined ? {} : { is_unique: merged.is_unique }),
          ...(input.default_value === undefined ? {} : { default_value: input.default_value }),
          ...(input.validation_json === undefined
            ? {}
            : { validation_json: input.validation_json }),
          ...(config === undefined ? {} : { config_json: config }),
          ...(input.sort_order === undefined ? {} : { sort_order: input.sort_order }),
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fieldId)
        .execute()

      await this.bumpSchemaVersion(trx, tenantId, field.entity_type_id, nextVersion, now)
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId, tableName: 'entity_field_definition', recordPk: fieldId,
      })
      return this.loadResult(trx, tenantId, field.entity_type_id, field.board_id)
    })
  }

  /**
   * Retire a field at the next schema version.
   *
   * `retired_in_schema_version` is the version the retirement takes effect at, and the contract
   * requires it to exceed `introduced_in_schema_version` — so a field introduced at the version
   * this call would retire it at is refused rather than written and then rejected by the check.
   */
  async archiveField(
    tenantId: string,
    fieldId: string,
    actor: EntitySchemaActor,
    expectedSchemaVersion?: number
  ): Promise<EntityTypeSchemaResult> {
    this.assertSchemaMutationEnabled()
    this.assertSchemaAuthoringAllowed(actor)

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const field = await this.loadFieldForUpdate(trx, tenantId, fieldId)
      if (field.is_system) {
        throw new OperationError(
          'A native adapter field cannot be retired by a tenant',
          'POLICY_VIOLATION',
          403
        )
      }
      const entityType = await this.loadEntityTypeForUpdate(trx, tenantId, field.entity_type_id)
      assertExpectedSchemaVersion(entityType.schema_version, expectedSchemaVersion)
      if (field.retired_in_schema_version !== null) {
        return this.loadResult(trx, tenantId, field.entity_type_id, field.board_id)
      }
      if (entityType.title_field_id === fieldId) {
        throw new OperationError(
          'The title field of an entity type cannot be retired while it is the title field',
          'CONFLICT',
          409
        )
      }
      const nextVersion = entityType.schema_version + 1
      const violations = evaluateBoardFieldDefinitionRules({
        field_type: field.field_type,
        scope: field.scope,
        board_id: field.board_id,
        is_system: field.is_system,
        native_column: field.native_column,
        is_required: field.is_required,
        is_unique: field.is_unique,
        introduced_in_schema_version: field.introduced_in_schema_version,
        retired_in_schema_version: nextVersion,
      })
      if (violations.length > 0) throw ruleViolation(violations)

      const now = new Date()
      await trx
        .updateTable('entity_field_definition')
        .set({
          retired_in_schema_version: nextVersion,
          archived_at: now,
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fieldId)
        .execute()

      await this.bumpSchemaVersion(trx, tenantId, field.entity_type_id, nextVersion, now)
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId, tableName: 'entity_field_definition', recordPk: fieldId,
      })
      return this.loadResult(trx, tenantId, field.entity_type_id, field.board_id)
    })
  }

  /**
   * Replace a field's option set, addressed by stable `key`.
   *
   * Removed options are **archived, not deleted**. The frozen contract does not settle this, and
   * both readings are defensible; deleting is not, because `entity_field_value.option_id` and both
   * multi-select mapping tables carry composite foreign keys into `entity_field_option`, so a
   * delete of an option a value still references either fails at the database or, with the
   * contract's `ON DELETE CASCADE` from the field, would destroy tenant data through a path the
   * user asked to *replace*. Archiving keeps the value row addressable and keeps the operation
   * idempotent under the stable key. Recorded as an open point in the pull request.
   */
  async replaceFieldOptions(
    tenantId: string,
    fieldId: string,
    options: readonly EntitySchemaFieldOptionInput[],
    actor: EntitySchemaActor,
    expectedSchemaVersion?: number
  ): Promise<EntityTypeSchemaResult> {
    this.assertSchemaMutationEnabled()
    this.assertSchemaAuthoringAllowed(actor)
    for (const option of options) assertStableKey(option.key, 'Field option key')

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const field = await this.loadFieldForUpdate(trx, tenantId, fieldId)
      if (field.is_system) {
        throw new OperationError(
          'A native adapter field has no tenant-owned option set',
          'POLICY_VIOLATION',
          403
        )
      }
      if (field.retired_in_schema_version !== null) {
        throw new OperationError('A retired field cannot take an option set', 'CONFLICT', 409)
      }
      this.assertOptionSetShape(field.field_type, options)
      const violations = evaluateBoardFieldDefinitionRules({
        field_type: field.field_type,
        scope: field.scope,
        board_id: field.board_id,
        is_system: field.is_system,
        native_column: field.native_column,
        is_required: field.is_required,
        is_unique: field.is_unique,
        introduced_in_schema_version: field.introduced_in_schema_version,
        retired_in_schema_version: null,
        has_options: options.length > 0,
      })
      if (violations.length > 0) throw ruleViolation(violations)

      const entityType = await this.loadEntityTypeForUpdate(trx, tenantId, field.entity_type_id)
      assertExpectedSchemaVersion(entityType.schema_version, expectedSchemaVersion)
      const nextVersion = entityType.schema_version + 1
      const now = new Date()

      const existing = await trx
        .selectFrom('entity_field_option')
        .select(['id', 'key'])
        .where('tenant_id', '=', tenantId)
        .where('field_definition_id', '=', fieldId)
        .execute()
      const existingByKey = new Map(existing.map((row) => [row.key, row.id]))
      const requestedKeys = new Set(options.map((option) => option.key))

      for (const [index, option] of options.entries()) {
        const values = {
          label: option.label.trim(),
          color: option.color ?? null,
          sort_order: option.sort_order ?? index,
          is_default: option.is_default ?? false,
          archived_at: null,
          updated_at: now,
        }
        const existingId = existingByKey.get(option.key)
        if (existingId) {
          await trx
            .updateTable('entity_field_option')
            .set(values)
            .where('tenant_id', '=', tenantId)
            .where('id', '=', existingId)
            .execute()
        } else {
          await trx
            .insertInto('entity_field_option')
            .values({
              id: randomUUID(),
              tenant_id: tenantId,
              field_definition_id: fieldId,
              key: option.key,
              created_at: now,
              ...values,
            })
            .execute()
        }
      }

      const removed = existing.filter((row) => !requestedKeys.has(row.key))
      for (const row of removed) {
        await trx
          .updateTable('entity_field_option')
          .set({ archived_at: now, is_default: false, updated_at: now })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', row.id)
          .execute()
      }

      await this.bumpSchemaVersion(trx, tenantId, field.entity_type_id, nextVersion, now)
      await auditLogService.logPrincipalMailProvenance(trx, {
        tenantId, tableName: 'entity_field_definition', recordPk: fieldId,
      })
      return this.loadResult(trx, tenantId, field.entity_type_id, field.board_id)
    })
  }

  // ---------------------------------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------------------------------

  /**
   * `select`, `status` and `multi_select` own options; nothing else does. `status` additionally
   * requires a non-empty set — the contract calls it "a `select` with a required option set", and
   * a status field with no options is a column that can never hold a legal value.
   */
  private assertOptionSetShape(
    fieldType: BoardEntityFieldType,
    options: readonly EntitySchemaFieldOptionInput[]
  ): void {
    if (options.length > 0 && !boardFieldSupportsOptions(fieldType)) {
      throw ruleViolation(['options_unsupported_for_field_type'])
    }
    if (fieldType === 'status' && options.length === 0) {
      throw new OperationError(
        'A status field requires a non-empty option set',
        'BOARD_FIELD_RULE_VIOLATION',
        400
      )
    }
    const keys = new Set<string>()
    for (const option of options) {
      if (keys.has(option.key)) {
        throw new OperationError(
          `Duplicate option key "${option.key}" in one option set`,
          'CONFLICT',
          409
        )
      }
      keys.add(option.key)
    }
    if (options.filter((option) => option.is_default === true).length > 1) {
      throw new OperationError(
        'At most one option per field may be the default',
        'BOARD_FIELD_RULE_VIOLATION',
        400
      )
    }
  }

  private async insertOptions(
    executor: DbExecutor,
    tenantId: string,
    fieldId: string,
    options: readonly EntitySchemaFieldOptionInput[],
    now: Date
  ): Promise<void> {
    await executor
      .insertInto('entity_field_option')
      .values(
        options.map((option, index) => ({
          id: randomUUID(),
          tenant_id: tenantId,
          field_definition_id: fieldId,
          key: option.key,
          label: option.label.trim(),
          color: option.color ?? null,
          sort_order: option.sort_order ?? index,
          is_default: option.is_default ?? false,
          archived_at: null,
          created_at: now,
          updated_at: now,
        }))
      )
      .execute()
  }

  /**
   * Bump `schema_version` to exactly the version the caller computed, guarded by the version it
   * read under `FOR UPDATE`. If another transaction moved the version in between, zero rows update
   * and this throws rather than silently writing a field at a version that no longer exists.
   */
  private async bumpSchemaVersion(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string,
    nextVersion: number,
    now: Date
  ): Promise<void> {
    const result = await executor
      .updateTable('entity_type_definition')
      .set({ schema_version: nextVersion, updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityTypeId)
      .where('schema_version', '=', nextVersion - 1)
      .executeTakeFirst()
    if (Number(result?.numUpdatedRows ?? 0n) !== 1) {
      throw new OperationError(
        'The entity type schema version moved while this change was being applied',
        'CONFLICT',
        409
      )
    }
  }

  private async loadEntityTypeForUpdate(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string
  ): Promise<EntityTypeRow> {
    const row = await executor
      .selectFrom('entity_type_definition')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityTypeId)
      .forUpdate()
      .executeTakeFirst()
    if (!row) throw new OperationError('Entity type not found', 'NOT_FOUND', 404)
    return row as EntityTypeRow
  }

  private async loadFieldForUpdate(
    executor: DbExecutor,
    tenantId: string,
    fieldId: string
  ): Promise<FieldRow> {
    const row = await executor
      .selectFrom('entity_field_definition')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fieldId)
      .forUpdate()
      .executeTakeFirst()
    if (!row) throw new OperationError('Field definition not found', 'NOT_FOUND', 404)
    return row as FieldRow
  }

  private async findFieldByKey(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string,
    boardId: string | null,
    key: string
  ): Promise<{ id: string } | undefined> {
    let query = executor
      .selectFrom('entity_field_definition')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', entityTypeId)
      .where('key', '=', key)
    query =
      boardId === null ? query.where('board_id', 'is', null) : query.where('board_id', '=', boardId)
    return query.executeTakeFirst()
  }

  /**
   * The result every schema mutation returns: the affected entity type, its fields in the scope the
   * write touched, and the disclosure. A caller therefore never has to make a second read to learn
   * what the write produced, and the disclosure travels with the mutation result rather than only
   * with a read that some surface may or may not call.
   */
  private async loadResult(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string,
    boardId: string | null
  ): Promise<EntityTypeSchemaResult> {
    const row = await executor
      .selectFrom('entity_type_definition')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityTypeId)
      .executeTakeFirst()
    if (!row) throw new OperationError('Entity type not found', 'NOT_FOUND', 404)
    const typeRow = row as EntityTypeRow
    const fields = await this.loadFields(executor, tenantId, entityTypeId, boardId)
    const adapterPresent = await this.adapterTablePresent(executor, typeRow.backing_table)
    return {
      entity_type: this.toEntityType(typeRow),
      fields,
      disclosure: this.buildDisclosure(typeRow, fields, adapterPresent, true),
      storage_present: true,
      mode: this.mode,
    }
  }
}

interface EntityTypeRow {
  id: string
  tenant_id: string
  key: string
  name_singular: string
  name_plural: string
  description: string | null
  icon: string | null
  color: string | null
  entity_kind: BoardEntityType['entity_kind']
  backing_type: BoardEntityType['backing_type']
  backing_object_type: string | null
  backing_table: string | null
  title_field_id: string | null
  schema_version: number
  status: BoardEntityType['status']
  archived_at: Date | null
}

interface FieldRow {
  id: string
  tenant_id: string
  entity_type_id: string
  board_id: string | null
  key: string
  name: string
  description: string | null
  field_type: BoardEntityFieldType
  scope: BoardFieldScope
  is_system: boolean
  native_column: string | null
  is_required: boolean
  is_unique: boolean
  default_value: unknown
  validation_json: unknown
  config_json: unknown
  sort_order: number
  introduced_in_schema_version: number
  retired_in_schema_version: number | null
  archived_at: Date | null
}

export const entitySchemaService = new EntitySchemaService()
