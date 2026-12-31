import { randomUUID } from 'node:crypto'
import { type Kysely, sql, type Transaction } from 'kysely'
import {
  BOARD_CUSTOM_RECORD_OBJECT_TYPE,
  BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  BOARD_FIELD_RELATION_TYPE_KEY,
  BOARD_FIELD_VALUE_INPUT_COLUMN_V1,
  BOARD_FIELD_VALUE_INPUT_KEYS_V1,
  type BoardEntityFieldType,
  type BoardEntitySchemaMode,
  type BoardEntityValue,
  type BoardEntityRelationTarget,
  type BoardEntityValuesDisclosure,
  type BoardEntityValuesResponse,
  type BoardFieldScope,
  type BoardFieldValueInput,
  BoardFieldValueInputSchema,
  assertBoardFieldFormatValue,
  type BoardRecordCreatedByType,
  type BoardRelationCardinality,
  BoardStableKeySchema,
  type BoardValueRuleCode,
  type BoardValueStateRuleCode,
  boardFieldIsRelation,
  boardFieldStoresValueRow,
  boardFieldSupportsUnique,
  boardFieldUsesOptionMapping,
  boardFieldValueFromColumns,
  boardFieldValueInputColumns,
  boardFieldValueInputOptionKeys,
  boardRelationCardinalityFromConfig,
  boardRelationTargetEntityTypeKeys,
  evaluateBoardFieldValueRules,
} from '@sara/contracts'
import { type Database, getDatabase } from '../config/database'
import { env } from '../config/env'
import { OperationError } from '../utils/errors'
import { boardMembershipService } from './BoardMembershipService'
import { readMailInquiryDetailSources, type MailInquiryDetailSource } from './leads/MailInquiryDetailRead'
import { readBoardDateOnly } from './boardDateOnly'
import { auditLogService } from './logging/AuditLogService'
import { activeContactPredicate } from './contacts/read/selection/predicate'
import {
  boardFieldValueWriteability,
  type EntitySchemaActor,
  hasBoardEntitySchemaStorage,
  hasBoardValueRevisionStorage,
} from './EntitySchemaService'

type DbExecutor = Kysely<Database> | Transaction<Database>

const CUSTOM_RECORD_AUDIT_SOURCE = 'entity_value_service.custom_record.'
const CUSTOM_RECORD_HISTORY_PAGE_SIZE = 25
const CUSTOM_RECORD_HISTORY_KINDS = [
  'created',
  'record_updated',
  'archived',
  'restored',
  'field_set',
  'field_cleared',
  'relation_changed',
] as const
export type BoardRecordHistoryKind = (typeof CUSTOM_RECORD_HISTORY_KINDS)[number]

const AUDIT_ACTOR_TYPE: Readonly<
  Record<EntitySchemaActor['type'], 'user' | 'ai_employee' | 'system'>
> = {
  user: 'user',
  agent: 'ai_employee',
  system: 'system',
  automation: 'system',
  import: 'system',
}

export interface BoardRecordHistoryEntry {
  readonly id: string
  readonly kind: BoardRecordHistoryKind
  readonly actor: EntitySchemaActor['type']
  readonly occurred_at: string
  readonly field_label: string | null
}

export interface BoardRecordHistoryPage {
  readonly entries: readonly BoardRecordHistoryEntry[]
  readonly next_cursor: string | null
}

/**
 * The value half of the BRD3 runtime: custom records, typed values, Board-local values and
 * relation edges.
 *
 * Four properties are load-bearing and are asserted by the committed suite rather than left to
 * review:
 *
 * 1. **Every shape rule comes from `@sara/contracts`.** `evaluateBoardFieldValueRules` decides
 *    which typed columns a `field_type` may populate, and `BOARD_FIELD_VALUE_INPUT_COLUMN_V1` is
 *    the one place a wire member is turned into a column. Restating either here would be a second
 *    source of truth for the frozen storage table.
 * 2. **These intents are `instant`.** Unlike the seven schema intents, which `executePlan`
 *    currently no-ops because they are not `instant`, everything in this file actually runs when
 *    the rollout mode is raised. The fences are therefore the real thing, not decoration.
 * 3. **Relation values are rows in the singular `object_relationship` graph and nowhere else.**
 *    No value row is ever written for a `relation` field, and no second relation table, column or
 *    registry is introduced — `B03 non_goals[0]`.
 * 4. **Agents may set values but may not author schema.** The contract's sentence is exact: *"An
 *    agent may read the schema and set values through a governed intent; it may not create or
 *    alter an entity type, a field definition, or an option set."* So this service, unlike
 *    `EntitySchemaService`, does **not** refuse an agent actor — and the committed suite asserts
 *    that difference in both directions so it stays a decision rather than an oversight.
 */

/** How an actor's type is recorded on a custom record. `automation` has no separate wire value. */
const RECORD_CREATED_BY_TYPE: Readonly<
  Record<EntitySchemaActor['type'], BoardRecordCreatedByType>
> = Object.freeze({
  user: 'user',
  agent: 'agent',
  system: 'system',
  automation: 'system',
  import: 'import',
})

/**
 * `source_method` for a Board relation edge.
 *
 * A governed relation write by a person is `user_created`. One made by an agent through the same
 * governed intent is `system_confirmed`, not `user_created`: the edge is confirmed rather than
 * inferred, but recording an agent's write as a person's would put a false provenance into a
 * graph whose whole purpose is to carry provenance.
 */
const RELATION_SOURCE_METHOD: Readonly<
  Record<EntitySchemaActor['type'], 'user_created' | 'system_confirmed'>
> = Object.freeze({
  user: 'user_created',
  agent: 'system_confirmed',
  system: 'system_confirmed',
  automation: 'system_confirmed',
  import: 'system_confirmed',
})

/**
 * A runtime field reference: which field, in which scope. The lane's binding decision is that
 * runtime writes address fields by `{ scope, field_id }` — never by a tenant-authored key.
 */
export interface BoardRuntimeFieldRef {
  readonly scope: BoardFieldScope
  readonly field_id: string
}

export interface CreateRecordInitialValue {
  readonly field: BoardRuntimeFieldRef
  readonly value: BoardFieldValueInput
}

export interface CreateRecordInitialRelation {
  readonly field: BoardRuntimeFieldRef
  /** The complete initial target set for this relation field. */
  readonly target_object_ref_ids: readonly string[]
}

export interface CreateRecordInput {
  readonly entity_type_id: string
  readonly title: string
  readonly canonical_key?: string | null
  /** Object-scoped values, and Board-local values for `board_id`'s membership. */
  readonly initial_values?: readonly CreateRecordInitialValue[]
  readonly initial_relations?: readonly CreateRecordInitialRelation[]
  /** A Board the new record is explicitly included on, in the same transaction. */
  readonly board_id?: string
  /** Public Board create compares this under the entity type's FOR SHARE lock. */
  readonly expected_schema_version?: number
}

/**
 * The membership writes that share the record or field value transaction.
 */
export interface RecordBoardMembershipPort {
  readonly allowsExplicitMembershipMutations: boolean
  includeObjectInTransaction(
    executor: Transaction<Database>,
    input: { tenantId: string; boardId: string; objectRefId: string; createdBy: string }
  ): Promise<{ membership_id: string; is_active: boolean }>
  syncObjectContentFilters(
    executor: Transaction<Database>,
    tenantId: string,
    objectRefId: string
  ): Promise<void>
}

export interface UpdateRecordInput {
  readonly board_id?: string
  readonly record_id: string
  readonly expected_record_version: string
  readonly title?: string
  readonly canonical_key?: string | null
}

export interface ArchiveRecordInput {
  readonly board_id?: string
  readonly record_id: string
  readonly expected_record_version: string
}

export type RestoreRecordInput = ArchiveRecordInput

export interface SetObjectValueInput {
  readonly object_ref_id: string
  readonly field_id: string
  /** `null` clears the value. */
  readonly value: BoardFieldValueInput | null
  /** Exact value token observed in the canonical record query; omitted only by legacy callers. */
  readonly expected?: BoardCellValueToken | null
  /** Exact object-type schema revision observed by the client. */
  readonly expected_schema_version?: number
}

export interface SetMembershipValueInput {
  readonly board_id: string
  readonly board_membership_id: string
  readonly field_id: string
  readonly value: BoardFieldValueInput | null
}

export interface SetRelationInput {
  readonly source_object_ref_id: string
  readonly field_id: string
  /** The complete target set for this field. An empty array clears every edge. */
  readonly target_object_ref_ids: readonly string[]
  /**
   * Optional compatibility fence. HTTP writers always supply the complete target set they
   * observed; older internal callers may omit it until they adopt relation CAS.
   */
  readonly expected_target_object_ref_ids?: readonly string[]
  /** Optional surface fence for callers whose canonical read supports only these object types. */
  readonly allowed_target_object_types?: readonly ('task' | 'contact' | 'company')[]
}

export interface SearchRelationTargetsInput {
  readonly tenantId: string
  readonly fieldId: string
  readonly sourceObjectRefId: string
  readonly query: string
  readonly limit: number
}

export interface BoardRelationTargetChoice {
  readonly object_ref_id: string
  readonly entity_type_key: string
  readonly object_type: string
  readonly object_id: string
  readonly label: string
}

export interface ReadObjectValuesInput {
  readonly tenantId: string
  readonly objectRefId: string
  /** Optional Board context for relation disclosure; when present, the source must be included. */
  readonly boardId?: string
  /** Authenticated principal used by the existing tenant-visible-or-owner target policy. */
  readonly principalId?: string
}

export interface ReadMembershipValuesInput {
  readonly tenantId: string
  readonly boardId: string
  readonly boardMembershipId: string
}

export interface ReadBoardRecordInput {
  readonly tenantId: string
  readonly boardId: string
  readonly recordId: string
  /** Explicit recovery read; the default GET still hides archived records. */
  readonly includeArchived?: boolean
  /** Server-derived human request context; absent and non-human reads receive no cell tokens. */
  readonly requesterKind?: 'human' | 'agent' | 'system'
  readonly principalId?: string
  /** History is loaded only when the panel opens its collapsed section. */
  readonly includeHistory?: boolean
  readonly historyCursor?: string
}

export interface ReadObjectRecordInput {
  readonly tenantId: string
  readonly recordId: string
  readonly includeArchived?: boolean
  readonly requesterKind?: 'human' | 'agent' | 'system'
  readonly principalId?: string
  readonly includeHistory?: boolean
  readonly historyCursor?: string
}

export interface BoardRecordEditableCell {
  readonly field_id: string
  readonly scope: BoardFieldScope
  readonly field_type: BoardEntityFieldType
  /** Value and CAS token were observed in the same repeatable-read snapshot. */
  readonly value: BoardFieldValueInput | null
  /** `null` means this cell was observed empty and the CAS create path applies. */
  readonly token: BoardCellValueToken | null
}

export interface BoardCustomRecord {
  readonly id: string
  readonly entity_type_id: string
  readonly title: string
  readonly canonical_key: string | null
  readonly created_by_type: BoardRecordCreatedByType
  readonly created_by_id: string | null
  /** Decimal BIGINT token for record title and lifecycle writes, independent of cell revisions. */
  readonly record_version: string
  readonly archived_at: string | null
}

/**
 * What a record write could and could not answer.
 *
 * `object_ref_present` is measured, not assumed. The frozen contract assigns the record's
 * `object_ref` row to a trigger installed by the migration, and no BRD3 migration exists yet — so
 * a surface must be able to say "the record exists but is not addressable yet" instead of
 * rendering the same empty state it would render for "no records".
 */
export interface EntityRecordResult {
  readonly record: BoardCustomRecord
  readonly object_ref_present: boolean
  readonly object_ref_id: string | null
  readonly storage_present: boolean
  readonly mode: BoardEntitySchemaMode
}

/** A custom record proven to be included on the requested Board. */
export interface BoardRecordDetailResult extends EntityRecordResult {
  readonly board_id: string
  readonly board_membership_id: string
  /** Live, readable relation fields with targets proven addressable in this tenant. */
  readonly relation_targets?: readonly BoardRecordRelationTarget[]
  /** Present only for a human in schema mode with the revision storage fence satisfied. */
  readonly editable_cells?: readonly BoardRecordEditableCell[]
  readonly history?: BoardRecordHistoryPage
  readonly mail_inquiry_sources?: readonly MailInquiryDetailSource[]
}

/** A record detail response without Board-specific membership fields. */
export interface ObjectRecordDetailResult extends EntityRecordResult {
  readonly relation_targets?: readonly BoardRecordRelationTarget[]
  readonly editable_cells?: readonly BoardRecordEditableCell[]
  readonly history?: BoardRecordHistoryPage
  readonly mail_inquiry_sources?: readonly MailInquiryDetailSource[]
}

export interface BoardRecordRelationTarget {
  readonly unresolved_target_count: number
  readonly field_id: string
  readonly targets: readonly (BoardEntityRelationTarget & { readonly label: string })[]
}

export type EntityValueOutcome = 'set' | 'cleared' | 'unchanged'

export interface EntityRecordMembershipResult {
  readonly board_id: string
  readonly board_membership_id: string
  readonly is_active: boolean
}

/** Everything a create wrote beyond the record itself. */
export interface EntityRecordInitialResult {
  /** Named object values, then applied object defaults, then Board-local values and defaults. */
  readonly values: readonly EntityValueResult[]
  readonly relations: readonly EntityRelationResult[]
  /** Keys of the fields whose stored `default_value` was written because the caller named none. */
  readonly defaulted_field_keys: readonly string[]
  readonly membership: EntityRecordMembershipResult | null
}

/**
 * `EntityRecordResult`, plus `initial` when the create wrote or was asked to write anything
 * beyond the record. Absent `initial` is the pre-BRD-M03 response, byte for byte.
 */
export interface EntityRecordCreateResult extends EntityRecordResult {
  readonly initial?: EntityRecordInitialResult
}

export interface EntityValueResult {
  readonly scope: BoardFieldScope
  readonly field_id: string
  readonly field_key: string
  readonly field_type: BoardEntityFieldType
  readonly value_id: string | null
  readonly outcome: EntityValueOutcome
  /** Stable option keys now attached, in write order. Empty for a non-option field. */
  readonly option_keys: readonly string[]
  readonly storage_present: boolean
  readonly mode: BoardEntitySchemaMode
}

export interface EntityRelationResult {
  readonly field_id: string
  readonly field_key: string
  readonly source_object_ref_id: string
  readonly cardinality: BoardRelationCardinality
  readonly target_object_ref_ids: readonly string[]
  readonly added: number
  readonly retained: number
  readonly removed: number
  readonly storage_present: boolean
  readonly mode: BoardEntitySchemaMode
}

/**
 * The optimistic-concurrency token of one Board cell: the value row the client observed and the
 * revision it observed it at. `value_revision` is the `BIGINT` as a decimal string, the same
 * convention `expected_order_version` uses for Board positions.
 */
export interface BoardCellValueToken {
  readonly value_id: string
  readonly value_revision: string
}

/** The runtime reference to a field on a Board: which value table, and which definition. */
export interface BoardCellFieldRef {
  readonly scope: BoardFieldScope
  readonly field_id: string
}

/**
 * One inline cell write.
 *
 * The row is addressed by its Board membership for both scopes: an object-scoped value is written
 * to the membership's own `object_ref`. The membership must be one the Board read path would show —
 * active and included, on a Board that is not archived, over an object reference and (for a task)
 * a task that are not deleted — so a Board surface can only edit a row it can actually display.
 * Every other case, including another tenant's row, is the same `NOT_FOUND`.
 *
 * `expected` is required and has exactly two meanings. A token says "I saw this row at this
 * revision"; `null` says "I saw no value". There is deliberately no third, token-less form: that
 * would be a last-write-wins write, which this path exists to rule out.
 */
export interface WriteCellValueChangeInput {
  readonly field: BoardCellFieldRef
  readonly expected: BoardCellValueToken | null
  /** `null` clears the value. */
  readonly value: BoardFieldValueInput | null
}

export interface WriteCellValueInput extends WriteCellValueChangeInput {
  readonly board_id: string
  readonly board_membership_id: string
}

/** A saved custom Kanban move addresses its select field by a server-resolved Board field id. */
export interface MoveSelectCellInput {
  readonly board_id: string
  readonly board_membership_id: string
  readonly field_id: string
  readonly field_key: string
  readonly expected: BoardCellValueToken | null
  readonly expected_source_option_key: string
  readonly target_option_key: string
}

/** An atomic two-cell update, used to move a Board Timeline range in one transaction. */
export interface WriteCellValuesInput {
  readonly board_id: string
  readonly board_membership_id: string
  readonly changes: readonly [WriteCellValueChangeInput, WriteCellValueChangeInput]
}

/** What a cell holds right now, in the write vocabulary, with the token to write against next. */
export interface BoardCellState {
  readonly token: BoardCellValueToken
  readonly value: BoardFieldValueInput
  readonly option_keys: readonly string[]
  readonly updated_at: string | null
}

export interface BoardCellWriteResult {
  readonly board_id: string
  readonly board_membership_id: string
  readonly object_ref_id: string
  readonly field: BoardCellFieldRef
  readonly field_key: string
  readonly field_type: BoardEntityFieldType
  readonly outcome: EntityValueOutcome
  /** The cell after the write; `null` when it now holds no value (`cleared` / `unchanged`). */
  readonly cell: BoardCellState | null
  readonly mode: BoardEntitySchemaMode
}

/**
 * The cell changed since the client observed it.
 *
 * `current` is what the cell holds now, read after the losing transaction rolled back, so the
 * client can show the other writer's value and retry against its token. It is `null` both when the
 * cell is empty now and when the re-read itself could not answer; the write is refused either way.
 */
export class BoardCellValueConflictError extends OperationError {
  constructor(
    message: string,
    public readonly current: BoardCellState | null
  ) {
    super(message, 'BOARD_VALUE_CONFLICT', 409)
    this.name = 'BoardCellValueConflictError'
  }
}

/** The relation target set changed after the client read it. */
export class BoardRelationConflictError extends OperationError {
  constructor(public readonly current_target_object_ref_ids: readonly string[]) {
    super('Board relation changed since it was read', 'BOARD_RELATION_CONFLICT', 409)
    this.name = 'BoardRelationConflictError'
  }
}

export class BoardRecordVersionConflictError extends OperationError {
  constructor(public readonly current_record_version: string) {
    super('Board record changed since it was read', 'BOARD_RECORD_VERSION_CONFLICT', 409)
    this.name = 'BoardRecordVersionConflictError'
  }
}

/** Raised inside the write transaction; turned into `BoardCellValueConflictError` after rollback. */
export class CellConflictSignal extends Error {}

/** A saved Kanban view compared the cell's real option with its source lane. */
export class BoardSelectMoveSourceConflictError extends Error {
  constructor(
    public readonly fieldKey: string,
    public readonly currentOptionKey: string
  ) {
    super('Board select cell left its source lane')
  }
}

/**
 * The per-cell unique constraints. A `23505` naming one of these is a concurrent insert of the same
 * cell; a `23505` without one is the `is_unique` guard trigger, which is a different sentence.
 */
const CELL_UNIQUE_CONSTRAINTS = new Set([
  'entity_field_value_object_field_unique',
  'board_membership_field_value_membership_field_unique',
])

function isCellUniqueViolation(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const failure = error as { code?: unknown; constraint?: unknown }
  return (
    failure.code === '23505' &&
    typeof failure.constraint === 'string' &&
    CELL_UNIQUE_CONSTRAINTS.has(failure.constraint)
  )
}

/** The same SQL races the standalone Board-cell writer translates after rollback. */
export function isBoardCellWriteConflict(error: unknown): boolean {
  return (
    error instanceof CellConflictSignal ||
    isCellUniqueViolation(error) ||
    isRevisionParentMissing(error)
  )
}

/** The child-bump trigger function of the revision migration; its name is part of its contract. */
const REVISION_BUMP_FUNCTION = 'board_value_revision_bump_parent_v1'

/**
 * The revision migration's child trigger raises `55000` when an option-mapping row finds no parent
 * value row to bump: the row this write was mapping options onto no longer exists, which is the
 * same sentence as a lost race, not a server fault.
 *
 * Only that trigger's `55000` qualifies. PL/pgSQL names the raising function in `where`
 * (`PL/pgSQL function board_value_revision_bump_parent_v1() line N at RAISE`); a driver that drops
 * the context still carries the trigger's own message. Any other `55000` is an object-state fault
 * this write did not cause and stays a 500.
 */
function isRevisionParentMissing(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const failure = error as { code?: unknown; where?: unknown; message?: unknown }
  if (failure.code !== '55000') return false
  if (typeof failure.where === 'string') return failure.where.includes(REVISION_BUMP_FUNCTION)
  return (
    typeof failure.message === 'string' &&
    failure.message.startsWith('Board value revision bump found')
  )
}

/**
 * A deadlock (`40P01`) or serialization failure (`40001`) in the write transaction: the database
 * chose this write as the loser of a concurrent one. That is a lost race, answered like any other
 * — the cell as it is now, and no automatic retry, because a retry would write against a revision
 * the client never saw.
 */
function isConcurrencyAbort(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const code = (error as { code?: unknown }).code
  return code === '40P01' || code === '40001'
}

/** `42703`: a column this write names does not exist — here, only ever `value_revision`. */
function isUndefinedColumn(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  return (error as { code?: unknown }).code === '42703'
}

function valueRevisionStorageAbsent(): OperationError {
  return new OperationError(
    'Board cell edits are unavailable until value revisions are installed in this database',
    'VALUE_REVISION_STORAGE_ABSENT',
    503
  )
}

/** How long a passing revision fence is trusted before it is measured again. */
export const VALUE_REVISION_FENCE_TTL_MS = 60_000

/** Refused rows are one sentence, whatever the reason, so a refusal cannot be used as an oracle. */
function boardRowNotFound(): OperationError {
  return new OperationError('Board row not found', 'NOT_FOUND', 404)
}

/**
 * The `is_unique` guard trigger raises `23505` with no constraint name — it is a `RAISE`, not an
 * index — which is what tells it apart from every constraint-backed duplicate.
 */
function isIsUniqueGuardViolation(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false
  const failure = error as { code?: unknown; constraint?: unknown }
  return (
    failure.code === '23505' && (failure.constraint === undefined || failure.constraint === null)
  )
}

interface CellTarget {
  readonly field: FieldRow
  readonly boardId: string
  readonly membershipId: string
  readonly objectRefId: string
  readonly source: ValueSource
  readonly recordTitle?: { readonly recordId: string; readonly principalId: string }
}

/** The typed value columns of one value row, all of them, always. */
interface ValueColumnPatch {
  value_text: string | null
  value_number: number | null
  value_boolean: boolean | null
  value_date: string | null
  value_datetime: string | null
  value_date_end: string | null
  value_json: null
  option_id: string | null
}

function valueRuleViolation(codes: readonly BoardValueRuleCode[]): OperationError {
  return new OperationError(
    `Value write violates the frozen BRD3 contract: ${codes.join(', ')}`,
    'BOARD_VALUE_RULE_VIOLATION',
    400
  )
}

type EntityValueStateRuleCode =
  | BoardValueStateRuleCode
  | 'duplicate_field'
  | 'date_range_field_required'

function stateRuleViolation(
  code: EntityValueStateRuleCode,
  detail: string,
  statusCode = 400
): OperationError {
  return new OperationError(`${detail} (${code})`, 'BOARD_VALUE_RULE_VIOLATION', statusCode)
}

function groupRows<Row>(rows: readonly Row[], keyOf: (row: Row) => string): Map<string, Row[]> {
  const groups = new Map<string, Row[]>()
  for (const row of rows) {
    const key = keyOf(row)
    const group = groups.get(key)
    if (group) group.push(row)
    else groups.set(key, [row])
  }
  return groups
}

function toIso(value: Date | string | null): string | null {
  if (value === null) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

/**
 * A `date`-typed column read back as `YYYY-MM-DD`.
 *
 * The driver returns a `Date` for a `DATE` column, and `toIso` would turn it into a timestamp,
 * which `BoardFieldValueInputSchema` rejects for `date` and `date_end`. Reading a value back in a
 * shape the write schema refuses would make the read and write vocabularies disagree on the one
 * field type where they are hardest to notice.
 */
function readDateOnly(value: Date | string | null): string | null {
  if (value === null) return null
  return readBoardDateOnly(value)
}

/** Storage absent: nothing about content is known, and nothing about it is claimed. */
function absentStorageDisclosure(): BoardEntityValuesDisclosure {
  return {
    subject_present: false,
    entity_type_key: null,
    field_count: 0,
    value_count: 0,
    fields_without_value_keys: [],
    unavailable_reason: 'schema_storage_absent',
  }
}

/** Storage present, but the read stopped before it could count anything. */
function emptyDisclosure(
  reason: NonNullable<BoardEntityValuesDisclosure['unavailable_reason']>,
  subjectPresent: boolean,
  entityTypeKey: string | null
): BoardEntityValuesDisclosure {
  return {
    subject_present: subjectPresent,
    entity_type_key: entityTypeKey,
    field_count: 0,
    value_count: 0,
    fields_without_value_keys: [],
    unavailable_reason: reason,
  }
}

/**
 * The measured disclosure: how many fields could hold a value, how many do, and which do not.
 *
 * `no_value_carrying_fields` is a distinct reason from a zero-value object on purpose. "This type
 * has no field that stores a value" and "this object has not been given any value yet" look
 * identical in the payload — both are `values: []` — and are opposite answers to a user asking why
 * a detail surface is blank.
 */
function valuesDisclosure(
  entityTypeKey: string,
  fields: readonly { id: string; key: string }[],
  values: readonly BoardEntityValue[]
): BoardEntityValuesDisclosure {
  const withValue = new Set(values.map((value) => value.field_id))
  return {
    subject_present: true,
    entity_type_key: entityTypeKey,
    field_count: fields.length,
    value_count: values.length,
    fields_without_value_keys: fields
      .filter((field) => !withValue.has(field.id))
      .map((field) => field.key),
    unavailable_reason: fields.length === 0 ? 'no_value_carrying_fields' : null,
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * The contract's uniqueness comparison, in TypeScript.
 *
 * *"Comparison is `btrim(lower(value_text))` for `text`, `url` and `email`, and exact for
 * `number`."* This is the pre-check that lets a governed intent name the violation; the
 * authoritative enforcement is the constraint trigger the migration installs, which is why this
 * function is allowed to be a pre-check rather than a guarantee.
 */
function uniqueComparisonKey(
  fieldType: BoardEntityFieldType,
  row: ValueColumnPatch
): string | null {
  if (fieldType === 'number') {
    return row.value_number === null ? null : String(row.value_number)
  }
  return row.value_text === null ? null : row.value_text.trim().toLowerCase()
}

/** `jsonb` literal for a column the driver would otherwise send as a Postgres array literal. */
function jsonbLiteral<T>(value: T) {
  return sql<T>`CAST(${JSON.stringify(value)} AS jsonb)`
}

export class EntityValueService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly mode: BoardEntitySchemaMode = env.SARA_BOARD_ENTITY_SCHEMA_MODE,
    private readonly clock: () => number = Date.now,
    // The shared membership service uses the transaction executor it is handed.
    private readonly membership: RecordBoardMembershipPort = boardMembershipService,
    private readonly audit: Pick<typeof auditLogService, 'logMutation'> = auditLogService
  ) {}

  get rolloutMode(): BoardEntitySchemaMode {
    return this.mode
  }

  /** `read_only` and `schema` expose values; `legacy` exposes nothing. */
  get allowsValueReads(): boolean {
    return this.mode === 'read_only' || this.mode === 'schema'
  }

  /**
   * Only `schema` permits a value mutation.
   *
   * This is the gate that makes slice 6 safe to land while the eight tables exist in no database:
   * the default is `legacy`, and `SARA_BOARD_ENTITY_SCHEMA_MODE` is pinned to `legacy` in every
   * environment by `fixedRuntimeControls`. Unlike the schema intents, which the executor no-ops
   * because they are not `instant`, these intents are `instant` and would otherwise run.
   */
  get allowsValueMutations(): boolean {
    return this.mode === 'schema'
  }

  private assertValueMutationEnabled(): void {
    if (!this.allowsValueMutations) {
      throw new OperationError(
        'Board entity value mutations are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is schema',
        'FEATURE_DISABLED',
        503
      )
    }
  }

  private async assertSchemaStorage(executor: DbExecutor): Promise<void> {
    if (!(await hasBoardEntitySchemaStorage(executor))) {
      throw new OperationError(
        'Board entity schema storage is not present in this database',
        'SCHEMA_STORAGE_ABSENT',
        503
      )
    }
  }

  /**
   * When the revision fence last passed, or `null`. Only a passing answer is kept, and only for
   * `VALUE_REVISION_FENCE_TTL_MS`: the fence covers triggers as well as the column, and a trigger
   * can be disabled without a migration, so a pass is re-measured after a bounded time rather than
   * trusted for the life of the process. A failing answer is never kept, so the path opens as soon
   * as the migration lands, without a restart, and never before it. A `42703` from a write clears
   * the kept pass at once.
   */
  private valueRevisionFencePassedAt: number | null = null

  /** Whether a pass is currently kept. Exposed for the committed suite's cache-transition tests. */
  get valueRevisionFenceCached(): boolean {
    return (
      this.valueRevisionFencePassedAt !== null &&
      this.clock() - this.valueRevisionFencePassedAt < VALUE_REVISION_FENCE_TTL_MS
    )
  }

  /**
   * The inline-edit fail-closed fence: no cell write runs until both value tables carry
   * `value_revision` and all four revision triggers are installed and enabled. Checked before the
   * transaction opens, so a refused write has provably written nothing.
   */
  private async assertValueRevisionStorage(): Promise<void> {
    if (this.valueRevisionFenceCached) return
    this.valueRevisionFencePassedAt = null
    if (await hasBoardValueRevisionStorage(this.db)) {
      this.valueRevisionFencePassedAt = this.clock()
      return
    }
    throw valueRevisionStorageAbsent()
  }

  private assertValueReadEnabled(): void {
    if (!this.allowsValueReads) {
      throw new OperationError(
        'Board entity value reads are disabled until SARA_BOARD_ENTITY_SCHEMA_MODE is read_only or schema',
        'FEATURE_DISABLED',
        503
      )
    }
  }

  /** Audit rows share the caller's transaction; only operation metadata is persisted. */
  private async auditRecordMutation(
    executor: Transaction<Database>,
    tenantId: string,
    recordId: string,
    actor: EntitySchemaActor,
    input: {
      kind: BoardRecordHistoryKind
      action: 'create' | 'update' | 'soft_delete' | 'restore'
      table:
        | 'custom_entity_record'
        | 'entity_field_value'
        | 'board_membership_field_value'
        | 'object_relationship'
      rowId: string
      op: 'I' | 'U' | 'D'
      fieldId?: string
      boardId?: string
      revisions?: readonly { rowId: string; op: 'I' | 'U' | 'D' }[]
    }
  ): Promise<void> {
    await this.audit.logMutation(
      executor,
      {
        tenantId,
        traceId: randomUUID(),
        actorType: AUDIT_ACTOR_TYPE[actor.type],
        actorId: actor.id,
        source: `${CUSTOM_RECORD_AUDIT_SOURCE}${actor.type}`,
      },
      {
        action: input.action,
        entityType: 'custom_entity_record',
        entityId: recordId,
        parentEntityType: input.boardId ? 'task_board' : null,
        parentEntityId: input.boardId ?? null,
        revisions: (input.revisions ?? [{ rowId: input.rowId, op: input.op }]).map((revision) => ({
          tableName: input.table,
          recordPk: revision.rowId,
          op: revision.op,
          ...(revision.op === 'D'
            ? {
                before: {
                  kind: input.kind,
                  ...(input.fieldId ? { field_id: input.fieldId } : {}),
                },
              }
            : {
                after: {
                  kind: input.kind,
                  ...(input.fieldId ? { field_id: input.fieldId } : {}),
                },
              }),
        })),
      }
    )
    if (input.table === 'custom_entity_record') {
      const ref = await executor
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE)
        .where('object_id', '=', recordId)
        .executeTakeFirst()
      if (ref) await this.membership.syncObjectContentFilters(executor, tenantId, ref.id)
    }
  }

  private async auditCustomObjectMutation(
    executor: Transaction<Database>,
    tenantId: string,
    objectRefId: string,
    actor: EntitySchemaActor,
    input: Parameters<EntityValueService['auditRecordMutation']>[4]
  ): Promise<void> {
    const ref = await this.loadObjectRef(executor, tenantId, objectRefId)
    if (ref) await this.membership.syncObjectContentFilters(executor, tenantId, objectRefId)
    if (ref?.object_type !== BOARD_CUSTOM_RECORD_OBJECT_TYPE) return
    await this.auditRecordMutation(executor, tenantId, ref.object_id, actor, input)
  }

  // ---------------------------------------------------------------------------------------------
  // Reads
  // ---------------------------------------------------------------------------------------------

  /** Read a custom record directly, without inventing or requiring a Board membership. */
  async readObjectRecord(input: ReadObjectRecordInput): Promise<ObjectRecordDetailResult> {
    const [detail] = await this.readObjectRecords({ ...input, recordIds: [input.recordId] })
    return detail!
  }

  /** Read an ordered set of custom records in one repeatable-read snapshot. */
  async readObjectRecords(
    input: Omit<ReadObjectRecordInput, 'recordId'> & { readonly recordIds: readonly string[] }
  ): Promise<ObjectRecordDetailResult[]> {
    this.assertValueReadEnabled()
    if (input.recordIds.length === 0) return []
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        await this.assertSchemaStorage(trx)
        const records = await trx
          .selectFrom('custom_entity_record as record')
          .innerJoin('entity_type_definition as entity', (join) => join
            .onRef('entity.tenant_id', '=', 'record.tenant_id')
            .onRef('entity.id', '=', 'record.entity_type_id')
            .on('entity.entity_kind', '=', 'custom')
            .on('entity.backing_type', '=', 'generic_record'))
          .innerJoin('object_ref as ref', (join) => join
            .onRef('ref.tenant_id', '=', 'record.tenant_id')
            .onRef('ref.object_id', '=', 'record.id')
            .onRef('ref.entity_type_definition_id', '=', 'entity.id')
            .on('ref.object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE))
          .selectAll('record')
          .select([
            'entity.status as entity_type_status', 'ref.id as ref_id', 'ref.deleted_at as ref_deleted_at',
            'ref.visibility_scope', 'ref.owner_user_id',
          ])
          .where('record.tenant_id', '=', input.tenantId)
          .where('record.id', '=', sql<string>`any (${input.recordIds}::uuid[])`)
          .where('record.entity_kind', '=', 'custom')
          .execute()
        const byId = new Map(records.map((record) => [record.id, record]))
        const ordered = input.recordIds.map((id) => {
          const record = byId.get(id.toLowerCase())
          if (
            !record ||
            (input.principalId !== undefined && record.visibility_scope !== 'tenant' &&
              record.owner_user_id !== input.principalId) ||
            (record.ref_deleted_at === null) !== (record.archived_at === null) ||
            (!input.includeArchived && record.archived_at !== null)
          ) {
            throw new OperationError('Object record not found', 'NOT_FOUND', 404)
          }
          return record
        })
        const activeRecords = ordered.filter((record) =>
          record.archived_at === null && record.entity_type_status === 'active'
        )
        const relations = await this.readBoardRecordRelationTargetsBatch(
          trx,
          input.tenantId,
          new Map(activeRecords.map((record) => [record.ref_id, record.entity_type_id])),
          input.principalId
        )
        const editEnabled = input.requesterKind === 'human' && this.mode === 'schema' &&
          activeRecords.length > 0 && (await hasBoardValueRevisionStorage(trx))
        const results: ObjectRecordDetailResult[] = []
        for (const record of ordered) {
          const editableCells = editEnabled &&
            record.archived_at === null && record.entity_type_status === 'active'
            ? await this.readObjectRecordEditableCells(trx, input.tenantId, record.entity_type_id, record.ref_id)
            : null
          const history = input.includeHistory
            ? await this.readCustomRecordHistory(
                trx, input.tenantId, null, record.id, record.entity_type_id, input.historyCursor
              )
            : undefined
          const mailSources = await readMailInquiryDetailSources(trx, { ...input, recordId: record.id })
          results.push({
            ...(mailSources.length ? { mail_inquiry_sources: mailSources } : {}),
            record: {
              id: record.id,
              entity_type_id: record.entity_type_id,
              title: record.title,
              canonical_key: record.canonical_key,
              created_by_type: record.created_by_type,
              created_by_id: record.created_by_id,
              record_version: this.recordVersion(record as RecordRow),
              archived_at: toIso(record.archived_at),
            },
            object_ref_present: true,
            object_ref_id: record.ref_id,
            storage_present: true,
            mode: this.mode,
            relation_targets: relations.get(record.ref_id) ?? [],
            ...(history === undefined ? {} : { history }),
            ...(editableCells === null ? {} : { editable_cells: editableCells }),
          })
        }
        return results
      })
  }

  async readBoardRecord(input: ReadBoardRecordInput): Promise<BoardRecordDetailResult> {
    this.assertValueReadEnabled()
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        await this.assertSchemaStorage(trx)
        const missing = () => new OperationError('Board record not found', 'NOT_FOUND', 404)
        const board = await trx
          .selectFrom('task_board')
          .select(['primary_entity_type_id'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.boardId)
          .where('archived_at', 'is', null)
          .executeTakeFirst()
        if (!board?.primary_entity_type_id) throw missing()

        const entityType = await trx
          .selectFrom('entity_type_definition')
          .select(['id'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', board.primary_entity_type_id)
          .where('entity_kind', '=', 'custom')
          .where('backing_type', '=', 'generic_record')
          .where('status', '=', 'active')
          .where('archived_at', 'is', null)
          .executeTakeFirst()
        if (!entityType) throw missing()

        let recordQuery = trx
          .selectFrom('custom_entity_record')
          .selectAll()
          .where('tenant_id', '=', input.tenantId)
          .where('id', '=', input.recordId)
          .where('entity_type_id', '=', entityType.id)
        if (!input.includeArchived) recordQuery = recordQuery.where('archived_at', 'is', null)
        const record = await recordQuery.executeTakeFirst()
        if (!record) throw missing()

        let refQuery = trx
          .selectFrom('object_ref')
          .select(['id', 'deleted_at', 'visibility_scope', 'owner_user_id'])
          .where('tenant_id', '=', input.tenantId)
          .where('object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE)
          .where('object_id', '=', input.recordId)
          .where('entity_type_definition_id', '=', entityType.id)
        if (!input.includeArchived) refQuery = refQuery.where('deleted_at', 'is', null)
        const ref = await refQuery.executeTakeFirst()
        if (
          !ref ||
          (input.principalId !== undefined && ref.visibility_scope !== 'tenant' &&
            ref.owner_user_id !== input.principalId) ||
          (ref.deleted_at === null) !== (record.archived_at === null)
        ) throw missing()

        const membership = await trx
          .selectFrom('board_membership')
          .select(['id'])
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('object_ref_id', '=', ref.id)
          .where('is_active', '=', true)
          .where('resolved_effect', '=', 'include')
          .executeTakeFirst()
        if (!membership) throw missing()

        const editableCells =
          record.archived_at === null &&
          this.mode === 'schema' &&
          input.requesterKind === 'human' &&
          (await hasBoardValueRevisionStorage(trx))
            ? await this.readRecordEditableCells(
                trx,
                input.tenantId,
                entityType.id,
                input.boardId,
                ref.id,
                membership.id
              )
            : null

        const relationTargets =
          record.archived_at === null
            ? await this.readBoardRecordRelationTargets(trx, input.tenantId, entityType.id, ref.id, input.principalId)
            : []
        const history = input.includeHistory
          ? await this.readCustomRecordHistory(
              trx,
              input.tenantId,
              input.boardId,
              record.id,
              entityType.id,
              input.historyCursor
            )
          : undefined

        const mailSources = await readMailInquiryDetailSources(trx, input)
        return {
          ...(mailSources.length ? { mail_inquiry_sources: mailSources } : {}),
          record: {
            id: record.id,
            entity_type_id: record.entity_type_id,
            title: record.title,
            canonical_key: record.canonical_key,
            created_by_type: record.created_by_type,
            created_by_id: record.created_by_id,
            record_version: this.recordVersion(record),
            archived_at: toIso(record.archived_at),
          },
          board_id: input.boardId,
          board_membership_id: membership.id,
          object_ref_present: true,
          object_ref_id: ref.id,
          storage_present: true,
          mode: this.mode,
          relation_targets: relationTargets,
          ...(history === undefined ? {} : { history }),
          ...(editableCells === null ? {} : { editable_cells: editableCells }),
        }
      })
  }

  /**
   * Search only live, tenant-qualified objects admitted by one relation field's target config.
   * The identity bridge is checked after each backing-store search, so an orphaned backing row is
   * never offered as a writable relation target.
   */
  async searchRelationTargets(
    input: SearchRelationTargetsInput
  ): Promise<readonly BoardRelationTargetChoice[]> {
    this.assertValueReadEnabled()
    const query = input.query.trim()
    if (query.length < 1) return []
    const limit = Math.max(1, Math.min(50, input.limit))
    return this.db
      .transaction()
      .setAccessMode('read only')
      .execute(async (trx) => {
        await this.assertSchemaStorage(trx)
        const field = await this.loadField(trx, input.tenantId, input.fieldId)
        if (!boardFieldIsRelation(field.field_type) || field.scope !== 'object') {
          throw new OperationError('Relation field not found', 'NOT_FOUND', 404)
        }
        const sourceRef = await this.assertObjectRefAddressable(
          trx,
          input.tenantId,
          input.sourceObjectRefId,
          false
        )
        await this.assertFieldMatchesObject(trx, input.tenantId, field, sourceRef)
        const activeTypes = await trx
          .selectFrom('entity_type_definition')
          .select(['id', 'key', 'entity_kind', 'backing_object_type'])
          .where('tenant_id', '=', input.tenantId)
          .where('status', '=', 'active')
          .where('archived_at', 'is', null)
          .execute()
        const configured = boardRelationTargetEntityTypeKeys(asRecord(field.config_json))
        const configuredTypes =
          configured === null
            ? activeTypes
            : activeTypes.filter((type) => configured.includes(type.key))
        const types = configuredTypes.filter(
          (type) =>
            type.entity_kind === 'system' &&
            ['task', 'company', 'contact'].includes(type.backing_object_type ?? type.key)
        )
        const pattern = `%${query.replaceAll('\\', '\\\\').replaceAll('%', '\\%').replaceAll('_', '\\_')}%`
        const candidates: Array<{
          entity_type_key: string
          object_type: string
          object_id: string
          label: string
        }> = []
        const nativeKeys = new Set(
          types
            .filter((type) => type.entity_kind === 'system')
            .map((type) => type.backing_object_type ?? type.key)
        )
        if (nativeKeys.has('task')) {
          const rows = await trx
            .selectFrom('task')
            .select(['id', 'title'])
            .where('tenant_id', '=', input.tenantId)
            .where('deleted_at', 'is', null)
            .where('title', 'ilike', pattern)
            .orderBy('title', 'asc')
            .limit(limit)
            .execute()
          candidates.push(
            ...rows.map((row) => ({
              entity_type_key: 'task',
              object_type: 'task',
              object_id: row.id,
              label: row.title,
            }))
          )
        }
        if (nativeKeys.has('company')) {
          const rows = await trx
            .selectFrom('company')
            .select(['id', 'name'])
            .where('tenant_id', '=', input.tenantId)
            .where('name', 'ilike', pattern)
            .orderBy('name', 'asc')
            .limit(limit)
            .execute()
          candidates.push(
            ...rows.map((row) => ({
              entity_type_key: 'company',
              object_type: 'company',
              object_id: row.id,
              label: row.name,
            }))
          )
        }
        if (nativeKeys.has('contact')) {
          const contacts = await sql<{ id: string; label: string }>`
          SELECT p.id::text AS id,
                 COALESCE(
                   NULLIF(BTRIM(CONCAT_WS(' ', p.title_before, p.first_name, p.last_name,
                                              p.title_after)), ''),
                   NULLIF(BTRIM(p.nickname), ''),
                   NULLIF(BTRIM(p.contacts->>'email'), ''),
                   NULLIF(BTRIM(p.contacts->>'phone'), ''),
                   p.id::text
                 ) AS label
          FROM public.contact p
          WHERE p.tenant_id = ${input.tenantId}::uuid
            AND ${activeContactPredicate('p')}
            AND BTRIM(CONCAT_WS(' ', p.title_before, p.first_name, p.last_name,
                                    p.title_after, p.nickname)) ILIKE ${pattern} ESCAPE '\\'
          ORDER BY label ASC, p.id ASC
          LIMIT ${limit}
        `.execute(trx)
          candidates.push(
            ...contacts.rows.map((row) => ({
              entity_type_key: 'contact',
              object_type: 'contact',
              object_id: row.id,
              label: row.label || row.id,
            }))
          )
        }
        const distinct = candidates
          .filter(
            (candidate, index, list) =>
              list.findIndex(
                (item) =>
                  item.object_type === candidate.object_type &&
                  item.object_id === candidate.object_id
              ) === index
          )
          .sort((left, right) => left.label.localeCompare(right.label, 'en'))
          .slice(0, limit)
        if (distinct.length === 0) return []
        const refs = await trx
          .selectFrom('object_ref')
          .select(['id', 'object_type', 'object_id'])
          .where('tenant_id', '=', input.tenantId)
          .where('deleted_at', 'is', null)
          .where(
            'object_id',
            'in',
            distinct.map((candidate) => candidate.object_id)
          )
          .execute()
        const refByIdentity = new Map(
          refs.map((ref) => [`${ref.object_type}:${ref.object_id}`, ref.id])
        )
        return distinct.flatMap((candidate) => {
          const objectRefId = refByIdentity.get(`${candidate.object_type}:${candidate.object_id}`)
          if (!objectRefId || objectRefId === input.sourceObjectRefId) return []
          return [{ object_ref_id: objectRefId, ...candidate }]
        })
      })
  }

  private async readCustomRecordHistory(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string | null,
    recordId: string,
    entityTypeId: string,
    cursor?: string
  ): Promise<BoardRecordHistoryPage> {
    let before: { at: Date; id: string } | null = null
    if (cursor !== undefined) {
      const match =
        /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)\|([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/u.exec(
          cursor
        )
      if (
        !match ||
        Number.isNaN(Date.parse(match[1]!)) ||
        new Date(match[1]!).toISOString() !== match[1]
      ) {
        throw new OperationError('Invalid Board record history cursor', 'VALIDATION_ERROR', 400)
      }
      before = { at: new Date(match[1]!), id: match[2]! }
    }
    let query = trx
      .selectFrom('audit_activity')
      .select([
        'id',
        'created_at',
        'actor_type',
        'source',
        'parent_entity_type',
        'parent_entity_id',
      ])
      .where('tenant_id', '=', tenantId)
      .where('entity_type', '=', 'custom_entity_record')
      .where('entity_id', '=', recordId)
      .where('status', '=', 'success')
      .where('source', 'in', [
        `${CUSTOM_RECORD_AUDIT_SOURCE}user`,
        `${CUSTOM_RECORD_AUDIT_SOURCE}agent`,
        `${CUSTOM_RECORD_AUDIT_SOURCE}system`,
        `${CUSTOM_RECORD_AUDIT_SOURCE}automation`,
        `${CUSTOM_RECORD_AUDIT_SOURCE}import`,
      ])
    if (before)
      query = query.where((eb) =>
        eb.or([
          eb('created_at', '<', before!.at),
          eb.and([eb('created_at', '=', before!.at), eb('id', '<', before!.id)]),
        ])
      )
    const activities = await query
      .orderBy('created_at', 'desc')
      .orderBy('id', 'desc')
      .limit(CUSTOM_RECORD_HISTORY_PAGE_SIZE + 1)
      .execute()
    const page = activities.slice(0, CUSTOM_RECORD_HISTORY_PAGE_SIZE)
    if (page.length === 0) return { entries: [], next_cursor: null }
    const revisions = await trx
      .selectFrom('audit_revisions')
      .distinctOn('activity_id')
      .select(['activity_id', 'table_name', 'before', 'after'])
      .where('tenant_id', '=', tenantId)
      .where(
        'activity_id',
        'in',
        page.map((row) => row.id)
      )
      .orderBy('activity_id', 'asc')
      .orderBy('created_at', 'asc')
      .limit(CUSTOM_RECORD_HISTORY_PAGE_SIZE)
      .execute()
    const revisionByActivity = new Map<string, (typeof revisions)[number]>()
    for (const revision of revisions) {
      if (!revisionByActivity.has(revision.activity_id))
        revisionByActivity.set(revision.activity_id, revision)
    }
    const fieldIds = [
      ...new Set(
        revisions.flatMap((revision) => {
          const metadata = (revision.after ?? revision.before) as Record<string, unknown> | null
          return typeof metadata?.field_id === 'string' &&
            /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(
              metadata.field_id
            )
            ? [metadata.field_id]
            : []
        })
      ),
    ]
    const fields =
      fieldIds.length === 0
        ? []
        : await trx
            .selectFrom('entity_field_definition')
            .select(['id', 'name', 'scope', 'board_id'])
            .where('tenant_id', '=', tenantId)
            .where('entity_type_id', '=', entityTypeId)
            .where('archived_at', 'is', null)
            .where('retired_in_schema_version', 'is', null)
            .where('id', 'in', fieldIds)
            .execute()
    const labelByField = new Map(
      fields
        .filter((field) => field.scope === 'object' || field.board_id === boardId)
        .map((field) => [field.id, field.name])
    )
    const entries: BoardRecordHistoryEntry[] = []
    for (const activity of page) {
      if (activity.parent_entity_type === 'task_board' && activity.parent_entity_id !== boardId)
        continue
      const actor = activity.source.slice(CUSTOM_RECORD_AUDIT_SOURCE.length)
      if (!['user', 'agent', 'system', 'automation', 'import'].includes(actor)) continue
      if (activity.actor_type !== AUDIT_ACTOR_TYPE[actor as EntitySchemaActor['type']]) continue
      const revision = revisionByActivity.get(activity.id)
      const metadata = (revision?.after ?? revision?.before) as Record<string, unknown> | null
      const kind = metadata?.kind
      if (!CUSTOM_RECORD_HISTORY_KINDS.some((candidate) => candidate === kind)) continue
      const table = revision?.table_name
      if (
        (kind === 'created' ||
          kind === 'record_updated' ||
          kind === 'archived' ||
          kind === 'restored') &&
        table !== 'custom_entity_record'
      )
        continue
      if (
        (kind === 'field_set' || kind === 'field_cleared') &&
        table !== 'entity_field_value' &&
        table !== 'board_membership_field_value'
      )
        continue
      if (kind === 'relation_changed' && table !== 'object_relationship') continue
      if (table === 'board_membership_field_value' && activity.parent_entity_id !== boardId)
        continue
      const fieldId = typeof metadata?.field_id === 'string' ? metadata.field_id : null
      entries.push({
        id: activity.id,
        kind: kind as BoardRecordHistoryKind,
        actor: actor as EntitySchemaActor['type'],
        occurred_at: activity.created_at.toISOString(),
        field_label: fieldId ? (labelByField.get(fieldId) ?? null) : null,
      })
    }
    const last = page.at(-1)!
    return {
      entries,
      next_cursor:
        activities.length > CUSTOM_RECORD_HISTORY_PAGE_SIZE
          ? `${last.created_at.toISOString()}|${last.id}`
          : null,
    }
  }

  private async readBoardRecordRelationTargets(
    trx: Transaction<Database>,
    tenantId: string,
    entityTypeId: string,
    sourceObjectRefId: string,
    principalId?: string
  ): Promise<readonly BoardRecordRelationTarget[]> {
    const groups = await this.readBoardRecordRelationTargetsBatch(
      trx, tenantId, new Map([[sourceObjectRefId, entityTypeId]]), principalId
    )
    return groups.get(sourceObjectRefId) ?? []
  }

  private async readBoardRecordRelationTargetsBatch(
    trx: Transaction<Database>,
    tenantId: string,
    sources: ReadonlyMap<string, string>,
    principalId?: string
  ): Promise<Map<string, BoardRecordRelationTarget[]>> {
    if (sources.size === 0) return new Map()
    const fields = await trx
      .selectFrom('entity_field_definition')
      .select(['id', 'entity_type_id', 'config_json'])
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', sql<string>`any (${[...new Set(sources.values())]}::uuid[])`)
      .where('field_type', '=', 'relation')
      .where('scope', '=', 'object')
      .where('board_id', 'is', null)
      .where('archived_at', 'is', null)
      .where('retired_in_schema_version', 'is', null)
      .execute()
    if (fields.length === 0) return new Map()
    const fieldById = new Map(fields.map((field) => [field.id, field]))
    const allowedTargetTypes = new Map(
      fields.map((field) => [
        field.id,
        boardRelationTargetEntityTypeKeys(asRecord(field.config_json)),
      ])
    )
    let edgeQuery = trx
      .selectFrom('object_relationship')
      .select(['source_object_ref_id', 'entity_field_definition_id', 'target_object_ref_id', 'valid_to'])
      .where('tenant_id', '=', tenantId)
      .where('source_object_ref_id', '=', sql<string>`any (${[...sources.keys()]}::uuid[])`)
      .where('relationship_type', '=', BOARD_FIELD_RELATION_TYPE_KEY)
      .where('is_active', '=', true)
      .where('entity_field_definition_id', '=', sql<string>`any (${fields.map((field) => field.id)}::uuid[])`)
    if (principalId !== undefined) edgeQuery = edgeQuery.where('valid_to', 'is', null)
    const edges = (await edgeQuery.execute()).filter((edge) =>
      edge.entity_field_definition_id !== null &&
      fieldById.get(edge.entity_field_definition_id)?.entity_type_id === sources.get(edge.source_object_ref_id)
    )
    const refIds = [...new Set(edges.map((edge) => edge.target_object_ref_id))]
    const authorized = new Map<string, BoardRecordRelationTarget['targets'][number]>()
    const activeNativeTypeByObjectType = new Map<string, { id: string; key: string }>()
    const activeCustomTypeById = new Map<string, { id: string; key: string }>()
    if (refIds.length > 0) {
      const activeTypes = await trx
        .selectFrom('entity_type_definition')
        .select(['id', 'key', 'entity_kind', 'backing_type', 'backing_object_type'])
        .where('tenant_id', '=', tenantId)
        .where('status', '=', 'active')
        .where('archived_at', 'is', null)
        .execute()
      for (const type of activeTypes) {
        const objectType = type.backing_object_type ?? type.key
        if (type.entity_kind === 'system' && type.backing_type === 'native_table' &&
            ['task', 'company', 'contact'].includes(objectType)) {
          activeNativeTypeByObjectType.set(objectType, { id: type.id, key: type.key })
        } else if (type.entity_kind === 'custom' && type.backing_type === 'generic_record') {
          activeCustomTypeById.set(type.id, { id: type.id, key: type.key })
        }
      }
      // Arrays keep the SQL parameter count independent of the number of related objects.
      const refs = await trx
        .selectFrom('object_ref')
        .select([
          'id',
          'object_type',
          'object_id',
          'entity_type_definition_id',
          'visibility_scope',
          'owner_user_id',
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sql<string>`any (${refIds}::uuid[])`)
        .where('deleted_at', 'is', null)
        .execute()
      const idsOf = (type: string) =>
        refs.filter((ref) => ref.object_type === type).map((ref) => ref.object_id)
      const taskIds = idsOf('task')
      const companyIds = idsOf('company')
      const contactIds = idsOf('contact')
      const customIds = idsOf(BOARD_CUSTOM_RECORD_OBJECT_TYPE)
      const [tasks, companies, contacts, customRecords] = await Promise.all([
        taskIds.length === 0
          ? []
          : trx
              .selectFrom('task')
              .select(['id', 'title'])
              .where('tenant_id', '=', tenantId)
              .where('id', '=', sql<string>`any (${taskIds}::uuid[])`)
              .where('deleted_at', 'is', null)
              .execute(),
        companyIds.length === 0
          ? []
          : trx
              .selectFrom('company')
              .select(['id', 'name'])
              .where('tenant_id', '=', tenantId)
              .where('id', '=', sql<string>`any (${companyIds}::uuid[])`)
              .execute(),
        contactIds.length === 0
          ? []
          : sql<{ id: string; label: string }>`select p.id,
            coalesce(
              nullif(btrim(concat_ws(' ', p.title_before, p.first_name, p.last_name,
                                          p.title_after)), ''),
              nullif(btrim(p.nickname), ''),
              nullif(btrim(p.contacts->>'email'), ''),
              nullif(btrim(p.contacts->>'phone'), ''),
              p.id::text
            ) as label
          from public.contact p
          where p.tenant_id = ${tenantId}::uuid
            and p.id = any (${contactIds}::uuid[])
            and ${activeContactPredicate('p')}`
              .execute(trx)
              .then((result) => result.rows),
        customIds.length === 0
          ? []
          : trx
              .selectFrom('custom_entity_record')
              .select(['id', 'entity_type_id', 'title'])
              .where('tenant_id', '=', tenantId)
              .where('id', '=', sql<string>`any (${customIds}::uuid[])`)
              .where('entity_kind', '=', 'custom')
              .where('archived_at', 'is', null)
              .execute(),
      ])
      const live = {
        task: new Map(tasks.map((row) => [row.id, row.title])),
        company: new Map(companies.map((row) => [row.id, row.name])),
        contact: new Map(contacts.map((row) => [row.id, row.label])),
      }
      const customById = new Map(customRecords.map((record) => [record.id, record]))
      for (const ref of refs) {
        if (ref.object_type === BOARD_CUSTOM_RECORD_OBJECT_TYPE) {
          const record = customById.get(ref.object_id)
          const type = ref.entity_type_definition_id === null
            ? undefined : activeCustomTypeById.get(ref.entity_type_definition_id)
          if (!record || !type || record.entity_type_id !== type.id || !record.title.trim() ||
              !(ref.visibility_scope === 'tenant' ||
                (ref.visibility_scope === 'private' && principalId !== undefined &&
                  ref.owner_user_id === principalId))) {
            continue
          }
          authorized.set(ref.id, { object_ref_id: ref.id, object_type: BOARD_CUSTOM_RECORD_OBJECT_TYPE,
            object_id: ref.object_id, entity_type_key: type.key, label: record.title })
          continue
        }
        if (
          principalId !== undefined &&
          ref.visibility_scope !== 'tenant' &&
          ref.owner_user_id !== principalId
        ) {
          continue
        }
        if (principalId !== undefined) {
          const targetType = activeNativeTypeByObjectType.get(ref.object_type)
          if (
            targetType === undefined ||
            (ref.entity_type_definition_id !== null &&
              ref.entity_type_definition_id !== targetType.id)
          ) {
            continue
          }
        }
        if (
          ref.object_type !== 'task' &&
          ref.object_type !== 'company' &&
          ref.object_type !== 'contact'
        )
          continue
        const label = live[ref.object_type].get(ref.object_id)
        if (!label) continue
        authorized.set(ref.id, {
          object_ref_id: ref.id,
          object_type: ref.object_type,
          object_id: ref.object_id,
          label,
        })
      }
    }
    const byField = new Map<string, BoardRecordRelationTarget['targets'][number][]>()
    const unresolvedByField = new Map<string, number>()
    for (const edge of edges) {
      if (edge.entity_field_definition_id === null) continue
      const key = `${edge.source_object_ref_id}:${edge.entity_field_definition_id}`
      if (edge.valid_to === null) {
        unresolvedByField.set(key, (unresolvedByField.get(key) ?? 0) + 1)
      }
      const target = authorized.get(edge.target_object_ref_id)
      if (!target) continue
      if (target.object_type === BOARD_CUSTOM_RECORD_OBJECT_TYPE) {
        const allowed = allowedTargetTypes.get(edge.entity_field_definition_id)
        if (edge.valid_to != null || allowed === undefined ||
            (allowed !== null && !allowed.includes(target.entity_type_key))) continue
      } else if (principalId !== undefined) {
        const targetType = activeNativeTypeByObjectType.get(target.object_type)
        const allowed = allowedTargetTypes.get(edge.entity_field_definition_id)
        if (
          targetType === undefined ||
          allowed === undefined ||
          (allowed !== null && !allowed.includes(targetType.key))
        ) {
          continue
        }
      }
      const targets = byField.get(key) ?? []
      targets.push(target)
      if (edge.valid_to === null) {
        unresolvedByField.set(key, (unresolvedByField.get(key) ?? 0) - 1)
      }
      byField.set(key, targets)
    }
    const fieldsByType = groupRows(fields, (field) => field.entity_type_id)
    return new Map([...sources].map(([source, entityTypeId]) => [
      source,
      (fieldsByType.get(entityTypeId) ?? []).map((field) => {
        const key = `${source}:${field.id}`
        return { field_id: field.id, targets: byField.get(key) ?? [],
          unresolved_target_count: unresolvedByField.get(key) ?? 0 }
      }),
    ]))
  }

  /**
   * Board context narrows an object read to a live Board and the active, included membership that
   * makes the source object visible there. Relation targets intentionally remain tenant-scoped:
   * the existing relation contract permits valid links across Boards.
   */
  private async readActiveObjectBoardMemberships(
    trx: Transaction<Database>,
    tenantId: string,
    boardId: string,
    sourceRefs: readonly ObjectRefRow[],
    liveCustomTitles: ReadonlyMap<string, RecordTitleRow>,
    principalId?: string
  ): Promise<Map<string, string>> {
    const board = await trx
      .selectFrom('task_board')
      .select('primary_entity_type_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', boardId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!board) return new Map()

    const taskIds = sourceRefs.filter((ref) => ref.object_type === 'task').map((ref) => ref.object_id)
    const tasks = taskIds.length === 0 ? [] : await trx
      .selectFrom('task')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sql<string>`any (${taskIds}::uuid[])`)
      .where('deleted_at', 'is', null)
      .execute()
    const liveTaskIds = new Set(tasks.map((task) => task.id))
    const visibleRefs = sourceRefs.filter((ref) =>
      ref.object_type === 'task' ? liveTaskIds.has(ref.object_id)
        : ref.object_type === BOARD_CUSTOM_RECORD_OBJECT_TYPE && liveCustomTitles.has(ref.id) &&
          principalId !== undefined && this.canSeeCustomRecord(ref, principalId) &&
          board.primary_entity_type_id === ref.entity_type_definition_id
    )
    if (visibleRefs.length === 0) return new Map()

    const memberships = await trx
      .selectFrom('board_membership')
      .select(['id', 'object_ref_id'])
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', boardId)
      .where('object_ref_id', '=', sql<string>`any (${visibleRefs.map((ref) => ref.id)}::uuid[])`)
      .where('is_active', '=', true)
      .where('resolved_effect', '=', 'include')
      .execute()
    return new Map(memberships.map((membership) => [membership.object_ref_id, membership.id]))
  }

  private async readRecordEditableCells(
    trx: Transaction<Database>,
    tenantId: string,
    entityTypeId: string,
    boardId: string,
    objectRefId: string,
    membershipId: string
  ): Promise<readonly BoardRecordEditableCell[] | null> {
    const objectFields = await this.loadValueCarryingFields(trx, tenantId, entityTypeId, null)
    const membershipFields = await this.loadValueCarryingFields(
      trx,
      tenantId,
      entityTypeId,
      boardId
    )
    const groups: readonly { fields: readonly ReadFieldRow[]; source: ValueSource }[] = [
      {
        fields: objectFields,
        source: {
          table: 'entity_field_value',
          mappingTable: 'entity_field_value_option',
          column: 'object_ref_id',
          subjectId: objectRefId,
          scope: 'object',
        },
      },
      {
        fields: membershipFields,
        source: {
          table: 'board_membership_field_value',
          mappingTable: 'board_membership_field_value_option',
          column: 'board_membership_id',
          subjectId: membershipId,
          scope: 'board_membership',
        },
      },
    ]
    const cells: BoardRecordEditableCell[] = []
    for (const { fields, source } of groups) {
      const entries = await this.loadValueEntries(trx, tenantId, fields, source)
      const byField = new Map(entries.map((entry) => [entry.value.field_id, entry]))
      for (const field of fields) {
        const entry = byField.get(field.id)
        if (entry && (entry.revision === null || !/^[1-9][0-9]{0,17}$/u.test(entry.revision))) {
          // Never issue a partial token set; the caller may still read metadata without editing.
          return null
        }
        cells.push({
          field_id: field.id,
          scope: source.scope,
          field_type: field.field_type,
          value: entry?.value.value ?? null,
          token: entry ? { value_id: entry.value.value_id, value_revision: entry.revision! } : null,
        })
      }
    }
    return cells
  }

  private async readObjectRecordEditableCells(
    trx: Transaction<Database>,
    tenantId: string,
    entityTypeId: string,
    objectRefId: string
  ): Promise<readonly BoardRecordEditableCell[] | null> {
    const fields = await this.loadValueCarryingFields(trx, tenantId, entityTypeId, null)
    const entries = await this.loadValueEntries(trx, tenantId, fields, {
      table: 'entity_field_value',
      mappingTable: 'entity_field_value_option',
      column: 'object_ref_id',
      subjectId: objectRefId,
      scope: 'object',
    })
    const byField = new Map(entries.map((entry) => [entry.value.field_id, entry]))
    const cells: BoardRecordEditableCell[] = []
    for (const field of fields) {
      const entry = byField.get(field.id)
      if (entry && (entry.revision === null || !/^[1-9][0-9]{0,17}$/u.test(entry.revision))) {
        return null
      }
      cells.push({
        field_id: field.id,
        scope: 'object',
        field_type: field.field_type,
        value: entry?.value.value ?? null,
        token: entry ? { value_id: entry.value.value_id, value_revision: entry.revision! } : null,
      })
    }
    return cells
  }

  /**
   * Object-scoped values for one `object_ref`, with the disclosure a surface needs to read them.
   *
   * Like `EntitySchemaService.readSchema` this never returns null on a failed dependency and never
   * conflates its three "nothing here" cases. Absent storage, an object reference that does not
   * exist, an object whose entity type never resolved, an entity type with no value-carrying
   * field, and a genuine zero-value object are five different sentences; `disclosure` names which
   * one happened and `fields_without_value_keys` states the per-field version of the same
   * question, so "this field has no value" is never inferred from "this field is not in the list".
   */
  async readObjectValues(input: ReadObjectValuesInput): Promise<BoardEntityValuesResponse> {
    const [values] = await this.readObjectValuesBatch({ ...input, objectRefIds: [input.objectRefId] })
    return values!
  }

  /** Read object values and disclosure in the requested order, in one snapshot for the page. */
  async readObjectValuesBatch(
    input: Omit<ReadObjectValuesInput, 'objectRefId'> & { readonly objectRefIds: readonly string[] }
  ): Promise<BoardEntityValuesResponse[]> {
    if (input.boardId !== undefined && input.principalId === undefined) {
      throw new OperationError(
        'An authenticated principal is required for a Board-scoped read',
        'UNAUTHORIZED',
        401
      )
    }
    this.assertValueReadEnabled()
    if (input.objectRefIds.length === 0) return []
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const { tenantId, boardId, principalId, objectRefIds } = input
        const base = (objectRefId: string) => ({
          mode: this.mode,
          scope: 'object' as const,
          board_id: boardId ?? null,
          object_ref_id: objectRefId,
          board_membership_id: null,
        })
        if (!(await hasBoardEntitySchemaStorage(trx))) {
          return objectRefIds.map((id) => ({
            ...base(id),
            storage_present: false,
            values: [],
            disclosure: absentStorageDisclosure(),
          }))
        }

        const refs = (await this.loadObjectRefs(trx, tenantId, objectRefIds))
          .filter((ref) => ref.deleted_at === null)
        const activeContacts = await this.loadActiveContactIds(trx, tenantId,
          refs.filter((ref) => ref.object_type === 'contact').map((ref) => ref.object_id))
        const liveRefs = refs.filter((ref) => ref.object_type !== 'contact' || activeContacts.has(ref.object_id))
        const titles = await this.loadLiveRecordTitles(trx, tenantId,
          liveRefs.filter((ref) => ref.object_type === BOARD_CUSTOM_RECORD_OBJECT_TYPE).map((ref) => ref.id),
          principalId)
        const memberships = boardId === undefined ? new Map<string, string>()
          : await this.readActiveObjectBoardMemberships(trx, tenantId, boardId, liveRefs, titles, principalId)
        const visibleRefs = liveRefs.filter((ref) => boardId === undefined || memberships.has(ref.id))
        const visibleById = new Map(visibleRefs.map((ref) => [ref.id, ref]))
        const types = await this.resolveEntityTypesForRefs(trx, tenantId, visibleRefs)
        const typeByRef = new Map(visibleRefs.map((ref, index) => [ref.id, types[index]]))
        const fieldsByType = await this.loadValueCarryingFieldsBatch(
          trx, tenantId, types.flatMap((type) => type ? [type.id] : []), null)
        const fieldsByRef = new Map(visibleRefs.map((ref) => [
          ref.id, fieldsByType.get(typeByRef.get(ref.id)?.id ?? '') ?? [],
        ]))
        const titleFields = new Map<string, ReadFieldRow>()
        const storedFields = new Map<string, readonly ReadFieldRow[]>()
        for (const ref of visibleRefs) {
          const fields = fieldsByRef.get(ref.id) ?? []
          const title = ref.object_type === BOARD_CUSTOM_RECORD_OBJECT_TYPE
            ? fields.find((field) => field.id === typeByRef.get(ref.id)?.title_field_id && field.field_type === 'text')
            : undefined
          if (title) titleFields.set(ref.id, title)
          storedFields.set(ref.id, fields.filter((field) => field !== title))
        }
        const entriesByRef = await this.loadValueEntriesBatch(trx, tenantId, storedFields, {
          table: 'entity_field_value',
          mappingTable: 'entity_field_value_option',
          column: 'object_ref_id',
          scope: 'object',
        })
        const relationSources = new Map(visibleRefs.flatMap((ref) => {
          const type = typeByRef.get(ref.id)
          return type ? [[ref.id, type.id] as const] : []
        }))
        const relations = boardId === undefined ? undefined : await this.readBoardRecordRelationTargetsBatch(
          trx, tenantId, relationSources, principalId
        )

        return objectRefIds.map((objectRefId) => {
          const id = objectRefId.toLowerCase()
          const ref = visibleById.get(id)
          if (!ref) {
            return {
              ...base(objectRefId),
              storage_present: true,
              values: [],
              disclosure: emptyDisclosure('subject_not_found', false, null),
            }
          }
          const type = typeByRef.get(id)
          if (!type) {
            return {
              ...base(objectRefId),
              storage_present: true,
              values: [],
              disclosure: emptyDisclosure('entity_type_unresolved', true, null),
            }
          }

          const values = (entriesByRef.get(id) ?? []).map((entry) => entry.value)
          const title = titleFields.get(id)
          const record = titles.get(id)
          if (title && record) {
            const cell = this.recordTitleCell(record)
            values.push({
              scope: 'object',
              field_id: title.id,
              field_key: title.key,
              field_type: 'text',
              ...cell.token,
              value: cell.value,
              option_keys: [],
              updated_at: cell.updated_at,
            })
          }
          const relationTargets = relations === undefined ? undefined : (relations.get(id) ?? []).map((group) => ({
            ...group,
            targets: group.targets.map((target) => ({
              ...target,
              label: target.object_type === 'contact' && target.label === target.object_id ? null : target.label,
            })),
          }))
          return {
            ...base(objectRefId),
            board_membership_id: memberships.get(id) ?? null,
            storage_present: true,
            values,
            disclosure: valuesDisclosure(type.key, fieldsByRef.get(id) ?? [], values),
            ...(relationTargets === undefined ? {} : { relation_targets: relationTargets }),
          }
        })
      })
  }

  /**
   * Board-local values for one membership on one Board.
   *
   * The Board filter is not a convenience: `entity_field_definition` carries `board_id`, and a read
   * that omitted it would answer a Board A surface with Board B's Board-local schema — the leak the
   * storage contract makes physically impossible for value rows and which a read path has to refuse
   * for definitions on its own.
   */
  async readMembershipValues(input: ReadMembershipValuesInput): Promise<BoardEntityValuesResponse> {
    this.assertValueReadEnabled()
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const base = {
          mode: this.mode,
          scope: 'board_membership' as const,
          board_id: input.boardId,
          object_ref_id: null,
          board_membership_id: input.boardMembershipId,
        }

        if (!(await hasBoardEntitySchemaStorage(trx))) {
          return {
            ...base,
            storage_present: false,
            values: [],
            disclosure: absentStorageDisclosure(),
          }
        }

        const membership = await trx
          .selectFrom('board_membership')
          .select(['id', 'object_ref_id'])
          .where('tenant_id', '=', input.tenantId)
          .where('board_id', '=', input.boardId)
          .where('id', '=', input.boardMembershipId)
          .executeTakeFirst()
        if (!membership) {
          return {
            ...base,
            storage_present: true,
            values: [],
            disclosure: emptyDisclosure('subject_not_found', false, null),
          }
        }

        const ref = await this.loadObjectRef(trx, input.tenantId, membership.object_ref_id)
        if (
          ref === null ||
          ref.deleted_at !== null ||
          !(await this.contactRefIsActive(trx, input.tenantId, ref))
        ) {
          return {
            ...base,
            storage_present: true,
            values: [],
            disclosure: emptyDisclosure('subject_not_found', false, null),
          }
        }
        const entityType = await this.resolveEntityTypeForRef(trx, input.tenantId, ref)
        if (entityType === null) {
          return {
            ...base,
            storage_present: true,
            values: [],
            disclosure: emptyDisclosure('entity_type_unresolved', true, null),
          }
        }

        const fields = await this.loadValueCarryingFields(
          trx,
          input.tenantId,
          entityType.id,
          input.boardId
        )
        const values = await this.loadValues(trx, input.tenantId, fields, {
          table: 'board_membership_field_value',
          mappingTable: 'board_membership_field_value_option',
          column: 'board_membership_id',
          subjectId: input.boardMembershipId,
          scope: 'board_membership',
        })
        return {
          ...base,
          storage_present: true,
          values,
          disclosure: valuesDisclosure(entityType.key, fields, values),
        }
      })
  }

  /**
   * Live fields of one entity type that can hold a value row, in the given scope.
   *
   * `boardFieldStoresValueRow` decides what "can hold a value row" means, from the frozen storage
   * table — relation and computed fields are excluded because they store no row at all, and
   * `is_system` fields because the value tables' `CHECK (field_is_system = FALSE)` makes a native
   * value row unrepresentable. None of those three facts is restated here.
   */
  private async loadValueCarryingFields(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string,
    boardId: string | null
  ): Promise<ReadFieldRow[]> {
    const byType = await this.loadValueCarryingFieldsBatch(executor, tenantId, [entityTypeId], boardId)
    return byType.get(entityTypeId.toLowerCase()) ?? []
  }

  private async loadValueCarryingFieldsBatch(
    executor: DbExecutor,
    tenantId: string,
    entityTypeIds: readonly string[],
    boardId: string | null
  ): Promise<Map<string, ReadFieldRow[]>> {
    if (entityTypeIds.length === 0) return new Map()
    let query = executor
      .selectFrom('entity_field_definition')
      .select(['id', 'key', 'field_type', 'scope', 'is_system', 'board_id', 'entity_type_id'])
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', sql<string>`any (${[...new Set(entityTypeIds)]}::uuid[])`)
      .where('retired_in_schema_version', 'is', null)
      .where('archived_at', 'is', null)
    query =
      boardId === null
        ? query.where('scope', '=', 'object').where('board_id', 'is', null)
        : query.where('scope', '=', 'board_membership').where('board_id', '=', boardId)
    const rows = await query.orderBy('sort_order', 'asc').orderBy('key', 'asc').execute()
    const valueFields = (rows as (ReadFieldRow & { entity_type_id: string })[]).filter(
      (row) => !row.is_system && boardFieldStoresValueRow(row.field_type)
    )
    return groupRows(valueFields, (row) => row.entity_type_id)
  }

  /** Value rows for one subject, joined to their fields and resolved option keys in three reads. */
  private async loadValues(
    executor: DbExecutor,
    tenantId: string,
    fields: readonly ReadFieldRow[],
    source: ValueSource
  ): Promise<BoardEntityValue[]> {
    const entries = await this.loadValueEntries(executor, tenantId, fields, source)
    return entries.map((entry) => entry.value)
  }

  /**
   * The read `loadValues` performs, on any executor, keeping each row's `value_revision` beside it.
   *
   * The revision stays out of `BoardEntityValue` — that is a frozen read contract — and travels
   * beside it instead, so the cell write reads its result back through the same projection the
   * value reads use rather than through a second one. `revision` is `null` on a database whose
   * revision migration has not been applied; only the cell write, which has proved the column
   * present first, reads it.
   */
  private async loadValueEntries(
    executor: DbExecutor,
    tenantId: string,
    fields: readonly ReadFieldRow[],
    source: ValueSource
  ): Promise<Array<{ value: BoardEntityValue; revision: string | null }>> {
    const entries = await this.loadValueEntriesBatch(
      executor, tenantId, new Map([[source.subjectId, fields]]), source
    )
    return entries.get(source.subjectId.toLowerCase()) ?? []
  }

  private async loadValueEntriesBatch(
    executor: DbExecutor,
    tenantId: string,
    fieldsBySubject: ReadonlyMap<string, readonly ReadFieldRow[]>,
    source: Omit<ValueSource, 'subjectId'>
  ): Promise<Map<string, Array<{ value: BoardEntityValue; revision: string | null }>>> {
    const fieldIds = new Set([...fieldsBySubject.values()].flatMap((fields) => fields.map((field) => field.id)))
    if (fieldIds.size === 0) return new Map()
    const rows = (await executor
      .selectFrom(source.table)
      .selectAll()
      .select(sql<string>`${sql.ref(source.column)}`.as('subject_id'))
      .where('tenant_id', '=', tenantId)
      .where(source.column, '=', sql<string>`any (${[...fieldsBySubject.keys()]}::uuid[])`)
      .where('field_definition_id', '=', sql<string>`any (${[...fieldIds]}::uuid[])`)
      .execute()) as (ValueReadRow & { subject_id: string })[]
    if (rows.length === 0) return new Map()

    const mappingRows = (await executor
      .selectFrom(source.mappingTable)
      .select(['value_id', 'option_id', 'sort_order'])
      .where('tenant_id', '=', tenantId)
      .where('value_id', '=', sql<string>`any (${rows.map((row) => row.id)}::uuid[])`)
      .execute()) as Array<{ value_id: string; option_id: string; sort_order: number }>

    const optionIds = new Set<string>()
    for (const row of rows) if (row.option_id !== null) optionIds.add(row.option_id)
    for (const row of mappingRows) optionIds.add(row.option_id)
    const optionKeyById = new Map<string, string>()
    if (optionIds.size > 0) {
      const optionRows = (await executor
        .selectFrom('entity_field_option')
        .select(['id', 'key'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sql<string>`any (${[...optionIds]}::uuid[])`)
        .execute()) as Array<{ id: string; key: string }>
      for (const row of optionRows) optionKeyById.set(row.id, row.key)
    }

    const mappingByValue = new Map<string, Array<{ option_id: string; sort_order: number }>>()
    for (const row of mappingRows) {
      const bucket = mappingByValue.get(row.value_id)
      if (bucket) bucket.push(row)
      else mappingByValue.set(row.value_id, [row])
    }

    const rowsBySubject = groupRows(rows, (row) => row.subject_id)
    return new Map([...fieldsBySubject].map(([subjectId, fields]) => {
      const id = subjectId.toLowerCase()
      const byField = new Map((rowsBySubject.get(id) ?? []).map((row) => [row.field_definition_id, row]))
      const values: Array<{ value: BoardEntityValue; revision: string | null }> = []
      for (const field of fields) {
        const row = byField.get(field.id)
        if (!row) continue
        const optionKeys = boardFieldUsesOptionMapping(field.field_type)
          ? [...(mappingByValue.get(row.id) ?? [])]
              .sort((left, right) => left.sort_order - right.sort_order)
              .map((entry) => optionKeyById.get(entry.option_id))
              .filter((key): key is string => typeof key === 'string')
          : row.option_id !== null && optionKeyById.has(row.option_id)
            ? [optionKeyById.get(row.option_id) as string]
            : []
        values.push({
          value: {
            scope: source.scope,
            field_id: field.id,
            field_key: field.key,
            field_type: field.field_type,
            value_id: row.id,
            value: boardFieldValueFromColumns(
              field.field_type,
              {
                value_text: row.value_text,
                value_number: row.value_number === null ? null : Number(row.value_number),
                value_boolean: row.value_boolean,
                value_date: readDateOnly(row.value_date),
                value_datetime: toIso(row.value_datetime),
                value_date_end: readDateOnly(row.value_date_end),
                value_json: row.value_json,
                option_id: row.option_id,
              },
              optionKeys
            ),
            option_keys: optionKeys,
            updated_at: toIso(row.updated_at),
          },
          revision:
            row.value_revision === undefined || row.value_revision === null
              ? null
              : String(row.value_revision),
        })
      }
      return [id, values]
    }))
  }

  // ---------------------------------------------------------------------------------------------
  // Custom records
  // ---------------------------------------------------------------------------------------------

  /**
   * Create a generic custom record, optionally with its initial values, relation targets and one
   * Board membership — all in one transaction.
   *
   * The record's `object_ref` row is **not** written here. The frozen contract assigns it to the
   * trigger the migration installs — *"The trigger that maintains the record's `object_ref` row
   * sets `object_ref.deleted_at` from `archived_at`"* — and minting a ref from the service too
   * would be a second identity path into the one table BRD3 is allowed to extend. A bare create
   * therefore still reports whether the ref materialised instead of pretending it did. A create
   * that has to write anything against the ref — a value, an edge, a membership, a default, or a
   * required field — needs it, and fails closed with no residue when the trigger did not produce
   * one.
   *
   * Atomicity is the point (BRD-M03 `criterion:edd5570a-…`): every initial write runs through the
   * same transaction-taking internals `boards.values.set`, `boards.membership_values.set` and
   * `boards.relations.set` use, on this one transaction. Any refusal — an unknown or cross-tenant
   * field or Board, a field of another entity type or scope, a shape the frozen storage table
   * forbids, a missing option, a taken unique value, an invalid stored default, a missing required
   * value, a membership the database refuses — rolls back the record, its `object_ref`, every
   * value and the membership together. Nothing here is a second statement of those rules.
   *
   * A bare create — none of `initial_values`, `initial_relations`, `board_id` — is the
   * pre-BRD-M03 create, byte for byte: no default, no required check, only the record row, and the
   * response without `initial`. Defaults and required fields apply once a create opts in, which an
   * explicit `initial_values: []` does. When it opts in, `initial` is always present.
   */
  async createRecord(
    tenantId: string,
    input: CreateRecordInput,
    actor: EntitySchemaActor
  ): Promise<EntityRecordCreateResult> {
    const prepared = this.prepareCreateRecord(input)
    return this.db
      .transaction()
      .execute((trx) => this.createRecordWithPreparedInput(trx, tenantId, input, actor, prepared))
  }

  /** Create a record and all opted-in initial writes using a caller-owned transaction. */
  async createRecordWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: CreateRecordInput,
    actor: EntitySchemaActor
  ): Promise<EntityRecordCreateResult> {
    const prepared = this.prepareCreateRecord(input)
    return this.createRecordWithPreparedInput(trx, tenantId, input, actor, prepared)
  }

  private prepareCreateRecord(input: CreateRecordInput): {
    readonly canonicalKey: string | null
    readonly initialValues: readonly CreateRecordInitialValue[]
    readonly initialRelations: readonly CreateRecordInitialRelation[]
    readonly boardId: string | null
    readonly requestedInitial: boolean
  } {
    this.assertValueMutationEnabled()
    const canonicalKey =
      input.canonical_key === undefined || input.canonical_key === null
        ? null
        : this.assertStableKey(input.canonical_key, 'Record canonical key')
    const initialValues = input.initial_values ?? []
    const initialRelations = input.initial_relations ?? []
    const boardId = input.board_id ?? null
    const requestedInitial =
      input.initial_values !== undefined ||
      input.initial_relations !== undefined ||
      input.board_id !== undefined
    this.assertInitialRefsDistinct(initialValues, initialRelations)
    if (boardId === null && initialValues.some((entry) => entry.field.scope !== 'object')) {
      throw stateRuleViolation(
        'field_scope_mismatch',
        'A Board-local initial value needs the board_id whose membership this create adds'
      )
    }
    if (boardId !== null && !this.membership.allowsExplicitMembershipMutations) {
      throw new OperationError(
        'Board membership mutations are disabled until membership rollout mode is active',
        'FEATURE_DISABLED',
        503
      )
    }
    return { canonicalKey, initialValues, initialRelations, boardId, requestedInitial }
  }

  private async createRecordWithPreparedInput(
    trx: Transaction<Database>,
    tenantId: string,
    input: CreateRecordInput,
    actor: EntitySchemaActor,
    prepared: {
      readonly canonicalKey: string | null
      readonly initialValues: readonly CreateRecordInitialValue[]
      readonly initialRelations: readonly CreateRecordInitialRelation[]
      readonly boardId: string | null
      readonly requestedInitial: boolean
    }
  ): Promise<EntityRecordCreateResult> {
    const { canonicalKey, initialValues, initialRelations, boardId, requestedInitial } = prepared
    await this.assertSchemaStorage(trx)
    const entityType = await this.loadEntityType(trx, tenantId, input.entity_type_id)
    if (
      input.expected_schema_version !== undefined &&
      entityType.schema_version !== input.expected_schema_version
    ) {
      throw new OperationError('Entity type schema version has changed', 'CONFLICT', 409)
    }
    if (entityType.entity_kind !== 'custom') {
      throw new OperationError(
        'A native entity is projected through its adapter and has no custom record',
        'POLICY_VIOLATION',
        403
      )
    }
    if (entityType.status === 'archived') {
      throw new OperationError(
        'A record cannot be created on an archived entity type',
        'CONFLICT',
        409
      )
    }
    if (canonicalKey !== null) {
      await this.assertCanonicalKeyFree(trx, tenantId, input.entity_type_id, canonicalKey, null)
    }
    if (boardId !== null) {
      await this.assertBoardLive(
        trx,
        tenantId,
        boardId,
        input.expected_schema_version === undefined ? undefined : input.entity_type_id
      )
    }

    // Defaults and the required check are decided before the first insert, from the same live
    // field set `readObjectValues` discloses, so a refusal costs no write at all.
    const plan = await this.planInitialWrites(trx, tenantId, {
      entityTypeId: input.entity_type_id,
      titleFieldId: entityType.title_field_id,
      boardId,
      values: initialValues,
      relations: initialRelations,
      optedIn: requestedInitial,
    })

    const recordId = randomUUID()
    const now = new Date()
    await trx
      .insertInto('custom_entity_record')
      .values({
        id: recordId,
        tenant_id: tenantId,
        entity_type_id: input.entity_type_id,
        entity_kind: 'custom',
        title: input.title.trim(),
        canonical_key: canonicalKey,
        created_by_type: RECORD_CREATED_BY_TYPE[actor.type],
        created_by_id: actor.id,
        updated_by: actor.id,
        archived_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await this.auditRecordMutation(trx, tenantId, recordId, actor, {
      kind: 'created',
      action: 'create',
      table: 'custom_entity_record',
      rowId: recordId,
      op: 'I',
    })

    const created = await this.loadRecordResult(trx, tenantId, recordId)
    const writesAgainstRef =
      initialValues.length > 0 ||
      initialRelations.length > 0 ||
      boardId !== null ||
      plan.objectDefaults.length > 0
    if (!writesAgainstRef) {
      // An explicitly empty request (`initial_values: []`) is still answered in the new shape,
      // so a caller that asked can tell "nothing to write" from "not understood".
      return requestedInitial
        ? {
            ...created,
            initial: { values: [], relations: [], defaulted_field_keys: [], membership: null },
          }
        : created
    }
    if (created.object_ref_id === null) {
      throw new OperationError(
        'The record was inserted but its object_ref was not created, so its initial values, relations and membership have nothing to address; nothing was kept',
        'BOARD_RECORD_IDENTITY_MISSING',
        500
      )
    }
    const objectRefId = created.object_ref_id

    const values: EntityValueResult[] = []
    for (const entry of initialValues) {
      if (entry.field.scope !== 'object') continue
      values.push(
        await this.setObjectValueInTransaction(
          trx,
          tenantId,
          { object_ref_id: objectRefId, field_id: entry.field.field_id, value: entry.value },
          actor
        )
      )
    }
    for (const entry of plan.objectDefaults) {
      values.push(
        await this.setObjectValueInTransaction(
          trx,
          tenantId,
          { object_ref_id: objectRefId, field_id: entry.field_id, value: entry.value },
          actor
        )
      )
    }

    const relations: EntityRelationResult[] = []
    for (const entry of initialRelations) {
      relations.push(
        await this.setRelationInTransaction(
          trx,
          tenantId,
          {
            source_object_ref_id: objectRefId,
            field_id: entry.field.field_id,
            target_object_ref_ids: entry.target_object_ref_ids,
          },
          actor
        )
      )
    }

    let membership: EntityRecordMembershipResult | null = null
    if (boardId !== null) {
      const included = await this.includeOnBoard(trx, tenantId, boardId, objectRefId, actor)
      membership = {
        board_id: boardId,
        board_membership_id: included.membership_id,
        is_active: included.is_active,
      }
      const membershipWrites = [
        ...initialValues
          .filter((entry) => entry.field.scope === 'board_membership')
          .map((entry) => ({ field_id: entry.field.field_id, value: entry.value })),
        ...plan.membershipDefaults,
      ]
      for (const entry of membershipWrites) {
        values.push(
          await this.setMembershipValueInTransaction(
            trx,
            tenantId,
            {
              board_id: boardId,
              board_membership_id: included.membership_id,
              field_id: entry.field_id,
              value: entry.value,
            },
            actor
          )
        )
      }
    }

    return {
      ...created,
      initial: {
        values,
        relations,
        defaulted_field_keys: [...plan.objectDefaults, ...plan.membershipDefaults].map(
          (entry) => entry.field_key
        ),
        membership,
      },
    }
  }

  async updateRecord(
    tenantId: string,
    input: UpdateRecordInput,
    actor: EntitySchemaActor
  ): Promise<EntityRecordResult> {
    this.assertValueMutationEnabled()
    if (input.title === undefined && input.canonical_key === undefined) {
      throw new OperationError('A record edit needs a changed property', 'VALIDATION_ERROR', 400)
    }
    const canonicalKey =
      typeof input.canonical_key === 'string'
        ? this.assertStableKey(input.canonical_key, 'Record canonical key')
        : input.canonical_key

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const { record } = await this.loadBoardRecordForWrite(trx, tenantId, input)
      if (record.archived_at !== null) {
        throw new OperationError('An archived record cannot be updated', 'CONFLICT', 409)
      }
      if (typeof canonicalKey === 'string') {
        await this.assertCanonicalKeyFree(
          trx,
          tenantId,
          record.entity_type_id,
          canonicalKey,
          input.record_id
        )
      }

      const updated = await this.updateRecordRow(
        trx, tenantId, record.entity_type_id, { ...input, canonical_key: canonicalKey }, actor
      )
      if (!updated) throw new BoardRecordVersionConflictError(this.recordVersion(record))

      return this.loadRecordResult(trx, tenantId, input.record_id)
    })
  }

  private async updateRecordRow(
    trx: Transaction<Database>,
    tenantId: string,
    entityTypeId: string,
    input: UpdateRecordInput,
    actor: EntitySchemaActor
  ): Promise<RecordTitleRow | undefined> {
    const updated = await trx
      .updateTable('custom_entity_record')
      .set({
        ...(input.title === undefined ? {} : { title: input.title.trim() }),
        ...(input.canonical_key === undefined ? {} : { canonical_key: input.canonical_key }),
        record_version: sql`record_version + 1`,
        updated_by: actor.id,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.record_id)
      .where('entity_type_id', '=', entityTypeId)
      .where('record_version', '=', input.expected_record_version)
      .where('archived_at', 'is', null)
      .returning(['id', 'title', 'record_version', 'updated_at'])
      .executeTakeFirst()
    if (updated) {
      await this.auditRecordMutation(trx, tenantId, input.record_id, actor, {
        kind: 'record_updated',
        action: 'update',
        table: 'custom_entity_record',
        rowId: input.record_id,
        op: 'U',
      })
    }
    return updated
  }

  /** Archive is `archived_at`, never a delete; the contract has no delete path for a record. */
  async archiveRecord(
    tenantId: string,
    input: ArchiveRecordInput,
    actor: EntitySchemaActor
  ): Promise<EntityRecordResult> {
    this.assertValueMutationEnabled()

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const { record } = await this.loadBoardRecordForWrite(trx, tenantId, input)
      if (record.archived_at !== null) {
        throw new OperationError('Record is already archived', 'CONFLICT', 409)
      }
      const now = new Date()
      const archived = await trx
        .updateTable('custom_entity_record')
        .set({
          archived_at: now,
          record_version: sql`record_version + 1`,
          updated_by: actor.id,
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', input.record_id)
        .where('entity_type_id', '=', record.entity_type_id)
        .where('record_version', '=', input.expected_record_version)
        .where('archived_at', 'is', null)
        .returning('record_version')
        .executeTakeFirst()
      if (!archived) throw new BoardRecordVersionConflictError(this.recordVersion(record))
      await this.auditRecordMutation(trx, tenantId, input.record_id, actor, {
        kind: 'archived',
        action: 'soft_delete',
        table: 'custom_entity_record',
        rowId: input.record_id,
        op: 'U',
      })
      return this.loadRecordResult(trx, tenantId, input.record_id)
    })
  }

  async restoreRecord(
    tenantId: string,
    input: RestoreRecordInput,
    actor: EntitySchemaActor
  ): Promise<EntityRecordResult> {
    this.assertValueMutationEnabled()
    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      const { record, objectRefId } = await this.loadBoardRecordForWrite(trx, tenantId, input)
      if (record.archived_at === null) {
        throw new OperationError('Record is already active', 'CONFLICT', 409)
      }
      const restored = await trx
        .updateTable('custom_entity_record')
        .set({
          archived_at: null,
          record_version: sql`record_version + 1`,
          updated_by: actor.id,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', input.record_id)
        .where('entity_type_id', '=', record.entity_type_id)
        .where('record_version', '=', input.expected_record_version)
        .where('archived_at', 'is not', null)
        .returning('record_version')
        .executeTakeFirst()
      if (!restored) throw new BoardRecordVersionConflictError(this.recordVersion(record))
      // The existing record trigger revives object_ref in this transaction. Any schema or relation
      // conflict below rolls both changes back, leaving the archived identity intact.
      await this.validateRestoredRecord(trx, tenantId, record.entity_type_id, objectRefId)
      await this.auditRecordMutation(trx, tenantId, input.record_id, actor, {
        kind: 'restored',
        action: 'restore',
        table: 'custom_entity_record',
        rowId: input.record_id,
        op: 'U',
      })
      return this.loadRecordResult(trx, tenantId, input.record_id)
    })
  }

  // ---------------------------------------------------------------------------------------------
  // Object-scoped values
  // ---------------------------------------------------------------------------------------------

  /**
   * Set or clear one object-scoped value.
   *
   * The shape of the write is judged by `evaluateBoardFieldValueRules` against the frozen storage
   * table, so a `relation`, a `formula`, a `rollup` and an adapter-projected native field are all
   * refused here by the same rule set the database enforces by check and composite foreign key.
   */
  async setObjectValue(
    tenantId: string,
    input: SetObjectValueInput,
    actor: EntitySchemaActor
  ): Promise<EntityValueResult> {
    this.assertValueMutationEnabled()
    if (input.expected !== undefined) await this.assertValueRevisionStorage()

    try {
      return await this.db.transaction().execute(async (trx) => {
        await this.assertSchemaStorage(trx)
        return this.setObjectValueInTransaction(trx, tenantId, input, actor)
      })
    } catch (error) {
      if (
        input.expected !== undefined &&
        (isCellUniqueViolation(error) || isConcurrencyAbort(error))
      ) {
        throw new BoardCellValueConflictError(
          'The object field changed; reload before writing',
          null
        )
      }
      if (input.expected !== undefined && isUndefinedColumn(error)) {
        this.valueRevisionFencePassedAt = null
        throw valueRevisionStorageAbsent()
      }
      throw error
    }
  }

  /**
   * The body of `setObjectValue`, on the caller's already-open transaction. `createRecord` runs it for
   * each initial value so a create and its values share one commit boundary and one rule set.
   */
  private async setObjectValueInTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: SetObjectValueInput,
    actor: EntitySchemaActor
  ): Promise<EntityValueResult> {
    if (input.expected !== undefined || input.expected_schema_version !== undefined) {
      return this.setObjectValueWithCasInTransaction(trx, tenantId, input, actor)
    }
    const field = await this.loadField(trx, tenantId, input.field_id)
    if (field.scope !== 'object') {
      throw stateRuleViolation(
        'field_scope_mismatch',
        'This field is Board-local; use boards.membership_values.set'
      )
    }
    const ref = await this.assertObjectRefAddressable(trx, tenantId, input.object_ref_id)
    await this.assertCustomRecordTypeWritable(trx, tenantId, ref)
    await this.assertFieldMatchesObject(trx, tenantId, field, ref)

    const existing = await trx
      .selectFrom('entity_field_value')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', input.object_ref_id)
      .where('field_definition_id', '=', input.field_id)
      .executeTakeFirst()

    if (input.value === null) {
      const outcome = await this.clearValue(trx, tenantId, field, existing?.id ?? null, {
        table: 'entity_field_value',
        mappingTable: 'entity_field_value_option',
      })
      if (outcome === 'cleared')
        await this.auditCustomObjectMutation(trx, tenantId, ref.id, actor, {
          kind: 'field_cleared',
          action: 'update',
          table: 'entity_field_value',
          rowId: existing!.id,
          op: 'D',
          fieldId: field.id,
        })
      return this.valueResult(field, existing?.id ?? null, outcome, [])
    }

    const { patch, optionKeys } = await this.prepareValueWrite(trx, tenantId, field, input.value)
    await this.assertUniqueValue(trx, tenantId, field, patch, input.object_ref_id)

    const now = new Date()
    let valueId = existing?.id ?? null
    if (valueId === null) {
      valueId = randomUUID()
      await trx
        .insertInto('entity_field_value')
        .values({
          id: valueId,
          tenant_id: tenantId,
          object_ref_id: input.object_ref_id,
          field_definition_id: field.id,
          field_type: field.field_type,
          field_scope: 'object',
          field_is_system: false,
          ...patch,
          updated_by: actor.id,
          created_at: now,
          updated_at: now,
        })
        .execute()
    } else {
      await trx
        .updateTable('entity_field_value')
        .set({ ...patch, updated_by: actor.id, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', valueId)
        .execute()
    }

    await this.replaceOptionMapping(
      trx,
      tenantId,
      field,
      valueId,
      optionKeys,
      'entity_field_value_option',
      now
    )
    await this.auditCustomObjectMutation(trx, tenantId, ref.id, actor, {
      kind: 'field_set',
      action: 'update',
      table: 'entity_field_value',
      rowId: valueId,
      op: existing ? 'U' : 'I',
      fieldId: field.id,
    })
    return this.valueResult(
      field,
      valueId,
      'set',
      optionKeys.map((option) => option.key)
    )
  }

  /** The object-route CAS variant, sharing the existing value shape, option, unique and audit seams. */
  private async setObjectValueWithCasInTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: SetObjectValueInput,
    actor: EntitySchemaActor
  ): Promise<EntityValueResult> {
    if (input.expected === undefined) {
      throw new OperationError('A current object value token is required', 'VALIDATION_ERROR', 400)
    }
    const expected = input.expected
    if (
      input.expected_schema_version === undefined ||
      !Number.isInteger(input.expected_schema_version)
    ) {
      throw new OperationError(
        'A current object schema version is required',
        'VALIDATION_ERROR',
        400
      )
    }
    const initialField = await this.loadField(trx, tenantId, input.field_id)
    const entityType = await trx
      .selectFrom('entity_type_definition')
      .select(['id', 'entity_kind', 'backing_type', 'status', 'archived_at', 'schema_version', 'title_field_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', initialField.entity_type_id)
      .forShare()
      .executeTakeFirst()
    if (
      !entityType ||
      entityType.entity_kind !== 'custom' ||
      entityType.backing_type !== 'generic_record' ||
      entityType.status !== 'active' ||
      entityType.archived_at !== null
    ) {
      throw new OperationError('Object type is unavailable for value writes', 'NOT_FOUND', 404)
    }
    if (entityType.schema_version !== input.expected_schema_version) {
      throw new OperationError('Object schema changed; reload before writing', 'CONFLICT', 409)
    }

    // The type FOR SHARE lock serializes this re-read with all canonical field/schema mutations.
    const field = await this.loadField(trx, tenantId, input.field_id)
    if (
      field.entity_type_id !== entityType.id ||
      field.scope !== 'object' ||
      field.board_id !== null
    ) {
      throw stateRuleViolation('field_scope_mismatch', 'Field is not part of this object type', 409)
    }
    if (field.archived_at !== null || field.retired_in_schema_version !== null) {
      throw new OperationError('An archived or retired field cannot take a value', 'CONFLICT', 409)
    }
    const writeability = boardFieldValueWriteability(field)
    if (!writeability.writable) {
      throw new OperationError(
        `Field "${field.key}" does not accept a direct value write (${writeability.reason})`,
        'BOARD_FIELD_NOT_WRITABLE',
        403
      )
    }
    const ref = await this.assertObjectRefAddressable(trx, tenantId, input.object_ref_id)
    if (
      ref.object_type !== BOARD_CUSTOM_RECORD_OBJECT_TYPE ||
      ref.entity_type_definition_id !== entityType.id
    ) {
      throw new OperationError('Object record not found', 'NOT_FOUND', 404)
    }
    await this.assertFieldMatchesObject(trx, tenantId, field, ref)

    if (field.id === entityType.title_field_id && field.field_type === 'text') {
      if (!this.canSeeCustomRecord(ref, actor.id)) {
        throw new OperationError('Object record not found', 'NOT_FOUND', 404)
      }
      const updated = await this.writeRecordTitleCell(
        trx, tenantId, field, ref.object_id, expected, input.value, actor
      )
      if (!updated) {
        throw new BoardCellValueConflictError('The object field changed; reload before writing', null)
      }
      return this.valueResult(field, updated.id, 'set', [])
    }

    const existing = await trx
      .selectFrom('entity_field_value')
      .select(['id', 'value_revision'])
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', ref.id)
      .where('field_definition_id', '=', field.id)
      .forUpdate()
      .executeTakeFirst()
    const currentRevision =
      existing?.value_revision == null ? null : String(existing.value_revision)
    if (
      (expected === null && existing !== undefined) ||
      (expected !== null &&
        (existing === undefined ||
          existing.id !== expected.value_id ||
          currentRevision !== expected.value_revision))
    ) {
      throw new BoardCellValueConflictError('The object field changed; reload before writing', null)
    }

    if (input.value === null) {
      if (field.is_required) {
        throw stateRuleViolation(
          'required_field_cannot_be_cleared',
          `Field "${field.key}" is required and cannot be cleared`
        )
      }
      if (expected === null) return this.valueResult(field, null, 'unchanged', [])
      const deleted = await trx
        .deleteFrom('entity_field_value')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', expected.value_id)
        .where('object_ref_id', '=', ref.id)
        .where('field_definition_id', '=', field.id)
        .where('value_revision', '=', expected.value_revision)
        .execute()
      if (Number(deleted[0]?.numDeletedRows ?? 0) === 0) {
        throw new BoardCellValueConflictError(
          'The object field changed; reload before writing',
          null
        )
      }
      await this.auditCustomObjectMutation(trx, tenantId, ref.id, actor, {
        kind: 'field_cleared',
        action: 'update',
        table: 'entity_field_value',
        rowId: expected.value_id,
        op: 'D',
        fieldId: field.id,
      })
      return this.valueResult(field, null, 'cleared', [])
    }

    const { patch, optionKeys } = await this.prepareValueWrite(trx, tenantId, field, input.value)
    await this.assertUniqueValue(trx, tenantId, field, patch, ref.id)
    const now = new Date()
    let valueId: string
    if (expected === null) {
      valueId = randomUUID()
      await trx
        .insertInto('entity_field_value')
        .values({
          id: valueId,
          tenant_id: tenantId,
          object_ref_id: ref.id,
          field_definition_id: field.id,
          field_type: field.field_type,
          field_scope: 'object',
          field_is_system: false,
          ...patch,
          updated_by: actor.id,
          created_at: now,
          updated_at: now,
        })
        .execute()
    } else {
      valueId = expected.value_id
      const updated = await trx
        .updateTable('entity_field_value')
        .set({ ...patch, updated_by: actor.id, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', valueId)
        .where('object_ref_id', '=', ref.id)
        .where('field_definition_id', '=', field.id)
        .where('value_revision', '=', expected.value_revision)
        .execute()
      if (Number(updated[0]?.numUpdatedRows ?? 0) === 0) {
        throw new BoardCellValueConflictError(
          'The object field changed; reload before writing',
          null
        )
      }
    }
    await this.replaceOptionMapping(
      trx,
      tenantId,
      field,
      valueId,
      optionKeys,
      'entity_field_value_option',
      now
    )
    await this.auditCustomObjectMutation(trx, tenantId, ref.id, actor, {
      kind: 'field_set',
      action: 'update',
      table: 'entity_field_value',
      rowId: valueId,
      op: expected === null ? 'I' : 'U',
      fieldId: field.id,
    })
    return this.valueResult(
      field,
      valueId,
      'set',
      optionKeys.map((option) => option.key)
    )
  }

  // ---------------------------------------------------------------------------------------------
  // Board-local values
  // ---------------------------------------------------------------------------------------------

  /**
   * Set or clear one Board-local value.
   *
   * `field_board_id` is written from the field's own `board_id` after it has been proved equal to
   * the membership's Board, which is the service-boundary half of the composite foreign key the
   * storage contract uses to make a cross-Board value physically unrepresentable.
   */
  async setMembershipValue(
    tenantId: string,
    input: SetMembershipValueInput,
    actor: EntitySchemaActor
  ): Promise<EntityValueResult> {
    this.assertValueMutationEnabled()

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      return this.setMembershipValueInTransaction(trx, tenantId, input, actor)
    })
  }

  /**
   * The body of `setMembershipValue`, on the caller's already-open transaction. `createRecord` runs it for
   * each initial value so a create and its values share one commit boundary and one rule set.
   */
  private async setMembershipValueInTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: SetMembershipValueInput,
    actor: EntitySchemaActor
  ): Promise<EntityValueResult> {
    const field = await this.loadField(trx, tenantId, input.field_id)
    if (field.scope !== 'board_membership') {
      throw stateRuleViolation(
        'field_scope_mismatch',
        'This field is object-scoped; use boards.values.set'
      )
    }
    if (field.board_id !== input.board_id) {
      throw stateRuleViolation(
        'field_board_mismatch',
        'A Board-local value cannot reference another Board’s field'
      )
    }

    const membership = await trx
      .selectFrom('board_membership')
      .select(['id', 'object_ref_id'])
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', input.board_id)
      .where('id', '=', input.board_membership_id)
      .executeTakeFirst()
    if (!membership) throw new OperationError('Board membership not found', 'NOT_FOUND', 404)
    // A Board-local field belongs to an entity type just as an object-scoped one does, and the
    // membership names the object it is a membership of.
    const membershipRef = await this.assertObjectRefAddressable(
      trx,
      tenantId,
      membership.object_ref_id
    )
    await this.assertFieldMatchesObject(trx, tenantId, field, membershipRef)

    const existing = await trx
      .selectFrom('board_membership_field_value')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('board_membership_id', '=', input.board_membership_id)
      .where('field_definition_id', '=', input.field_id)
      .executeTakeFirst()

    if (input.value === null) {
      const outcome = await this.clearValue(trx, tenantId, field, existing?.id ?? null, {
        table: 'board_membership_field_value',
        mappingTable: 'board_membership_field_value_option',
      })
      if (outcome === 'cleared')
        await this.auditCustomObjectMutation(trx, tenantId, membershipRef.id, actor, {
          kind: 'field_cleared',
          action: 'update',
          table: 'board_membership_field_value',
          rowId: existing!.id,
          op: 'D',
          fieldId: field.id,
          boardId: input.board_id,
        })
      return this.valueResult(field, existing?.id ?? null, outcome, [])
    }

    const { patch, optionKeys } = await this.prepareValueWrite(trx, tenantId, field, input.value)

    const now = new Date()
    let valueId = existing?.id ?? null
    if (valueId === null) {
      valueId = randomUUID()
      await trx
        .insertInto('board_membership_field_value')
        .values({
          id: valueId,
          tenant_id: tenantId,
          board_id: input.board_id,
          board_membership_id: input.board_membership_id,
          field_definition_id: field.id,
          field_type: field.field_type,
          field_scope: 'board_membership',
          field_board_id: input.board_id,
          ...patch,
          updated_by: actor.id,
          created_at: now,
          updated_at: now,
        })
        .execute()
    } else {
      await trx
        .updateTable('board_membership_field_value')
        .set({ ...patch, updated_by: actor.id, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', valueId)
        .execute()
    }

    await this.replaceOptionMapping(
      trx,
      tenantId,
      field,
      valueId,
      optionKeys,
      'board_membership_field_value_option',
      now
    )
    await this.auditCustomObjectMutation(trx, tenantId, membershipRef.id, actor, {
      kind: 'field_set',
      action: 'update',
      table: 'board_membership_field_value',
      rowId: valueId,
      op: existing ? 'U' : 'I',
      fieldId: field.id,
      boardId: input.board_id,
    })
    return this.valueResult(
      field,
      valueId,
      'set',
      optionKeys.map((option) => option.key)
    )
  }

  // ---------------------------------------------------------------------------------------------
  // Board cell writes (inline edit)
  // ---------------------------------------------------------------------------------------------

  /**
   * Use the canonical Board-cell resolver, authority checks, SQL CAS and audit inside the move's
   * transaction. The caller has locked the membership and compared its version and saved view.
   * A conflict escapes to that caller; it must translate it only after its whole transaction rolls
   * back. This method never starts a nested transaction.
   */
  async moveSelectCellWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: MoveSelectCellInput,
    actor: EntitySchemaActor
  ): Promise<BoardCellWriteResult> {
    this.assertValueMutationEnabled()
    await this.assertValueRevisionStorage()
    await this.assertSchemaStorage(trx)
    const write: WriteCellValueInput = {
      board_id: input.board_id,
      board_membership_id: input.board_membership_id,
      field: { scope: 'board_membership', field_id: input.field_id },
      expected: input.expected,
      value: input.target_option_key === '' ? null : { option_key: input.target_option_key },
    }
    const target = await this.resolveCellTarget(trx, tenantId, write)
    if (
      target.field.key !== input.field_key ||
      target.field.scope !== 'board_membership' ||
      target.field.board_id !== input.board_id ||
      target.field.field_type !== 'select' ||
      target.field.is_system
    ) {
      throw new OperationError(
        'Saved view select field changed; reload before moving',
        'BOARD_MOVE_INVALID_GROUP',
        409
      )
    }
    const current = await this.readCell(trx, tenantId, target)
    const currentOptionKey = current?.option_keys[0] ?? ''
    if (currentOptionKey !== input.expected_source_option_key) {
      throw new BoardSelectMoveSourceConflictError(input.field_key, currentOptionKey)
    }
    const currentToken = current?.token ?? null
    if (
      (currentToken === null) !== (input.expected === null) ||
      (currentToken !== null &&
        input.expected !== null &&
        (currentToken.value_id !== input.expected.value_id ||
          currentToken.value_revision !== input.expected.value_revision))
    ) {
      throw new CellConflictSignal()
    }
    if (currentOptionKey === input.target_option_key) {
      return this.cellResult(target, 'unchanged', current)
    }
    return this.applyCellWrite(trx, tenantId, target, write, actor)
  }

  /** Re-read only after the caller's transaction rolled back, for a useful CAS conflict answer. */
  async currentSelectCellAfterConflict(
    tenantId: string,
    input: Pick<MoveSelectCellInput, 'board_id' | 'board_membership_id' | 'field_id'>
  ): Promise<BoardCellState | null> {
    try {
      const target = await this.resolveCellTarget(this.db, tenantId, {
        board_id: input.board_id,
        board_membership_id: input.board_membership_id,
        field: { scope: 'board_membership', field_id: input.field_id },
        expected: null,
        value: null,
      })
      return await this.readCell(this.db, tenantId, target)
    } catch {
      return null
    }
  }

  /**
   * Write one Board cell under strict optimistic concurrency.
   *
   * This is the same value write `setObjectValue` / `setMembershipValue` perform — the same shape
   * rules, option resolution, uniqueness pre-check and option mapping — with the one thing those
   * lack: the write only lands if the cell is still what the client saw.
   *
   * - token present, value present: `UPDATE ... WHERE id = token.value_id AND value_revision =
   *   token.value_revision`; zero rows is a conflict.
   * - token present, value `null`: the same predicate on a `DELETE` (the option mapping cascades).
   * - token `null`, value present: a plain `INSERT`; the per-cell unique constraint is the
   *   arbiter, and its violation is a conflict. An empty-to-set-to-empty history in between is not
   *   detected and need not be.
   * - token `null`, value `null`: nothing to write if the cell is still empty, a conflict if not.
   *
   * The token predicate also names the subject and the field, so a token for one cell cannot be
   * spent on another. Revisions themselves are the database's: Core never writes `value_revision`,
   * and the result reads it back after every statement of the write, because a multi-select
   * mapping change bumps it again after the row update.
   */
  async writeCellValue(
    tenantId: string,
    input: WriteCellValueInput,
    actor: EntitySchemaActor
  ): Promise<BoardCellWriteResult> {
    this.assertValueMutationEnabled()
    await this.assertValueRevisionStorage()

    // Filled in by the transaction once the cell is resolved, so a conflict raised after that point
    // can re-read the cell outside the rolled-back transaction.
    const resolved: { target: CellTarget | null } = { target: null }
    try {
      return await this.db.transaction().execute(async (trx) => {
        await this.assertSchemaStorage(trx)
        const target = await this.resolveCellTarget(trx, tenantId, input, actor)
        resolved.target = target
        return this.applyCellWrite(trx, tenantId, target, input, actor)
      })
    } catch (error) {
      const target = resolved.target
      if (isUndefinedColumn(error)) {
        // The fence passed, and then a statement found no `value_revision`: whatever changed, the
        // kept pass is wrong. Drop it and refuse exactly as an unmigrated database is refused.
        this.valueRevisionFencePassedAt = null
        throw valueRevisionStorageAbsent()
      }
      if (isRevisionParentMissing(error)) {
        console.warn('[EntityValueService] revision bump found no parent value row', {
          tenant_id: tenantId,
          board_id: input.board_id,
          board_membership_id: input.board_membership_id,
          field_id: input.field.field_id,
          code: '55000',
        })
      }
      if (
        error instanceof CellConflictSignal ||
        isCellUniqueViolation(error) ||
        isRevisionParentMissing(error) ||
        isConcurrencyAbort(error)
      ) {
        const current =
          target === null ? null : await this.readCell(this.db, tenantId, target).catch(() => null)
        throw new BoardCellValueConflictError(
          target === null
            ? 'The Board cell changed while it was being written; reload the cell and retry'
            : `Field "${target.field.key}" changed since it was read; reload the cell and retry`,
          current
        )
      }
      if (target !== null && isIsUniqueGuardViolation(error)) {
        throw stateRuleViolation(
          'unique_value_already_used',
          `Field "${target.field.key}" is unique and another object already holds this value`,
          409
        )
      }
      throw error
    }
  }

  /**
   * Compare and update both ends of a Board Timeline range atomically. Both targets are resolved
   * before either value is changed; a stale token or any later write failure rolls the whole
   * transaction back, so a range cannot be left half-moved.
   */
  async writeCellValues(
    tenantId: string,
    input: WriteCellValuesInput,
    actor: EntitySchemaActor
  ): Promise<BoardCellWriteResult[]> {
    this.assertValueMutationEnabled()
    await this.assertValueRevisionStorage()

    const keys = input.changes.map(({ field }) => `${field.scope}:${field.field_id}`)
    if (new Set(keys).size !== 2) {
      throw stateRuleViolation('duplicate_field', 'A Timeline range requires two distinct fields')
    }

    const resolved: { target: CellTarget | null } = { target: null }
    try {
      return await this.db.transaction().execute(async (trx) => {
        await this.assertSchemaStorage(trx)
        const targets: CellTarget[] = []
        for (const change of input.changes) {
          const target = await this.resolveCellTarget(
            trx,
            tenantId,
            {
              board_id: input.board_id,
              board_membership_id: input.board_membership_id,
              field: change.field,
              expected: change.expected,
              value: change.value,
            },
            actor
          )
          if (target.field.field_type !== 'date' && target.field.field_type !== 'datetime') {
            throw stateRuleViolation(
              'date_range_field_required',
              'Atomic Timeline range updates require date or datetime fields'
            )
          }
          targets.push(target)
        }

        const results: BoardCellWriteResult[] = []
        for (let index = 0; index < input.changes.length; index += 1) {
          const target = targets[index]!
          resolved.target = target
          const change = input.changes[index]!
          results.push(
            await this.applyCellWrite(
              trx,
              tenantId,
              target,
              {
                board_id: input.board_id,
                board_membership_id: input.board_membership_id,
                field: change.field,
                expected: change.expected,
                value: change.value,
              },
              actor
            )
          )
        }
        return results
      })
    } catch (error) {
      const target = resolved.target
      if (isUndefinedColumn(error)) {
        this.valueRevisionFencePassedAt = null
        throw valueRevisionStorageAbsent()
      }
      if (isRevisionParentMissing(error)) {
        console.warn('[EntityValueService] revision bump found no parent value row', {
          tenant_id: tenantId,
          board_id: input.board_id,
          board_membership_id: input.board_membership_id,
          field_id: target?.field.id ?? null,
          code: '55000',
        })
      }
      if (
        error instanceof CellConflictSignal ||
        isCellUniqueViolation(error) ||
        isRevisionParentMissing(error) ||
        isConcurrencyAbort(error)
      ) {
        const current =
          target === null ? null : await this.readCell(this.db, tenantId, target).catch(() => null)
        throw new BoardCellValueConflictError(
          target === null
            ? 'The Board cells changed while they were being written; reload the range and retry'
            : `Field "${target.field.key}" changed since it was read; reload the range and retry`,
          current
        )
      }
      if (target !== null && isIsUniqueGuardViolation(error)) {
        throw stateRuleViolation(
          'unique_value_already_used',
          `Field "${target.field.key}" is unique and another object already holds this value`,
          409
        )
      }
      throw error
    }
  }

  /**
   * Resolve membership, field and object for one cell, refusing anything the caller may not write.
   *
   * Every lookup is tenant-filtered, so another tenant's membership or field is `NOT_FOUND`, never
   * a distinguishable refusal. Writability is the schema's answer (`boardFieldValueWriteability`)
   * and is checked only after the field is proved to be this tenant's.
   *
   * The row must be one the Board read path would show, with the same predicates
   * `BoardMembershipService` and `BoardQueryCompiler` read with: the membership active and
   * included, the Board not archived, the object reference not deleted, and — for a task, the one
   * native object those reads join — the task not soft-deleted. A removed object must not stay
   * writable, and a Board-local value written onto it would be a value no read ever shows.
   */
  private async resolveCellTarget(
    executor: DbExecutor,
    tenantId: string,
    input: WriteCellValueInput,
    actor: EntitySchemaActor
  ): Promise<CellTarget> {
    const board = await executor
      .selectFrom('task_board')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.board_id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!board) throw boardRowNotFound()

    const membership = await executor
      .selectFrom('board_membership')
      .select(['id', 'object_ref_id'])
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', input.board_id)
      .where('id', '=', input.board_membership_id)
      .where('is_active', '=', true)
      .where('resolved_effect', '=', 'include')
      .executeTakeFirst()
    if (!membership) throw boardRowNotFound()

    const visibleRef = await this.loadObjectRef(executor, tenantId, membership.object_ref_id, true)
    if (
      visibleRef === null ||
      visibleRef.deleted_at !== null ||
      !(await this.contactRefIsActive(executor, tenantId, visibleRef, true))
    )
      throw boardRowNotFound()
    if (visibleRef.object_type === 'task') {
      const task = await executor
        .selectFrom('task')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', visibleRef.object_id)
        .where('deleted_at', 'is', null)
        .executeTakeFirst()
      if (!task) throw boardRowNotFound()
    }

    const row = await executor
      .selectFrom('entity_field_definition')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.field.field_id)
      .executeTakeFirst()
    if (!row) throw new OperationError('Field definition not found', 'NOT_FOUND', 404)
    const field = row as FieldRow

    const writeability = boardFieldValueWriteability(field)
    if (!writeability.writable) {
      throw new OperationError(
        `Field "${field.key}" does not accept a direct value write (${writeability.reason})`,
        'BOARD_FIELD_NOT_WRITABLE',
        403
      )
    }
    if (field.scope !== input.field.scope) {
      throw stateRuleViolation(
        'field_scope_mismatch',
        `Field "${field.key}" is ${field.scope}-scoped, not ${input.field.scope}-scoped`
      )
    }
    if (field.scope === 'board_membership' && field.board_id !== input.board_id) {
      throw stateRuleViolation(
        'field_board_mismatch',
        'A Board-local value cannot reference another Board’s field'
      )
    }

    const customTextCell =
      visibleRef.object_type === BOARD_CUSTOM_RECORD_OBJECT_TYPE &&
      field.scope === 'object' &&
      field.field_type === 'text'
    // Keep the title pointer stable until the cell transaction commits.
    const entityType = await this.assertFieldMatchesObject(
      executor, tenantId, field, visibleRef, customTextCell
    )
    let recordTitle: CellTarget['recordTitle']
    if (customTextCell && field.id === entityType.title_field_id) {
      if (!this.canSeeCustomRecord(visibleRef, actor.id)) throw boardRowNotFound()
      await this.assertCustomRecordTypeWritable(executor, tenantId, visibleRef)
      recordTitle = { recordId: visibleRef.object_id, principalId: actor.id }
    }

    const source: ValueSource =
      field.scope === 'object'
        ? {
            table: 'entity_field_value',
            mappingTable: 'entity_field_value_option',
            column: 'object_ref_id',
            subjectId: membership.object_ref_id,
            scope: 'object',
          }
        : {
            table: 'board_membership_field_value',
            mappingTable: 'board_membership_field_value_option',
            column: 'board_membership_id',
            subjectId: membership.id,
            scope: 'board_membership',
          }
    return {
      field,
      boardId: input.board_id,
      membershipId: membership.id,
      objectRefId: membership.object_ref_id,
      source,
      ...(recordTitle === undefined ? {} : { recordTitle }),
    }
  }

  private async applyCellWrite(
    trx: Transaction<Database>,
    tenantId: string,
    target: CellTarget,
    input: WriteCellValueInput,
    actor: EntitySchemaActor
  ): Promise<BoardCellWriteResult> {
    const { field, source } = target
    const { expected, value } = input

    if (target.recordTitle) {
      const updated = await this.writeRecordTitleCell(
        trx, tenantId, field, target.recordTitle.recordId, expected, value, actor
      )
      if (!updated) throw new CellConflictSignal()
      return this.cellResult(target, 'set', this.recordTitleCell(updated))
    }

    if (value === null) {
      if (field.is_required) {
        throw stateRuleViolation(
          'required_field_cannot_be_cleared',
          `Field "${field.key}" is required and cannot be cleared`
        )
      }
      if (expected === null) {
        const existing = await trx
          .selectFrom(source.table)
          .select(['id'])
          .where('tenant_id', '=', tenantId)
          .where(source.column, '=', source.subjectId)
          .where('field_definition_id', '=', field.id)
          .executeTakeFirst()
        if (existing) throw new CellConflictSignal()
        return this.cellResult(target, 'unchanged', null)
      }
      const deleted = await trx
        .deleteFrom(source.table)
        .where('tenant_id', '=', tenantId)
        .where('id', '=', expected.value_id)
        .where(source.column, '=', source.subjectId)
        .where('field_definition_id', '=', field.id)
        .where('value_revision', '=', expected.value_revision)
        .execute()
      if (Number(deleted[0]?.numDeletedRows ?? 0) === 0) throw new CellConflictSignal()
      await this.auditCustomObjectMutation(trx, tenantId, target.objectRefId, actor, {
        kind: 'field_cleared',
        action: 'update',
        table: source.table,
        rowId: expected.value_id,
        op: 'D',
        fieldId: field.id,
        ...(field.scope === 'board_membership' ? { boardId: target.boardId } : {}),
      })
      return this.cellResult(target, 'cleared', null)
    }

    const { patch, optionKeys } = await this.prepareValueWrite(trx, tenantId, field, value)
    if (field.scope === 'object') {
      await this.assertUniqueValue(trx, tenantId, field, patch, target.objectRefId)
    }

    const now = new Date()
    let valueId: string
    if (expected === null) {
      valueId = randomUUID()
      if (source.table === 'entity_field_value') {
        await trx
          .insertInto('entity_field_value')
          .values({
            id: valueId,
            tenant_id: tenantId,
            object_ref_id: target.objectRefId,
            field_definition_id: field.id,
            field_type: field.field_type,
            field_scope: 'object',
            field_is_system: false,
            ...patch,
            updated_by: actor.id,
            created_at: now,
            updated_at: now,
          })
          .execute()
      } else {
        await trx
          .insertInto('board_membership_field_value')
          .values({
            id: valueId,
            tenant_id: tenantId,
            board_id: target.boardId,
            board_membership_id: target.membershipId,
            field_definition_id: field.id,
            field_type: field.field_type,
            field_scope: 'board_membership',
            field_board_id: target.boardId,
            ...patch,
            updated_by: actor.id,
            created_at: now,
            updated_at: now,
          })
          .execute()
      }
    } else {
      const updated = await trx
        .updateTable(source.table)
        .set({ ...patch, updated_by: actor.id, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', expected.value_id)
        .where(source.column, '=', source.subjectId)
        .where('field_definition_id', '=', field.id)
        .where('value_revision', '=', expected.value_revision)
        .execute()
      if (Number(updated[0]?.numUpdatedRows ?? 0) === 0) throw new CellConflictSignal()
      valueId = expected.value_id
    }

    await this.replaceOptionMapping(
      trx,
      tenantId,
      field,
      valueId,
      optionKeys,
      source.mappingTable,
      now
    )

    const cell = await this.readCell(trx, tenantId, target)
    if (cell === null || cell.token.value_id !== valueId) {
      throw new OperationError(
        'The written Board cell could not be read back',
        'BOARD_VALUE_READBACK_FAILED',
        500
      )
    }
    await this.auditCustomObjectMutation(trx, tenantId, target.objectRefId, actor, {
      kind: 'field_set',
      action: 'update',
      table: source.table,
      rowId: valueId,
      op: expected === null ? 'I' : 'U',
      fieldId: field.id,
      ...(field.scope === 'board_membership' ? { boardId: target.boardId } : {}),
    })
    return this.cellResult(target, 'set', cell)
  }

  private async writeRecordTitleCell(
    trx: Transaction<Database>,
    tenantId: string,
    field: FieldRow,
    recordId: string,
    expected: BoardCellValueToken | null,
    value: BoardFieldValueInput | null,
    actor: EntitySchemaActor
  ): Promise<RecordTitleRow | undefined> {
    if (expected?.value_id !== recordId) return undefined
    if (value === null) {
      throw stateRuleViolation(
        'required_field_cannot_be_cleared',
        `Field "${field.key}" is required and cannot be cleared`
      )
    }
    const { patch } = await this.prepareValueWrite(trx, tenantId, field, value)
    const title = patch.value_text?.trim()
    if (!title) throw new OperationError('Record title is required', 'VALIDATION_ERROR', 400)
    return this.updateRecordRow(
      trx,
      tenantId,
      field.entity_type_id,
      { record_id: recordId, expected_record_version: expected.value_revision, title },
      actor
    )
  }

  private canSeeCustomRecord(ref: ObjectRefRow, principalId?: string): boolean {
    return (
      ref.visibility_scope === 'tenant' ||
      (ref.visibility_scope === 'private' && principalId !== undefined && ref.owner_user_id === principalId)
    )
  }

  private async loadLiveRecordTitle(
    executor: DbExecutor,
    tenantId: string,
    objectRefId: string,
    entityTypeId: string,
    principalId?: string
  ): Promise<RecordTitleRow | undefined> {
    const titles = await this.loadLiveRecordTitles(executor, tenantId, [objectRefId], principalId)
    const title = titles.get(objectRefId.toLowerCase())
    return title?.entity_type_id === entityTypeId.toLowerCase() ? title : undefined
  }

  private async loadLiveRecordTitles(
    executor: DbExecutor,
    tenantId: string,
    objectRefIds: readonly string[],
    principalId?: string
  ): Promise<Map<string, RecordTitleRow & { entity_type_id: string }>> {
    if (objectRefIds.length === 0) return new Map()
    const titles = await executor
      .selectFrom('custom_entity_record as record')
      .innerJoin('object_ref as ref', (join) =>
        join
          .onRef('ref.tenant_id', '=', 'record.tenant_id')
          .onRef('ref.object_id', '=', 'record.id')
          .onRef('ref.entity_type_definition_id', '=', 'record.entity_type_id')
      )
      .select(['record.id', 'record.title', 'record.record_version', 'record.updated_at', 'record.entity_type_id', 'ref.id as ref_id'])
      .where('record.tenant_id', '=', tenantId)
      .where('record.entity_kind', '=', 'custom')
      .where('record.archived_at', 'is', null)
      .where('ref.id', '=', sql<string>`any (${objectRefIds}::uuid[])`)
      .where('ref.object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE)
      .where('ref.deleted_at', 'is', null)
      .where((eb) =>
        eb.or([
          eb('ref.visibility_scope', '=', 'tenant'),
          ...(principalId === undefined
            ? []
            : [eb.and([
                eb('ref.visibility_scope', '=', 'private'),
                eb('ref.owner_user_id', '=', principalId),
              ])]),
        ])
      )
      .execute()
    return new Map(titles.map((title) => [title.ref_id, title]))
  }

  private recordTitleCell(record: RecordTitleRow): BoardCellState {
    // The title cell token identifies the record row that holds the title and its revision.
    return {
      token: { value_id: record.id, value_revision: this.recordVersion(record) },
      value: { text: record.title },
      option_keys: [],
      updated_at: toIso(record.updated_at),
    }
  }

  /** The cell as the value reads would render it, plus the token to write against next. */
  private async readCell(
    executor: DbExecutor,
    tenantId: string,
    target: CellTarget
  ): Promise<BoardCellState | null> {
    if (target.recordTitle) {
      const record = await this.loadLiveRecordTitle(
        executor, tenantId, target.objectRefId, target.field.entity_type_id, target.recordTitle.principalId
      )
      return record ? this.recordTitleCell(record) : null
    }
    const [entry] = await this.loadValueEntries(executor, tenantId, [target.field], target.source)
    if (!entry) return null
    if (entry.revision === null) {
      // Unreachable once the fence passed; refused rather than answered with a token that cannot
      // be compared, which would turn the next write into a last-write-wins write.
      throw new OperationError(
        'Board value row carries no value_revision',
        'VALUE_REVISION_STORAGE_ABSENT',
        503
      )
    }
    return {
      token: { value_id: entry.value.value_id, value_revision: entry.revision },
      value: entry.value.value,
      option_keys: entry.value.option_keys,
      updated_at: entry.value.updated_at,
    }
  }

  private cellResult(
    target: CellTarget,
    outcome: EntityValueOutcome,
    cell: BoardCellState | null
  ): BoardCellWriteResult {
    return {
      board_id: target.boardId,
      board_membership_id: target.membershipId,
      object_ref_id: target.objectRefId,
      field: { scope: target.field.scope, field_id: target.field.id },
      field_key: target.field.key,
      field_type: target.field.field_type,
      outcome,
      cell,
      mode: this.mode,
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Relation values
  // ---------------------------------------------------------------------------------------------

  /**
   * Replace the complete target set of one relation field, as rows in `object_relationship`.
   *
   * Removal is deactivation (`is_active = false`, `valid_to` set), never a delete: the contract's
   * `single` cardinality is enforced by *"a deferred constraint trigger counting active edges"*,
   * so activity is the graph's own vocabulary for "this edge is the value now". Deleting would
   * also destroy the provenance columns the graph exists to carry.
   */
  async setRelation(
    tenantId: string,
    input: SetRelationInput,
    actor: EntitySchemaActor
  ): Promise<EntityRelationResult> {
    this.assertValueMutationEnabled()

    return this.db.transaction().execute(async (trx) => {
      await this.assertSchemaStorage(trx)
      return this.setRelationInTransaction(trx, tenantId, input, actor)
    })
  }

  /**
   * The body of `setRelation`, on the caller's already-open transaction. `createRecord` runs it for
   * each initial value so a create and its values share one commit boundary and one rule set.
   */
  private async setRelationInTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    input: SetRelationInput,
    actor: EntitySchemaActor
  ): Promise<EntityRelationResult> {
    const field = await this.loadField(trx, tenantId, input.field_id)
    if (!boardFieldIsRelation(field.field_type)) {
      throw stateRuleViolation(
        'relation_field_expected',
        `A ${field.field_type} field has no relation edges; use boards.values.set`
      )
    }
    if (field.is_system) {
      throw valueRuleViolation(['system_field_rejects_value_row'])
    }
    if (field.scope !== 'object') {
      // Unreachable through the governed create path, which refuses a Board-local relation field
      // outright. Re-asserted because a row that predates that path must not become writable.
      throw stateRuleViolation(
        'field_scope_mismatch',
        'A Board-local field cannot be relation-typed'
      )
    }
    const cardinality = boardRelationCardinalityFromConfig(asRecord(field.config_json))
    const targets = [...new Set(input.target_object_ref_ids)]
    if (cardinality === 'single' && targets.length > 1) {
      throw stateRuleViolation(
        'relation_cardinality_single_exceeded',
        `A single-cardinality relation accepts at most one target; received ${targets.length}`
      )
    }
    if (field.is_required && targets.length === 0) {
      throw stateRuleViolation(
        'required_field_cannot_be_cleared',
        'A required relation field cannot be cleared'
      )
    }

    // Contact merge locks every participant by person UUID. Acquire the same shared locks in
    // that order, including a Contact source, before any lifecycle predicate or edge write.
    const refs = await Promise.all(
      [input.source_object_ref_id, ...targets].map((id) => this.loadObjectRef(trx, tenantId, id))
    )
    const contacts = new Map<string, ObjectRefRow>()
    for (const ref of refs) if (ref?.object_type === 'contact') contacts.set(ref.object_id, ref)
    for (const contactId of [...contacts.keys()].sort()) {
      await this.contactRefIsActive(trx, tenantId, contacts.get(contactId)!, true)
    }
    // Every relation write for one source serializes on its tenant-qualified identity row. This
    // also covers the empty-edge case, where locking existing edges alone would lock nothing.
    await trx
      .selectFrom('object_ref')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.source_object_ref_id)
      .forUpdate()
      .executeTakeFirst()
    const sourceRef = await this.assertObjectRefAddressable(
      trx,
      tenantId,
      input.source_object_ref_id
    )
    await this.assertCustomRecordTypeWritable(trx, tenantId, sourceRef)
    await this.assertFieldMatchesObject(trx, tenantId, field, sourceRef)

    const allowedTypes = boardRelationTargetEntityTypeKeys(asRecord(field.config_json))
    for (const [index, target] of targets.entries()) {
      await this.assertRelationTargetAllowed(trx, tenantId, target, allowedTypes)
      const targetRef = refs[index + 1]
      if (
        input.allowed_target_object_types !== undefined &&
        targetRef !== null &&
        !input.allowed_target_object_types.includes(
          targetRef.object_type as 'task' | 'contact' | 'company'
        )
      ) {
        throw stateRuleViolation(
          'relation_target_entity_type_not_allowed',
          `Relation target ${target} is not readable through this surface`
        )
      }
    }

    const existingEdges = await trx
      .selectFrom('object_relationship')
      .select(['id', 'target_object_ref_id', 'is_active'])
      .where('tenant_id', '=', tenantId)
      .where('source_object_ref_id', '=', input.source_object_ref_id)
      .where('entity_field_definition_id', '=', field.id)
      .execute()

    if (input.expected_target_object_ref_ids !== undefined) {
      const expected = [...new Set(input.expected_target_object_ref_ids)].sort()
      const current = existingEdges
        .filter((edge) => edge.is_active === true)
        .map((edge) => edge.target_object_ref_id)
        .sort()
      if (
        expected.length !== current.length ||
        expected.some((id, index) => id !== current[index])
      ) {
        throw new BoardRelationConflictError(current)
      }
    }

    const now = new Date()
    const wanted = new Set(targets)
    const byTarget = new Map(existingEdges.map((edge) => [edge.target_object_ref_id, edge]))
    let added = 0
    let retained = 0
    let removed = 0
    const revisions: { rowId: string; op: 'I' | 'U' }[] = []

    for (const edge of existingEdges) {
      if (wanted.has(edge.target_object_ref_id) || edge.is_active === false) continue
      await trx
        .updateTable('object_relationship')
        .set({ is_active: false, valid_to: now, updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', edge.id)
        .execute()
      removed += 1
      revisions.push({ rowId: edge.id, op: 'U' })
    }

    for (const target of targets) {
      const edge = byTarget.get(target)
      if (edge && edge.is_active === true) {
        retained += 1
        continue
      }
      if (edge) {
        await trx
          .updateTable('object_relationship')
          .set({
            is_active: true,
            valid_from: now,
            valid_to: null,
            source_method: RELATION_SOURCE_METHOD[actor.type],
            updated_at: now,
          })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', edge.id)
          .execute()
        added += 1
        revisions.push({ rowId: edge.id, op: 'U' })
        continue
      }
      const edgeId = randomUUID()
      await trx
        .insertInto('object_relationship')
        .values({
          id: edgeId,
          tenant_id: tenantId,
          source_object_ref_id: input.source_object_ref_id,
          target_object_ref_id: target,
          // The one platform-seeded catalog row Board relation edges carry. A tenant never
          // writes `relationship_type_definition`, so a relation field cannot mint its own type.
          relationship_type: BOARD_FIELD_RELATION_TYPE_KEY,
          relationship_label: field.name,
          direction: 'outbound',
          source_method: RELATION_SOURCE_METHOD[actor.type],
          // A governed relation value is confirmed, not inferred; it is not a candidate that a
          // scorer produced, so it carries the graph's top confidence rather than a guess.
          confidence: 'high',
          confidence_score: 100,
          evidence_refs: jsonbLiteral<unknown[]>([]),
          verified_snippet_ids: [],
          is_active: true,
          valid_from: now,
          valid_to: null,
          entity_field_definition_id: field.id,
          created_at: now,
          updated_at: now,
        })
        .execute()
      added += 1
      revisions.push({ rowId: edgeId, op: 'I' })
    }

    if (revisions.length > 0)
      await this.auditCustomObjectMutation(trx, tenantId, sourceRef.id, actor, {
        kind: 'relation_changed',
        action: 'update',
        table: 'object_relationship',
        rowId: revisions[0]!.rowId,
        op: revisions[0]!.op,
        fieldId: field.id,
        revisions,
      })

    return {
      field_id: field.id,
      field_key: field.key,
      source_object_ref_id: input.source_object_ref_id,
      cardinality,
      target_object_ref_ids: targets,
      added,
      retained,
      removed,
      storage_present: true,
      mode: this.mode,
    }
  }

  // ---------------------------------------------------------------------------------------------
  // Shared helpers
  // ---------------------------------------------------------------------------------------------

  /** One field may be named once per create; a second entry would make the write order the value. */
  private assertInitialRefsDistinct(
    values: readonly CreateRecordInitialValue[],
    relations: readonly CreateRecordInitialRelation[]
  ): void {
    const seen = new Set<string>()
    for (const ref of [...values.map((entry) => entry.field), ...relations.map((e) => e.field)]) {
      if (seen.has(ref.field_id)) {
        throw new OperationError(
          `Field ${ref.field_id} is named more than once in one create`,
          'VALIDATION_ERROR',
          400
        )
      }
      seen.add(ref.field_id)
    }
  }

  /** The membership target: a live Board in this tenant, or the same NOT_FOUND a stranger's gets. */
  private async assertBoardLive(
    executor: DbExecutor,
    tenantId: string,
    boardId: string,
    expectedEntityTypeId?: string
  ): Promise<void> {
    const board = await executor
      .selectFrom('task_board')
      .select(['id', 'primary_entity_type_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', boardId)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!board) throw new OperationError('Board not found', 'NOT_FOUND', 404)
    if (
      expectedEntityTypeId !== undefined &&
      board.primary_entity_type_id !== expectedEntityTypeId
    ) {
      throw new OperationError('Board primary entity type has changed', 'CONFLICT', 409)
    }
  }

  /**
   * Defaults to apply and the required check, for one create, before anything is written.
   *
   * The population is the live, non-system fields of the entity type — object-scoped, plus the
   * target Board's Board-local fields when a membership is being added — which is the same field
   * set a read discloses. A field the caller named is never defaulted. A stored `default_value`
   * is written through the ordinary value path, so it must be a `BoardFieldValueInput`; one that
   * is not is a broken schema, refused rather than skipped, because silently dropping it would
   * create a record the schema says cannot look like that.
   *
   * `is_required` is the contract's service-boundary rule (the database cannot say `NOT NULL`
   * for it): a required value-carrying field needs a named or defaulted value, a required relation
   * field needs at least one named target. Board-local fields cannot be required by definition
   * rule, so only the object scope is checked.
   *
   * Two decisions (BRD-M03 review, 2026-09-25):
   * - The entity type's title field — the required `text` field `createEntityType` mints and
   *   points `title_field_id` at — is satisfied by the record's `title`. No value row is written
   *   for it, and naming it as an initial value is a 400, so the record has one title, not two.
   * - A bare create (none of `initial_values`, `initial_relations`, `board_id`) is byte-identical
   *   to the pre-BRD-M03 create (binding decision): it applies no stored default and
   *   enforces no required field, so a legacy client that sends no values keeps working on a type
   *   with required fields. Defaults and the required check apply exactly when the create opts into
   *   the initial-write path; an explicit `initial_values: []` opts in.
   */
  private async planInitialWrites(
    executor: DbExecutor,
    tenantId: string,
    input: {
      entityTypeId: string
      titleFieldId: string | null
      boardId: string | null
      values: readonly CreateRecordInitialValue[]
      relations: readonly CreateRecordInitialRelation[]
      /**
       * False for a bare create, which stays byte-identical: no stored default is written and no
       * required field is enforced.
       */
      optedIn: boolean
    }
  ): Promise<{
    objectDefaults: readonly PlannedDefault[]
    membershipDefaults: readonly PlannedDefault[]
  }> {
    const rows = (await executor
      .selectFrom('entity_field_definition')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', input.entityTypeId)
      .where('retired_in_schema_version', 'is', null)
      .orderBy('sort_order', 'asc')
      .orderBy('key', 'asc')
      .execute()) as Array<FieldRow & { default_value: unknown }>
    const { boardId, values, relations } = input

    // The title field is the record's `title`, which every create carries; naming it again as an
    // initial value would give one fact two sources, so that is refused rather than ranked.
    if (
      input.titleFieldId !== null &&
      [...values, ...relations].some((entry) => entry.field.field_id === input.titleFieldId)
    ) {
      throw new OperationError(
        'The title field is set by the record title; it cannot also be an initial value',
        'VALIDATION_ERROR',
        400
      )
    }

    const named = new Set([
      ...values.map((entry) => entry.field.field_id),
      ...relations
        .filter((entry) => entry.target_object_ref_ids.length > 0)
        .map((entry) => entry.field.field_id),
    ])

    const objectDefaults: PlannedDefault[] = []
    const membershipDefaults: PlannedDefault[] = []
    const missingRequired: string[] = []
    for (const field of rows) {
      if (field.is_system) continue
      // Satisfied by `input.title`, which the record row stores; no value row is written for it.
      if (field.id === input.titleFieldId) continue
      const inScope =
        field.scope === 'object'
          ? field.board_id === null
          : boardId !== null && field.board_id === boardId
      if (!inScope) continue

      if (input.optedIn && !named.has(field.id) && boardFieldStoresValueRow(field.field_type)) {
        const stored = field.default_value
        if (stored !== null && stored !== undefined) {
          const parsed = BoardFieldValueInputSchema.safeParse(stored)
          if (!parsed.success) {
            throw new OperationError(
              `Field "${field.key}" stores a default_value that is not a valid value write`,
              'BOARD_FIELD_DEFAULT_INVALID',
              409
            )
          }
          const planned = { field_id: field.id, field_key: field.key, value: parsed.data }
          if (field.scope === 'object') objectDefaults.push(planned)
          else membershipDefaults.push(planned)
          continue
        }
      }

      if (input.optedIn && field.scope === 'object' && field.is_required && !named.has(field.id)) {
        if (boardFieldIsRelation(field.field_type) || boardFieldStoresValueRow(field.field_type)) {
          missingRequired.push(field.key)
        }
      }
    }
    if (missingRequired.length > 0) {
      throw new OperationError(
        `A record of this entity type needs a value for its required field(s): ${missingRequired.join(', ')}`,
        'BOARD_REQUIRED_FIELD_MISSING',
        400
      )
    }
    return { objectDefaults, membershipDefaults }
  }

  /**
   * Add the new record to a Board through the membership service's own write path.
   *
   * The database decides whether this kind of object may sit on a Board at all. On the current
   * Schema V1 head `board_membership_validate_object_ref` admits only Task refs, so a custom
   * record is refused there with SQLSTATE 23514; that refusal is named here rather than surfacing
   * as an internal error, and — like every other failure in the create — takes the record with it.
   */
  private async includeOnBoard(
    executor: Transaction<Database>,
    tenantId: string,
    boardId: string,
    objectRefId: string,
    actor: EntitySchemaActor
  ): Promise<{ membership_id: string; is_active: boolean }> {
    try {
      return await this.membership.includeObjectInTransaction(executor, {
        tenantId,
        boardId,
        objectRefId,
        createdBy: actor.id,
      })
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === '23514') {
        throw new OperationError(
          `The database refused this record's Board membership: ${(error as Error).message}`,
          'BOARD_MEMBERSHIP_REFUSED',
          409
        )
      }
      throw error
    }
  }

  private assertStableKey(value: string, subject: string): string {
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
   * Turn a wire value into the full typed-column patch, and resolve its option keys.
   *
   * The column assignment is derived from `BOARD_FIELD_VALUE_INPUT_COLUMN_V1` rather than written
   * out, so a field type whose storage changes cannot leave a stale column behind here, and
   * `value_json` — the image of no input key in v1 — stays null by construction rather than by
   * remembering to set it.
   */
  private async prepareValueWrite(
    executor: DbExecutor,
    tenantId: string,
    field: FieldRow,
    value: BoardFieldValueInput
  ): Promise<{ patch: ValueColumnPatch; optionKeys: readonly OptionRow[] }> {
    try {
      assertBoardFieldFormatValue(asRecord(field.config_json), value)
    } catch (error) {
      throw new OperationError(error instanceof Error ? error.message : 'Invalid formatted value', 'VALIDATION_ERROR', 400)
    }
    const requestedOptionKeys = boardFieldValueInputOptionKeys(value)
    // The mapping's primary key is (tenant_id, value_id, option_id), so a repeated key cannot be
    // stored; refused here as the caller's error rather than surfacing as a key violation.
    const repeated = requestedOptionKeys.filter(
      (key, index) => requestedOptionKeys.indexOf(key) !== index
    )
    if (repeated.length > 0) {
      throw new OperationError(
        `Value write repeats option key(s) ${[...new Set(repeated)].map((key) => `"${key}"`).join(', ')} (duplicate_option_key)`,
        'BOARD_VALUE_RULE_VIOLATION',
        400
      )
    }
    const singleOptionKey = value.option_key ?? null
    const optionRows: OptionRow[] = []
    if (singleOptionKey !== null) {
      optionRows.push(await this.loadOption(executor, tenantId, field, singleOptionKey))
    }
    for (const key of requestedOptionKeys) {
      optionRows.push(await this.loadOption(executor, tenantId, field, key))
    }

    const patch = this.valueColumns(
      value,
      singleOptionKey === null ? null : (optionRows[0]?.id ?? null)
    )
    const violations = evaluateBoardFieldValueRules({
      field_type: field.field_type,
      field_is_system: field.is_system,
      populated_columns: boardFieldValueInputColumns(value),
      option_mapping_count: requestedOptionKeys.length,
      value_date: patch.value_date,
      value_date_end: patch.value_date_end,
    })
    if (violations.length > 0) throw valueRuleViolation(violations)

    const mappingOptions = boardFieldUsesOptionMapping(field.field_type)
      ? optionRows
      : ([] as OptionRow[])
    return { patch, optionKeys: mappingOptions }
  }

  private valueColumns(value: BoardFieldValueInput, optionId: string | null): ValueColumnPatch {
    const columns: Record<string, unknown> = {}
    for (const column of BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1) columns[column] = null
    for (const key of BOARD_FIELD_VALUE_INPUT_KEYS_V1) {
      const column = BOARD_FIELD_VALUE_INPUT_COLUMN_V1[key]
      if (column === null) continue
      const member = value[key]
      if (member !== undefined && member !== null) columns[column] = member
    }
    columns.option_id = optionId
    // Every key came from `BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1` and every value from a member of
    // `BoardFieldValueInput`, which `ValueColumnPatch` mirrors column for column. The committed
    // suite asserts that mirroring rather than trusting this cast.
    return columns as unknown as ValueColumnPatch
  }

  private async loadOption(
    executor: DbExecutor,
    tenantId: string,
    field: FieldRow,
    key: string
  ): Promise<OptionRow> {
    const row = await executor
      .selectFrom('entity_field_option')
      .select(['id', 'key', 'archived_at'])
      .where('tenant_id', '=', tenantId)
      .where('field_definition_id', '=', field.id)
      .where('key', '=', key)
      .executeTakeFirst()
    if (!row || row.archived_at !== null) {
      throw stateRuleViolation(
        'option_not_found_for_field',
        `No live option "${key}" on field "${field.key}"`,
        404
      )
    }
    return { id: row.id, key: row.key }
  }

  private async replaceOptionMapping(
    executor: DbExecutor,
    tenantId: string,
    field: FieldRow,
    valueId: string,
    optionKeys: readonly OptionRow[],
    mappingTable: 'entity_field_value_option' | 'board_membership_field_value_option',
    now: Date
  ): Promise<void> {
    if (!boardFieldUsesOptionMapping(field.field_type)) return
    await executor
      .deleteFrom(mappingTable)
      .where('tenant_id', '=', tenantId)
      .where('value_id', '=', valueId)
      .execute()
    if (optionKeys.length === 0) return
    await executor
      .insertInto(mappingTable)
      .values(
        optionKeys.map((option, index) => ({
          tenant_id: tenantId,
          value_id: valueId,
          option_id: option.id,
          field_type: 'multi_select' as const,
          sort_order: index,
          created_at: now,
        }))
      )
      .execute()
  }

  /**
   * Clear a value: the child mapping first, then the row.
   *
   * `is_required` is a service-boundary rule, and this is the boundary it applies at — the
   * database cannot express it as `NOT NULL` without breaking the additive-migration rule for a
   * required field added to a type that already has rows.
   */
  private async clearValue(
    executor: DbExecutor,
    tenantId: string,
    field: FieldRow,
    valueId: string | null,
    tables: {
      table: 'entity_field_value' | 'board_membership_field_value'
      mappingTable: 'entity_field_value_option' | 'board_membership_field_value_option'
    }
  ): Promise<EntityValueOutcome> {
    if (field.is_required) {
      throw stateRuleViolation(
        'required_field_cannot_be_cleared',
        `Field "${field.key}" is required and cannot be cleared`
      )
    }
    if (valueId === null) return 'unchanged'
    await executor
      .deleteFrom(tables.mappingTable)
      .where('tenant_id', '=', tenantId)
      .where('value_id', '=', valueId)
      .execute()
    await executor
      .deleteFrom(tables.table)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', valueId)
      .execute()
    return 'cleared'
  }

  /**
   * The `is_unique` pre-check, scoped to `(tenant_id, field_definition_id)` as the contract states.
   *
   * It reads the field's existing values and compares them in TypeScript rather than pushing
   * `btrim(lower(...))` into SQL, because the comparison must match the trigger's exactly and a
   * second dialect of the same rule is how the two drift. `is_unique` is permitted only on
   * object-scoped `text`, `url`, `email` and `number` fields, so the population this scans is
   * small by construction; the authoritative enforcement remains the constraint trigger.
   */
  private async assertUniqueValue(
    executor: DbExecutor,
    tenantId: string,
    field: FieldRow,
    patch: ValueColumnPatch,
    objectRefId: string
  ): Promise<void> {
    if (!field.is_unique || !boardFieldSupportsUnique(field.field_type)) return
    const candidate = uniqueComparisonKey(field.field_type, patch)
    if (candidate === null) return
    const rows = await executor
      .selectFrom('entity_field_value')
      .select(['object_ref_id', 'value_text', 'value_number'])
      .where('tenant_id', '=', tenantId)
      .where('field_definition_id', '=', field.id)
      .execute()
    for (const row of rows) {
      if (row.object_ref_id === objectRefId) continue
      const existing = uniqueComparisonKey(field.field_type, {
        ...patch,
        value_text: row.value_text,
        value_number: row.value_number === null ? null : Number(row.value_number),
      })
      if (existing !== null && existing === candidate) {
        throw stateRuleViolation(
          'unique_value_already_used',
          `Field "${field.key}" is unique and another object already holds this value`,
          409
        )
      }
    }
  }

  private async loadObjectRef(
    executor: DbExecutor,
    tenantId: string,
    objectRefId: string,
    lock = false
  ): Promise<ObjectRefRow | null> {
    const [row] = await this.loadObjectRefs(executor, tenantId, [objectRefId], lock)
    return row ?? null
  }

  private async loadObjectRefs(
    executor: DbExecutor,
    tenantId: string,
    objectRefIds: readonly string[],
    lock = false
  ): Promise<ObjectRefRow[]> {
    if (objectRefIds.length === 0) return []
    let query = executor
      .selectFrom('object_ref')
      .select(['id', 'object_type', 'object_id', 'entity_type_definition_id', 'deleted_at',
        'visibility_scope', 'owner_user_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sql<string>`any (${objectRefIds}::uuid[])`)
    if (lock) query = query.forShare()
    return query.execute()
  }

  /** The Contact's physical lifecycle is authoritative even when its object_ref remains live. */
  private async contactRefIsActive(
    executor: DbExecutor,
    tenantId: string,
    ref: ObjectRefRow,
    lockContact = false
  ): Promise<boolean> {
    if (ref.object_type !== 'contact') return true
    if (lockContact) {
      // Trash and merge both UPDATE the person row before changing lifecycle state. Holding this
      // lock through the Board transaction makes the subsequent domain check and value/edge write
      // one ordered operation with those canonical writers.
      const locked = await sql<{ id: string }>`select p.id from public.contact p
        where p.tenant_id = ${tenantId}::uuid and p.id = ${ref.object_id}::uuid
        for share`.execute(executor)
      if (locked.rows.length !== 1) return false
    }
    return (await this.loadActiveContactIds(executor, tenantId, [ref.object_id])).has(ref.object_id)
  }

  private async loadActiveContactIds(
    executor: DbExecutor,
    tenantId: string,
    contactIds: readonly string[]
  ): Promise<Set<string>> {
    if (contactIds.length === 0) return new Set()
    const result = await sql<{ id: string }>`select p.id from public.contact p
      where p.tenant_id = ${tenantId}::uuid and p.id = any (${contactIds}::uuid[])
        and ${activeContactPredicate('p')}`.execute(executor)
    return new Set(result.rows.map((row) => row.id))
  }

  /**
   * A value or an edge may only address a live reference in this tenant.
   *
   * The database enforces the tenant half by composite foreign key; this is the boundary that says
   * so before the write, and it additionally refuses a soft-deleted ref, which no foreign key can.
   */
  private async assertObjectRefAddressable(
    executor: DbExecutor,
    tenantId: string,
    objectRefId: string,
    lock = true
  ): Promise<ObjectRefRow> {
    const ref = await this.loadObjectRef(executor, tenantId, objectRefId, lock)
    if (ref === null || !(await this.contactRefIsActive(executor, tenantId, ref, lock))) {
      throw stateRuleViolation(
        'relation_target_not_in_tenant',
        'Object reference not found in this tenant',
        404
      )
    }
    if (ref.deleted_at !== null) {
      throw new OperationError('Object reference is deleted', 'CONFLICT', 409)
    }
    return ref
  }

  /** Archived custom types retain readable records but cannot accept new values or edges. */
  private async assertCustomRecordTypeWritable(
    executor: DbExecutor,
    tenantId: string,
    ref: ObjectRefRow
  ): Promise<void> {
    if (ref.object_type !== BOARD_CUSTOM_RECORD_OBJECT_TYPE) return
    if (ref.entity_type_definition_id === null) {
      throw new OperationError('Object record type is unavailable for writes', 'NOT_FOUND', 404)
    }
    const type = await executor
      .selectFrom('entity_type_definition')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', ref.entity_type_definition_id)
      .where('entity_kind', '=', 'custom')
      .where('backing_type', '=', 'generic_record')
      .where('status', '=', 'active')
      .where('archived_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!type) {
      throw new OperationError('Object type is unavailable for writes', 'NOT_FOUND', 404)
    }
  }

  /**
   * The entity type an `object_ref` resolves to, in the only two ways the contract allows.
   *
   * A custom record names its type directly in `object_ref.entity_type_definition_id`. A native
   * object is resolved by the `backing_object_type` its adapter registered on
   * `entity_type_definition`. There is no third lookup and no second registry, which is
   * `B03 non_goals[0]` in the one place a value write could otherwise have grown one.
   */
  private async resolveEntityTypeForRef(
    executor: DbExecutor,
    tenantId: string,
    ref: { object_type: string; entity_type_definition_id: string | null },
    lock = false
  ): Promise<{ id: string; key: string; title_field_id: string | null } | null> {
    const [type] = await this.resolveEntityTypesForRefs(executor, tenantId, [ref], lock)
    return type ?? null
  }

  private async resolveEntityTypesForRefs(
    executor: DbExecutor,
    tenantId: string,
    refs: readonly Pick<ObjectRefRow, 'object_type' | 'entity_type_definition_id'>[],
    lock = false
  ) {
    if (refs.length === 0) return []
    const ids = new Set<string>()
    const objectTypes = new Set<string>()
    for (const ref of refs) {
      if (ref.entity_type_definition_id !== null) ids.add(ref.entity_type_definition_id)
      else objectTypes.add(ref.object_type)
    }
    const query = executor
      .selectFrom('entity_type_definition')
      .select(['id', 'key', 'title_field_id', 'backing_object_type'])
      .where('tenant_id', '=', tenantId)
      .where((eb) => eb.or([
        ...(ids.size === 0 ? [] : [eb('id', '=', sql<string>`any (${[...ids]}::uuid[])`)]),
        ...(objectTypes.size === 0 ? [] : [eb('backing_object_type', '=', sql<string>`any (${[...objectTypes]}::text[])`)]),
      ]))
    const types = await (lock ? query.forShare() : query).execute()
    const byId = new Map(types.map((type) => [type.id, type]))
    const byObjectType = new Map(types.map((type) => [type.backing_object_type, type]))
    return refs.map((ref) => ref.entity_type_definition_id !== null
      ? byId.get(ref.entity_type_definition_id.toLowerCase()) ?? null
      : byObjectType.get(ref.object_type) ?? null)
  }

  /**
   * A value may only be written against the object's own entity type.
   *
   * Nothing in the storage contract links `entity_field_value.object_ref_id` to the field's
   * `entity_type_id` — the composite foreign keys cover tenant, type, scope and Board, but the
   * value row does not carry the object's entity type, so no check can. Without this boundary a
   * Contact field could be written onto a Task, and `is_required`, which the contract defines
   * *"for the object's own entity type"*, would have nothing to be required of.
   *
   * It fails closed. If the reference resolves to no entity type at all, the adapter seed has not
   * run for it and the write is refused rather than admitted unchecked.
   */
  private async assertFieldMatchesObject(
    executor: DbExecutor,
    tenantId: string,
    field: FieldRow,
    ref: { id: string; object_type: string; entity_type_definition_id: string | null },
    lockType = false
  ) {
    const entityType = await this.resolveEntityTypeForRef(executor, tenantId, ref, lockType)
    if (!entityType || entityType.id !== field.entity_type_id) {
      throw stateRuleViolation(
        'field_entity_type_mismatch',
        `Field "${field.key}" belongs to another entity type than object reference ${ref.id} resolves to (${entityType?.key ?? 'unresolved'})`
      )
    }
    return entityType
  }

  /**
   * A relation target must be in the tenant and, when the field restricts its targets, of an
   * allowed entity type.
   *
   * `null` allowed types is the specification's generic relation: no restriction, and therefore no
   * entity-type resolution demanded of a target whose adapter seed may not exist.
   */
  private async assertRelationTargetAllowed(
    executor: DbExecutor,
    tenantId: string,
    targetObjectRefId: string,
    allowedTypeKeys: readonly string[] | null
  ): Promise<void> {
    const ref = await this.loadObjectRef(executor, tenantId, targetObjectRefId, true)
    if (
      ref === null ||
      ref.deleted_at !== null ||
      !(await this.contactRefIsActive(executor, tenantId, ref, true))
    ) {
      throw stateRuleViolation(
        'relation_target_not_in_tenant',
        'Relation target is not addressable in this tenant',
        404
      )
    }
    if (allowedTypeKeys === null) return
    const entityType = await this.resolveEntityTypeForRef(executor, tenantId, ref)
    if (!entityType || !allowedTypeKeys.includes(entityType.key)) {
      if (allowedTypeKeys.includes('contact')) {
        throw stateRuleViolation(
          'relation_target_not_in_tenant',
          'Relation target is not addressable in this tenant',
          404
        )
      }
      throw stateRuleViolation(
        'relation_target_entity_type_not_allowed',
        `Relation target ${targetObjectRefId} resolves to ${entityType?.key ?? 'an unknown entity type'}, which this field does not allow`
      )
    }
  }

  private valueResult(
    field: FieldRow,
    valueId: string | null,
    outcome: EntityValueOutcome,
    optionKeys: readonly string[]
  ): EntityValueResult {
    return {
      scope: field.scope,
      field_id: field.id,
      field_key: field.key,
      field_type: field.field_type,
      value_id: outcome === 'cleared' || outcome === 'unchanged' ? null : valueId,
      outcome,
      option_keys: optionKeys,
      storage_present: true,
      mode: this.mode,
    }
  }

  private async loadField(
    executor: DbExecutor,
    tenantId: string,
    fieldId: string
  ): Promise<FieldRow> {
    const row = await executor
      .selectFrom('entity_field_definition')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fieldId)
      .executeTakeFirst()
    if (!row) throw new OperationError('Field definition not found', 'NOT_FOUND', 404)
    const field = row as FieldRow
    if (field.retired_in_schema_version !== null) {
      throw new OperationError('A retired field cannot take a value', 'CONFLICT', 409)
    }
    return field
  }

  private async loadEntityType(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string
  ): Promise<EntityTypeRow> {
    const row = await executor
      .selectFrom('entity_type_definition')
      .select(['id', 'entity_kind', 'status', 'title_field_id', 'schema_version'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityTypeId)
      // FOR SHARE: a record create reads the field set (defaults, required, the title field) and
      // must not interleave with a schema write that changes it. Schema writes take this row
      // `FOR UPDATE` (`EntitySchemaService.loadEntityTypeForUpdate`), so the two serialize.
      .forShare()
      .executeTakeFirst()
    if (!row) throw new OperationError('Entity type not found', 'NOT_FOUND', 404)
    return row as EntityTypeRow
  }

  private async loadRecordForUpdate(
    executor: DbExecutor,
    tenantId: string,
    recordId: string
  ): Promise<RecordRow> {
    const row = await executor
      .selectFrom('custom_entity_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', recordId)
      .forUpdate()
      .executeTakeFirst()
    if (!row) throw new OperationError('Custom entity record not found', 'NOT_FOUND', 404)
    return row as RecordRow
  }

  private async loadBoardRecordForWrite(
    executor: DbExecutor,
    tenantId: string,
    input: ArchiveRecordInput
  ): Promise<{ record: RecordRow; objectRefId: string }> {
    const missing = () =>
      new OperationError(
        input.board_id ? 'Board record not found' : 'Object record not found',
        'NOT_FOUND',
        404
      )
    if (!/^[1-9][0-9]{0,17}$/u.test(input.expected_record_version)) {
      throw new OperationError('Invalid expected record version', 'VALIDATION_ERROR', 400)
    }
    if (input.board_id === undefined) {
      const record = await this.loadRecordForUpdate(executor, tenantId, input.record_id)
      const entityType = await executor
        .selectFrom('entity_type_definition')
        .select(['id', 'entity_kind', 'backing_type', 'status', 'archived_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', record.entity_type_id)
        .forShare()
        .executeTakeFirst()
      if (
        !entityType ||
        entityType.entity_kind !== 'custom' ||
        entityType.backing_type !== 'generic_record' ||
        entityType.status !== 'active' ||
        entityType.archived_at !== null
      ) {
        throw missing()
      }
      const ref = await executor
        .selectFrom('object_ref')
        .select(['id', 'deleted_at'])
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE)
        .where('object_id', '=', record.id)
        .where('entity_type_definition_id', '=', entityType.id)
        .forShare()
        .executeTakeFirst()
      if (!ref || (ref.deleted_at === null) !== (record.archived_at === null)) throw missing()
      const currentVersion = this.recordVersion(record)
      if (currentVersion !== input.expected_record_version) {
        throw new BoardRecordVersionConflictError(currentVersion)
      }
      return { record, objectRefId: ref.id }
    }
    const board = await executor
      .selectFrom('task_board')
      .select(['primary_entity_type_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.board_id)
      .where('archived_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!board?.primary_entity_type_id) throw missing()
    const entityType = await executor
      .selectFrom('entity_type_definition')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', board.primary_entity_type_id)
      .where('entity_kind', '=', 'custom')
      .where('backing_type', '=', 'generic_record')
      .where('status', '=', 'active')
      .where('archived_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!entityType) throw missing()
    const record = await this.loadRecordForUpdate(executor, tenantId, input.record_id)
    if (record.entity_type_id !== entityType.id) throw missing()
    const currentVersion = this.recordVersion(record)
    const ref = await executor
      .selectFrom('object_ref')
      .select(['id', 'deleted_at'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE)
      .where('object_id', '=', record.id)
      .where('entity_type_definition_id', '=', entityType.id)
      .forShare()
      .executeTakeFirst()
    if (!ref || (ref.deleted_at === null) !== (record.archived_at === null)) throw missing()
    const membership = await executor
      .selectFrom('board_membership')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('board_id', '=', input.board_id)
      .where('object_ref_id', '=', ref.id)
      .where('is_active', '=', true)
      .forShare()
      .executeTakeFirst()
    if (!membership) throw missing()
    // Authority has been established before a version is disclosed or compared.
    if (currentVersion !== input.expected_record_version) {
      throw new BoardRecordVersionConflictError(currentVersion)
    }
    return { record, objectRefId: ref.id }
  }

  private async validateRestoredRecord(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string,
    objectRefId: string
  ): Promise<void> {
    const invalid = () =>
      new OperationError(
        'Archived record no longer satisfies its current schema or relations',
        'BOARD_RECORD_RESTORE_INVALID',
        409
      )
    const entityType = await executor
      .selectFrom('entity_type_definition')
      .select(['title_field_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', entityTypeId)
      .where('status', '=', 'active')
      .where('archived_at', 'is', null)
      .forShare()
      .executeTakeFirst()
    if (!entityType) throw invalid()
    const fields = await executor
      .selectFrom('entity_field_definition')
      .select([
        'id',
        'field_type',
        'scope',
        'board_id',
        'is_system',
        'is_required',
        'config_json',
        'retired_in_schema_version',
        'archived_at',
      ])
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', entityTypeId)
      .execute()
    const byId = new Map(fields.map((field) => [field.id, field]))
    const values = await executor
      .selectFrom('entity_field_value')
      .select('field_definition_id')
      .where('tenant_id', '=', tenantId)
      .where('object_ref_id', '=', objectRefId)
      .execute()
    const valueIds = new Set(values.map((value) => value.field_definition_id))
    for (const fieldId of valueIds) {
      const field = byId.get(fieldId)
      if (
        !field ||
        field.scope !== 'object' ||
        field.board_id !== null ||
        field.retired_in_schema_version !== null ||
        field.archived_at !== null ||
        !boardFieldStoresValueRow(field.field_type)
      ) {
        throw invalid()
      }
    }
    const edges = await executor
      .selectFrom('object_relationship')
      .select(['entity_field_definition_id', 'target_object_ref_id'])
      .where('tenant_id', '=', tenantId)
      .where('source_object_ref_id', '=', objectRefId)
      .where('is_active', '=', true)
      .execute()
    const edgesByField = new Map<string, string[]>()
    for (const edge of edges) {
      const fieldId = edge.entity_field_definition_id
      const field = fieldId === null ? null : byId.get(fieldId)
      if (
        !field ||
        field.scope !== 'object' ||
        field.board_id !== null ||
        field.retired_in_schema_version !== null ||
        field.archived_at !== null ||
        !boardFieldIsRelation(field.field_type)
      ) {
        throw invalid()
      }
      const targets = edgesByField.get(field.id) ?? []
      targets.push(edge.target_object_ref_id)
      edgesByField.set(field.id, targets)
      try {
        await this.assertRelationTargetAllowed(
          executor,
          tenantId,
          edge.target_object_ref_id,
          boardRelationTargetEntityTypeKeys(asRecord(field.config_json))
        )
      } catch (error) {
        if (error instanceof OperationError) throw invalid()
        throw error
      }
    }
    for (const field of fields) {
      if (
        field.is_system ||
        field.scope !== 'object' ||
        field.board_id !== null ||
        field.retired_in_schema_version !== null ||
        field.archived_at !== null
      ) {
        continue
      }
      const targets = edgesByField.get(field.id) ?? []
      if (
        (boardFieldIsRelation(field.field_type) &&
          boardRelationCardinalityFromConfig(asRecord(field.config_json)) === 'single' &&
          targets.length > 1) ||
        (field.is_required &&
          field.id !== entityType.title_field_id &&
          (boardFieldIsRelation(field.field_type)
            ? targets.length === 0
            : boardFieldStoresValueRow(field.field_type) && !valueIds.has(field.id)))
      ) {
        throw invalid()
      }
    }
  }

  private async assertCanonicalKeyFree(
    executor: DbExecutor,
    tenantId: string,
    entityTypeId: string,
    canonicalKey: string,
    exceptRecordId: string | null
  ): Promise<void> {
    const rows = await executor
      .selectFrom('custom_entity_record')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('entity_type_id', '=', entityTypeId)
      .where('canonical_key', '=', canonicalKey)
      .execute()
    if (rows.some((row) => row.id !== exceptRecordId)) {
      throw new OperationError(
        `A record with canonical key "${canonicalKey}" already exists for this entity type`,
        'CONFLICT',
        409
      )
    }
  }

  private async loadRecordResult(
    executor: DbExecutor,
    tenantId: string,
    recordId: string
  ): Promise<EntityRecordResult> {
    const row = await executor
      .selectFrom('custom_entity_record')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', recordId)
      .executeTakeFirst()
    if (!row) throw new OperationError('Custom entity record not found', 'NOT_FOUND', 404)
    const record = row as RecordRow
    const ref = await executor
      .selectFrom('object_ref')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('object_type', '=', BOARD_CUSTOM_RECORD_OBJECT_TYPE)
      .where('object_id', '=', recordId)
      .executeTakeFirst()
    return {
      record: {
        id: record.id,
        entity_type_id: record.entity_type_id,
        title: record.title,
        canonical_key: record.canonical_key,
        created_by_type: record.created_by_type,
        created_by_id: record.created_by_id,
        record_version: this.recordVersion(record),
        archived_at: toIso(record.archived_at),
      },
      object_ref_present: Boolean(ref),
      object_ref_id: ref?.id ?? null,
      storage_present: true,
      mode: this.mode,
    }
  }

  private recordVersion(record: Pick<RecordRow, 'record_version'>): string {
    const version = String(record.record_version)
    if (!/^[1-9][0-9]{0,17}$/u.test(version)) {
      throw new OperationError(
        'Board record version storage is not available',
        'BOARD_RECORD_VERSION_STORAGE_ABSENT',
        503
      )
    }
    return version
  }
}

interface OptionRow {
  id: string
  key: string
}

interface PlannedDefault {
  readonly field_id: string
  readonly field_key: string
  readonly value: BoardFieldValueInput
}

interface ObjectRefRow {
  id: string
  object_type: string
  object_id: string
  entity_type_definition_id: string | null
  deleted_at: Date | null
  visibility_scope: string
  owner_user_id: string | null
}

interface EntityTypeRow {
  id: string
  entity_kind: 'system' | 'custom'
  status: 'active' | 'archived'
  /** The field `createEntityType` mints for the record title; `input.title` is its value. */
  title_field_id: string | null
  schema_version: number
}

interface RecordRow {
  id: string
  tenant_id: string
  entity_type_id: string
  title: string
  canonical_key: string | null
  created_by_type: BoardRecordCreatedByType
  created_by_id: string | null
  record_version: string
  archived_at: Date | null
}

type RecordTitleRow = Pick<RecordRow, 'id' | 'title' | 'record_version'> & { updated_at: Date }

/** The field columns a read needs. Deliberately narrower than `FieldRow`, which a write needs. */
interface ReadFieldRow {
  id: string
  key: string
  field_type: BoardEntityFieldType
  scope: BoardFieldScope
  is_system: boolean
  board_id: string | null
}

/** One value row of either value table; the two carry identical typed columns by contract. */
interface ValueReadRow {
  id: string
  field_definition_id: string
  value_text: string | null
  value_number: string | number | null
  value_boolean: boolean | null
  value_date: Date | string | null
  value_datetime: Date | string | null
  value_date_end: Date | string | null
  value_json: null
  option_id: string | null
  updated_at: Date | string | null
  /** Present only once the revision migration is applied; `pg` returns a `BIGINT` as a string. */
  value_revision?: string | number | null
}

/** Where one subject's values live: which table pair, keyed by which subject column. */
interface ValueSource {
  readonly table: 'entity_field_value' | 'board_membership_field_value'
  readonly mappingTable: 'entity_field_value_option' | 'board_membership_field_value_option'
  readonly column: 'object_ref_id' | 'board_membership_id'
  readonly subjectId: string
  readonly scope: BoardFieldScope
}

interface FieldRow {
  id: string
  tenant_id: string
  entity_type_id: string
  board_id: string | null
  archived_at: Date | null
  key: string
  name: string
  field_type: BoardEntityFieldType
  scope: BoardFieldScope
  is_system: boolean
  is_required: boolean
  is_unique: boolean
  config_json: unknown
  retired_in_schema_version: number | null
}

export const entityValueService = new EntityValueService()
