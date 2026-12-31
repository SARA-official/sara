import { z } from 'zod'

import {
  BOARD_ENTITY_FIELD_TYPES_V1,
  BOARD_FIELD_RULE_CODES_V1,
  BOARD_VALUE_RULE_CODES_V1,
  BoardFieldValueInputSchema,
  boardFieldIsComputed,
  boardFieldIsRelation,
  boardFieldUniqueComparisonKey,
  boardFieldSupportsOptions,
  boardFieldUsesOptionMapping,
  boardFieldValueInputColumns,
  evaluateBoardFieldDefinitionRules,
  evaluateBoardFieldValueRules,
  type BoardEntityFieldType,
  type BoardEntityKind,
  type BoardFieldScope,
  type BoardFieldValueInput,
  type BoardRelationCardinality,
} from './entity-schema'
import {
  BOARD_MANIFEST_FIELD_TYPES_V1,
  BOARD_MANIFEST_V1,
  BoardManifestV1Schema,
  PortableJsonObjectSchema,
  canonicalRecordEntries,
  hasOwnMember,
  isForbiddenPortableKey,
  normalizePortableKey,
  type BoardManifestV1,
  type PortableJsonObject,
  type PortableJsonValue,
} from './manifest-v1'
import type { BoardQueryFilter } from './query-ast'
import { BoardViewConfigSchema, type BoardViewConfig } from './view'

/**
 * CB-TEMPLATE / BRD-M11 — the semantic layer of the portable `board-manifest.v1` template.
 *
 * `./manifest-v1` is the existing outer parser and stays the first gate: it fixes the outer shape,
 * stable keys, cross-references and the portability guard for every free-form `config` object. This
 * module is the second gate the specification asks for ("import first runs the existing manifest
 * parser, then the new semantic compatibility adapter"). It gives each `config` a closed, typed
 * meaning, bridges the manifest's legacy field vocabulary onto the BRD3 runtime enum, and produces
 * one canonical, representation-independent form plus the stable string an install/dry-run token
 * hashes.
 *
 * Nothing here installs anything. The canonical form is a *plan input*: native entity types and
 * native fields are declarations the server resolves against its registry, never instructions to
 * create a duplicate native row; option, relation-target and field references stay stable keys the
 * server resolves inside the install transaction. The manifest is the one place portable keys stand
 * in for runtime ids, and this module is where that substitution is checked.
 *
 * Reuse, not restatement: field-definition rules, value rules and the value wire shape come from
 * `./entity-schema`; the saved-view configuration is validated by `BoardViewConfigSchema` from
 * `./view` itself, with only the Board binding left for the installer to supply.
 */

// ---------------------------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------------------------

/** The typed, namespaced contract a portable view `config` declares. */
export const BOARD_VIEW_CONFIG_PORTABLE_CONTRACT_V1 = 'sara.board-view-config.v1' as const

/** Marks the output of `normalizeBoardManifestV1`; it is not itself an importable manifest. */
export const BOARD_MANIFEST_V1_CANONICAL_CONTRACT = 'board-manifest.v1.canonical' as const

/** Versions the hash input separately from the manifest, so a canonicalisation fix is visible. */
export const BOARD_MANIFEST_V1_HASH_INPUT_VERSION = 'board-manifest.v1.hash-input.1' as const

/**
 * Size ceilings for one portable manifest. They bound request shape before any database work; they
 * are not quotas. `max_seed_records` is the specification's atomic single-transaction import bound
 * (≤1000 records); larger imports are a staged job, which this contract does not describe.
 *
 * `max_nodes` is the effective overall bound and is checked first, before any per-section cap. The
 * per-section caps multiply out far beyond it (1000 seeds × 200 entries alone is ~1M values), so a
 * manifest can hit `manifest_too_large` while every section is individually within its cap. The
 * section caps still matter: they bound the shape the installer iterates over (e.g. 51 entity types
 * in a small document) independently of the document's total size.
 */
export const BOARD_MANIFEST_V1_LIMITS = Object.freeze({
  max_depth: 24,
  max_nodes: 100_000,
  max_string_length: 10_000,
  max_key_length: 100,
  max_name_length: 200,
  max_description_length: 2_000,
  max_entity_types: 50,
  max_fields: 1_000,
  max_fields_per_entity: 200,
  max_options_per_field: 200,
  max_relation_targets: 20,
  max_relations: 200,
  max_scopes: 50,
  max_views: 100,
  max_formulas: 200,
  max_templates: 50,
  max_seed_records: 1_000,
  max_seed_entries_per_record: 200,
  max_read_only_projection_fields: 200,
  max_view_capabilities: 10,
})

/**
 * Stable keys in a portable manifest: lower case, starting alphanumeric, `_ . : -` as separators.
 * Stricter than the outer parser's key rule on purpose — the outer parser only forbids whitespace
 * and UUIDs; a key that the installer will persist as identity also has to be unambiguous in URLs,
 * logs and the hash input.
 */
export const BOARD_MANIFEST_PORTABLE_KEY_PATTERN = /^[a-z0-9][a-z0-9_.:-]{0,99}$/

const TOKEN_PATTERN = /^[a-z0-9#_-]{1,32}$/i
const CURRENCY_PATTERN = /^[A-Z]{3}$/
const DECIMAL_STRING_PATTERN = /^-?(?:0|[1-9]\d{0,17})(?:\.\d{1,6})?$/
const SYNC_SOURCE_PATTERN = /^[a-z0-9][a-z0-9._:-]{0,199}$/i
/**
 * A URL-shaped string with a scheme that executes or inlines content: the scheme must be followed
 * directly by a non-space, so a label such as "Data: quarterly numbers" is prose, not a URL.
 * Tested only after `stripInvisible`, because browsers ignore tab/newline inside a scheme.
 */
const EXECUTABLE_SCHEME_PATTERN = /^\s*(?:javascript|vbscript|data|file|blob):\S/i
/** Every control character (`\p{Cc}`: tab, newline, C0, DEL, C1) and format character (`\p{Cf}`). */
const INVISIBLE_CHARACTERS = /[\p{Cc}\p{Cf}]/gu
/** Member names are machine identifiers: printable ASCII after NFKC and the invisible strip. */
const PORTABLE_MEMBER_NAME_PATTERN = /^[\x20-\x7e]*$/
const RUNTIME_IDENTITY_SUFFIXES = ['_id', '_ids', '_uuid', '_uuids'] as const

/**
 * Tokens that make a member name carry behaviour rather than configuration. A template configures
 * the generic engine; it never ships something for the engine to execute or call. Matched per
 * token of the normalized name (split on `_ . - :` and camel case), so `custom_sql`,
 * `installScript` and `on_create_hook` are caught as well as the bare words. `handler` counts only as
 * the LAST token (`click_handler`, `errorHandler`), so a descriptive key such as `handler_name` stays
 * configuration. A leading `on` counts only when an event verb follows it (`on_install`,
 * `onCreate`, `on_change`), so business flags such as `on_hold`, `on_call` or `on_time` stay data.
 */
const EXECUTABLE_KEY_TOKENS = new Set([
  'callback',
  'callbacks',
  'cmd',
  'command',
  'commands',
  'eval',
  'exec',
  'hook',
  'hooks',
  'script',
  'scripts',
  'shell',
  'sql',
  'webhook',
  'webhooks',
])

function stripInvisible(value: string): string {
  return value.normalize('NFKC').replace(INVISIBLE_CHARACTERS, '')
}

/** Tokens that only mark behaviour when they end the name (`click_handler`, not `handler_name`). */
const EXECUTABLE_TRAILING_TOKENS = new Set(['handler', 'handlers'])

/** Event verbs that turn a leading `on` into the event-handler shape (`on_install`, `onCreate`). */
const EVENT_HANDLER_VERBS = new Set([
  'archive',
  'blur',
  'change',
  'click',
  'complete',
  'create',
  'delete',
  'error',
  'event',
  'focus',
  'import',
  'input',
  'install',
  'load',
  'message',
  'move',
  'publish',
  'remove',
  'save',
  'submit',
  'sync',
  'uninstall',
  'update',
  'upgrade',
  'write',
])

function isExecutableMemberName(normalizedName: string): boolean {
  const tokens = normalizedName.split('_').filter((token) => token.length > 0)
  const last = tokens[tokens.length - 1]
  return (
    tokens.some((token) => EXECUTABLE_KEY_TOKENS.has(token)) ||
    (last !== undefined && EXECUTABLE_TRAILING_TOKENS.has(last)) ||
    (tokens.length > 1 && tokens[0] === 'on' && EVENT_HANDLER_VERBS.has(tokens[1] ?? ''))
  )
}

/** The manifest field types that are not BRD3 runtime types: target-entity shortcuts. */
export type BoardManifestLegacyRelationAlias = Exclude<
  (typeof BOARD_MANIFEST_FIELD_TYPES_V1)[number],
  BoardEntityFieldType
>

/**
 * Legacy target-entity shortcuts → the native entity type key a `relation` field targets.
 *
 * Typed as a total record over the alias set, so a new manifest field type that is not a runtime
 * type fails to compile here instead of passing through unmapped. `null` means the mapping depends
 * on the tenant's native registry (Project versus Initiative, Hat) and is never guessed: such a field
 * is rejected with `native_mapping_required` and the author states the relation explicitly.
 */
export const BOARD_MANIFEST_LEGACY_RELATION_ALIASES_V1: Readonly<
  Record<BoardManifestLegacyRelationAlias, string | null>
> = Object.freeze({
  contact: 'contact',
  company: 'company',
  initiative: 'initiative',
  goal: 'initiative_goal',
  milestone: 'initiative_deliverable',
  task: 'task',
  asset: 'asset',
  project: null,
  hat: null,
})

/**
 * Named capabilities an inactive view waits for. A view whose semantics the current saved-view
 * contract cannot express is installed inactive with its exact dependency — never as a working
 * screen that silently drops a filter.
 */
export const BOARD_MANIFEST_VIEW_CAPABILITIES_V1 = [
  'current_actor_binding',
  'relative_date_window',
  'activity_coverage_filter',
  'option_field_refs',
  'relation_field_refs',
  'user_field_refs',
  'formula_fields',
  'calendar_view',
  'timeline_view',
  'dashboard_view',
] as const
export type BoardManifestViewCapability = (typeof BOARD_MANIFEST_VIEW_CAPABILITIES_V1)[number]

const VIEW_TYPE_CAPABILITY: Readonly<Record<string, BoardManifestViewCapability>> = Object.freeze({
  calendar: 'calendar_view',
  timeline: 'timeline_view',
  dashboard: 'dashboard_view',
})

export const BOARD_MANIFEST_PROJECTION_DIRECTIONS_V1 = [
  'read_projection',
  'one_way_import',
] as const
export const BOARD_MANIFEST_STATUS_AUTHORITIES_V1 = ['controlling', 'source'] as const
export const BOARD_MANIFEST_NUMBER_STORAGES_V1 = ['plain', 'minor_units', 'basis_points'] as const
export const BOARD_MANIFEST_NUMBER_DISPLAY_KINDS_V1 = ['plain', 'currency', 'percentage'] as const
export const BOARD_MANIFEST_DERIVED_KINDS_V1 = ['last_linked_activity'] as const

// ---------------------------------------------------------------------------------------------
// Issues
// ---------------------------------------------------------------------------------------------

export const BOARD_MANIFEST_ISSUE_CODES_V1 = [
  'manifest_invalid',
  'manifest_too_deep',
  'manifest_too_large',
  'unportable_value',
  'string_too_long',
  'executable_content',
  'runtime_identity_key',
  'member_name_invalid',
  'section_cap_exceeded',
  'key_format',
  'entity_kind_required',
  'entity_type_config_invalid',
  'field_config_invalid',
  'native_mapping_required',
  'alias_target_conflict',
  'temporal_kind_invalid',
  'native_projection_on_custom',
  'native_field_constraint',
  'options_required',
  'option_duplicate',
  'option_default_invalid',
  'number_config_invalid',
  'default_value_invalid',
  'unique_field_default_forbidden',
  'value_unportable',
  'relation_target_unknown',
  'relation_mismatch',
  'title_field_type',
  'view_config_invalid',
  'view_type_mismatch',
  'view_requires_inactive',
  'view_scope_mismatch',
  'view_field_unknown',
  'view_field_type_mismatch',
  'view_field_keys_mismatch',
  'seed_entries_required',
  'seed_native_entity',
  'seed_field_scope',
  'seed_field_duplicate',
  'seed_value_invalid',
  'seed_required_missing',
  'unique_value_already_used',
  'option_not_found_for_field',
  'sync_source_invalid',
  'projection_invalid',
  ...BOARD_FIELD_RULE_CODES_V1,
  ...BOARD_VALUE_RULE_CODES_V1,
] as const
export type BoardManifestIssueCode = (typeof BOARD_MANIFEST_ISSUE_CODES_V1)[number]

export interface BoardManifestIssue {
  readonly code: BoardManifestIssueCode
  readonly path: readonly (string | number)[]
  readonly message: string
}

export class BoardManifestNormalizationError extends Error {
  readonly issues: readonly BoardManifestIssue[]

  constructor(issues: readonly BoardManifestIssue[]) {
    const first = issues[0]
    super(
      first
        ? `board-manifest.v1 rejected (${issues.length} issue${issues.length === 1 ? '' : 's'}): ${first.code} at ${first.path.join('.') || '<root>'}: ${first.message}`
        : 'board-manifest.v1 rejected'
    )
    this.name = 'BoardManifestNormalizationError'
    this.issues = issues
  }
}

type Path = (string | number)[]

class IssueSink {
  readonly issues: BoardManifestIssue[] = []

  add(code: BoardManifestIssueCode, path: Path, message: string): void {
    this.issues.push({ code, path, message })
  }

  addZod(code: BoardManifestIssueCode, basePath: Path, error: z.ZodError): void {
    for (const issue of error.issues) {
      this.add(
        code,
        [
          ...basePath,
          ...issue.path.map((part) => (typeof part === 'number' ? part : String(part))),
        ],
        issue.message
      )
    }
  }

  get empty(): boolean {
    return this.issues.length === 0
  }
}

// ---------------------------------------------------------------------------------------------
// Typed config schemas
// ---------------------------------------------------------------------------------------------

const PortableKeySchema = z
  .string()
  .regex(BOARD_MANIFEST_PORTABLE_KEY_PATTERN, 'Expected a lower-case portable stable key')
const NameSchema = z.string().trim().min(1).max(BOARD_MANIFEST_V1_LIMITS.max_name_length)
const TokenSchema = z.string().regex(TOKEN_PATTERN, 'Expected a short presentation token')
const DecimalStringSchema = z
  .string()
  .regex(DECIMAL_STRING_PATTERN, 'Expected a canonical decimal string')

export const BoardManifestEntityTypeConfigV1Schema = z.discriminatedUnion('entity_kind', [
  z.strictObject({
    entity_kind: z.literal('custom'),
    name_plural: NameSchema.optional(),
    icon: TokenSchema.optional(),
    color: TokenSchema.optional(),
  }),
  z.strictObject({
    /** A resolve declaration: the native type must already exist in the server registry. */
    entity_kind: z.literal('system'),
    backing_object_type: PortableKeySchema,
    name_plural: NameSchema.optional(),
    icon: TokenSchema.optional(),
    color: TokenSchema.optional(),
  }),
])
export type BoardManifestEntityTypeConfigV1 = z.infer<typeof BoardManifestEntityTypeConfigV1Schema>

export const BoardManifestFieldOptionV1Schema = z.strictObject({
  key: PortableKeySchema,
  label: NameSchema,
  color: TokenSchema.optional(),
  is_default: z.boolean().optional(),
})
export type BoardManifestFieldOptionV1 = z.infer<typeof BoardManifestFieldOptionV1Schema>

export const BoardManifestNumberDisplayV1Schema = z.strictObject({
  kind: z.enum(BOARD_MANIFEST_NUMBER_DISPLAY_KINDS_V1),
  currency: z.string().regex(CURRENCY_PATTERN, 'Expected an ISO-4217 currency code').optional(),
  scale: z.number().int().min(0).max(6).optional(),
})

export const BoardManifestResultUnitV1Schema = z.strictObject({
  kind: z.enum(BOARD_MANIFEST_NUMBER_STORAGES_V1),
  currency: z.string().regex(CURRENCY_PATTERN, 'Expected an ISO-4217 currency code').optional(),
  scale: z.number().int().min(0).max(6).optional(),
})

/**
 * The closed field `config`. Every member is optional; which members a field type may carry is
 * decided in `normalizeField`, from the runtime type the portable type resolves to.
 */
export const BoardManifestFieldConfigV1Schema = z.strictObject({
  required: z.boolean().optional(),
  unique: z.boolean().optional(),
  default_value: BoardFieldValueInputSchema.optional(),
  /** Legacy shorthand for `default_value: { option_key }`. */
  default_option_key: PortableKeySchema.optional(),
  options: z.array(BoardManifestFieldOptionV1Schema).optional(),
  target_entity_type_keys: z
    .array(PortableKeySchema)
    .min(1)
    .max(BOARD_MANIFEST_V1_LIMITS.max_relation_targets)
    .optional(),
  cardinality: z.enum(['single', 'multi']).optional(),
  /** v1-compatible encoding of the runtime `datetime` type: `date` + `temporal_kind: instant`. */
  temporal_kind: z.enum(['date', 'instant']).optional(),
  display: BoardManifestNumberDisplayV1Schema.optional(),
  number_storage: z.enum(BOARD_MANIFEST_NUMBER_STORAGES_V1).optional(),
  minimum: DecimalStringSchema.optional(),
  maximum: DecimalStringSchema.optional(),
  result_unit: BoardManifestResultUnitV1Schema.optional(),
  read_only_input: z.boolean().optional(),
  derived: z
    .strictObject({
      kind: z.enum(BOARD_MANIFEST_DERIVED_KINDS_V1),
      coverage_required: z.boolean(),
    })
    .optional(),
  /** On a native entity type: resolve this field to the native adapter descriptor. */
  native_projection: z.boolean().optional(),
})
export type BoardManifestFieldConfigV1 = z.infer<typeof BoardManifestFieldConfigV1Schema>

export const BoardManifestViewConfigV1Schema = z.discriminatedUnion('state', [
  z.strictObject({
    contract: z.literal(BOARD_VIEW_CONFIG_PORTABLE_CONTRACT_V1),
    state: z.literal('active'),
    /**
     * A `BoardViewConfig` whose `query.scope` carries only `entity_type_key`. The installer binds
     * the Board; `board_id` is a forbidden portable key and never appears here.
     */
    saved_view: PortableJsonObjectSchema,
  }),
  z.strictObject({
    contract: z.literal(BOARD_VIEW_CONFIG_PORTABLE_CONTRACT_V1),
    state: z.literal('inactive'),
    required_capabilities: z
      .array(z.enum(BOARD_MANIFEST_VIEW_CAPABILITIES_V1))
      .min(1)
      .max(BOARD_MANIFEST_V1_LIMITS.max_view_capabilities),
    /** Opaque, guarded portable JSON kept for the capability that will activate this view. */
    pending_config: PortableJsonObjectSchema,
  }),
])
export type BoardManifestViewConfigV1 = z.infer<typeof BoardManifestViewConfigV1Schema>

export const BoardManifestProjectionV1Schema = z.strictObject({
  direction: z.enum(BOARD_MANIFEST_PROJECTION_DIRECTIONS_V1),
  status_authority: z.enum(BOARD_MANIFEST_STATUS_AUTHORITIES_V1),
  read_only_fields: z
    .array(z.strictObject({ entity_key: PortableKeySchema, field_key: PortableKeySchema }))
    .max(BOARD_MANIFEST_V1_LIMITS.max_read_only_projection_fields)
    .optional(),
})
export type BoardManifestProjectionV1 = z.infer<typeof BoardManifestProjectionV1Schema>

export const BoardManifestSeedEntryV1Schema = z.strictObject({
  field_key: PortableKeySchema,
  value: BoardFieldValueInputSchema,
})
export type BoardManifestSeedEntryV1 = z.infer<typeof BoardManifestSeedEntryV1Schema>

// ---------------------------------------------------------------------------------------------
// Canonical form
// ---------------------------------------------------------------------------------------------

export type BoardManifestDisposition = 'create' | 'resolve_native'

export interface CanonicalBoardManifestEntityTypeV1 {
  readonly key: string
  readonly name_singular: string
  readonly name_plural: string
  readonly description: string | null
  readonly icon: string | null
  readonly color: string | null
  readonly title_field_key: string | null
  readonly entity_kind: BoardEntityKind
  readonly disposition: BoardManifestDisposition
  /** Native registry type this declaration resolves to; `null` for a custom type. */
  readonly backing_object_type: string | null
}

export interface CanonicalBoardManifestOptionV1 {
  readonly key: string
  readonly label: string
  readonly color: string | null
  readonly sort_order: number
  readonly is_default: boolean
}

export interface CanonicalBoardManifestFieldV1 {
  readonly entity_type_key: string
  readonly key: string
  readonly name: string
  readonly description: string | null
  /** Always a BRD3 runtime type; legacy aliases and the date/instant marker are already decoded. */
  readonly field_type: BoardEntityFieldType
  readonly scope: BoardFieldScope
  readonly disposition: BoardManifestDisposition
  readonly is_required: boolean
  readonly is_unique: boolean
  readonly is_read_only: boolean
  readonly default_value: BoardFieldValueInput | null
  readonly options: readonly CanonicalBoardManifestOptionV1[]
  readonly relation: {
    readonly target_entity_type_keys: readonly string[] | null
    readonly cardinality: BoardRelationCardinality
  } | null
  /** Remaining typed presentation/number/derivation config, after the members above are consumed. */
  readonly config: PortableJsonObject
}

export interface CanonicalBoardManifestRelationV1 {
  readonly key: string
  readonly name: string
  readonly source_entity_type_key: string
  readonly target_entity_type_key: string
  /** The relation field on the source type with the same key, when there is one. */
  readonly field_key: string | null
  readonly config: PortableJsonObject | null
}

export interface CanonicalBoardManifestScopeV1 {
  readonly key: string
  readonly scope_type: string
  readonly mode: 'include' | 'exclude'
  readonly entity_type_key: string | null
  readonly object_key: string | null
  readonly include_descendants: boolean
  readonly is_default_creation_context: boolean
  readonly config: PortableJsonObject | null
}

/** A saved-view configuration whose query scope the installer binds to the created Board. */
export type PortableBoardViewConfigV1 = Omit<BoardViewConfig, 'query'> & {
  readonly query: Omit<BoardViewConfig['query'], 'scope'> & {
    readonly scope: { readonly entity_type_key: string }
  }
}

export interface CanonicalBoardManifestViewV1 {
  readonly key: string
  readonly name: string
  readonly view_type: string
  readonly is_default: boolean
  /** `null` for an active view, whose `saved_view.visible_fields` is the authoritative list. */
  readonly field_keys: readonly string[] | null
  /** `unconfigured`: no typed config; the installer derives the default config for the type. */
  readonly state: 'active' | 'inactive' | 'unconfigured'
  readonly saved_view: PortableBoardViewConfigV1 | null
  readonly required_capabilities: readonly BoardManifestViewCapability[]
  readonly pending_config: PortableJsonObject | null
}

export interface CanonicalBoardManifestSeedRecordV1 {
  readonly entity_type_key: string
  /** The stable idempotency key: re-installing the same canonical key never creates a second row. */
  readonly canonical_key: string
  readonly entries: readonly { readonly field_key: string; readonly value: BoardFieldValueInput }[]
}

export interface CanonicalBoardManifestV1 {
  readonly contract: typeof BOARD_MANIFEST_V1_CANONICAL_CONTRACT
  readonly schema: typeof BOARD_MANIFEST_V1
  readonly board: {
    readonly key: string
    readonly name: string
    readonly description: string | null
    readonly default_view_key: string | null
    readonly primary_entity_type_key: string
    readonly config: PortableJsonObject | null
  }
  readonly entity_types: readonly CanonicalBoardManifestEntityTypeV1[]
  readonly fields: readonly CanonicalBoardManifestFieldV1[]
  readonly relations: readonly CanonicalBoardManifestRelationV1[]
  readonly scopes: readonly CanonicalBoardManifestScopeV1[]
  readonly views: readonly CanonicalBoardManifestViewV1[]
  readonly formulas: readonly {
    readonly key: string
    readonly entity_type_key: string
    readonly field_key: string
    readonly expression: PortableJsonObject
    readonly config: PortableJsonObject | null
  }[]
  readonly templates: readonly {
    readonly key: string
    readonly name: string
    readonly description: string | null
    readonly entity_type_key: string | null
    readonly config: PortableJsonObject | null
  }[]
  readonly permissions: PortableJsonObject | null
  readonly seed_records: readonly CanonicalBoardManifestSeedRecordV1[]
  readonly sync: {
    readonly source: string
    readonly revision: string | null
    readonly projection: {
      readonly direction: (typeof BOARD_MANIFEST_PROJECTION_DIRECTIONS_V1)[number]
      readonly status_authority: (typeof BOARD_MANIFEST_STATUS_AUTHORITIES_V1)[number]
      readonly read_only_fields: readonly {
        readonly entity_type_key: string
        readonly field_key: string
      }[]
    } | null
  }
}

export interface NormalizedBoardManifestV1 {
  readonly manifest: CanonicalBoardManifestV1
  /**
   * Sorted-key serialisation of `manifest`, prefixed by the hash-input version. The server hashes
   * this string (e.g. SHA-256) for the dry-run preview and the install token; two manifests that
   * differ only in member order or in an equivalent legacy spelling produce the same string.
   */
  readonly hash_input: string
}

export type BoardManifestV1NormalizeResult =
  | ({ readonly success: true } & NormalizedBoardManifestV1)
  | { readonly success: false; readonly issues: readonly BoardManifestIssue[] }

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

/**
 * Sorted-key JSON. Arrays keep their order (it is meaningful: options, field order, view columns);
 * members whose value is `undefined` are omitted, which the canonical form never produces anyway.
 */
export function stableStringifyPortable(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value)
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('Non-finite number in portable JSON')
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringifyPortable(item)).join(',')}]`
  }
  if (isPlainObject(value)) {
    const members = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringifyPortable(value[key])}`)
    return `{${members.join(',')}}`
  }
  throw new TypeError('Value is not portable JSON')
}

function compareKeys(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function fieldRef(entityKey: string, fieldKey: string): string {
  return `${entityKey}\u0000${fieldKey}`
}

/** A copy without `undefined` members, typed as portable JSON for the canonical form. */
function portableCopy(value: Record<string, unknown>): PortableJsonObject {
  const copy: PortableJsonObject = {}
  for (const key of Object.keys(value)) {
    const member = value[key]
    if (member !== undefined) copy[key] = member as PortableJsonValue
  }
  return copy
}

/** `{}` and an absent config say the same thing; the canonical form spells both `null`. */
function nonEmptyConfig(config: PortableJsonObject | undefined): PortableJsonObject | null {
  return config === undefined || Object.keys(config).length === 0 ? null : config
}

/**
 * A value input with only its populated members, so equivalent spellings hash identically.
 * `option_keys` keeps its order: the runtime stores the multi-select mapping in the order written
 * and every read returns that order, so `['a','b']` and `['b','a']` are different values.
 */
function canonicalValueInput(value: BoardFieldValueInput): BoardFieldValueInput {
  const canonical: Record<string, unknown> = {}
  for (const [key, member] of Object.entries(value)) {
    if (member !== undefined && member !== null) canonical[key] = member
  }
  return canonical as BoardFieldValueInput
}

// ---------------------------------------------------------------------------------------------
// Stage 1 — structural pre-walk over the raw input
// ---------------------------------------------------------------------------------------------

/**
 * Bounds depth, node count and string length, and rejects executable content, runtime-identity
 * member names and non-JSON values anywhere in the document — including the typed sections the
 * outer parser's config guard never visits. It runs before the outer parser so an oversized or
 * cyclic input costs a bounded walk rather than a full parse.
 */
function inspectRawInput(input: unknown, sink: IssueSink): void {
  const limits = BOARD_MANIFEST_V1_LIMITS
  let nodes = 0
  let reportedSize = false

  const visit = (value: unknown, path: Path, depth: number): void => {
    nodes += 1
    if (nodes > limits.max_nodes) {
      if (!reportedSize) {
        sink.add(
          'manifest_too_large',
          [],
          `A manifest may contain at most ${limits.max_nodes} values`
        )
        reportedSize = true
      }
      return
    }
    if (depth > limits.max_depth) {
      sink.add('manifest_too_deep', path, `A manifest may nest at most ${limits.max_depth} levels`)
      return
    }

    if (value === null || typeof value === 'boolean') return
    if (typeof value === 'number') {
      if (!Number.isFinite(value)) sink.add('unportable_value', path, 'Numbers must be finite')
      return
    }
    if (typeof value === 'string') {
      if (value.length > limits.max_string_length) {
        sink.add(
          'string_too_long',
          path,
          `Strings may be at most ${limits.max_string_length} characters`
        )
      }
      if (EXECUTABLE_SCHEME_PATTERN.test(stripInvisible(value))) {
        sink.add(
          'executable_content',
          path,
          'Executable or inline-content URL schemes are not portable'
        )
      }
      return
    }
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(item, [...path, index], depth + 1))
      return
    }
    if (!isPlainObject(value)) {
      sink.add(
        'unportable_value',
        path,
        'Only JSON values are portable (no functions, dates or class instances)'
      )
      return
    }

    for (const key of Object.keys(value)) {
      const normalized = normalizePortableKey(key)
      if (key.length > limits.max_key_length) {
        sink.add(
          'string_too_long',
          [...path, key],
          `Member names may be at most ${limits.max_key_length} characters`
        )
      }
      if (!PORTABLE_MEMBER_NAME_PATTERN.test(stripInvisible(key))) {
        sink.add(
          'member_name_invalid',
          [...path, key],
          'Member names are printable ASCII identifiers; other scripts could disguise a secret or identity name'
        )
      } else if (isExecutableMemberName(normalized)) {
        sink.add(
          'executable_content',
          [...path, key],
          `"${key}" would carry behaviour, not configuration`
        )
      } else if (
        isForbiddenPortableKey(key) ||
        RUNTIME_IDENTITY_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
      ) {
        sink.add(
          'runtime_identity_key',
          [...path, key],
          `"${key}" names a runtime identity or secret; portable manifests use stable keys only`
        )
      }
      visit(value[key], [...path, key], depth + 1)
    }
  }

  visit(input, [], 0)
}

// ---------------------------------------------------------------------------------------------
// Stage 3 — semantic normalization
// ---------------------------------------------------------------------------------------------

/** Field config members the canonical form carries as explicit properties rather than config. */
const CONSUMED_FIELD_CONFIG_KEYS: ReadonlySet<string> = new Set([
  'required',
  'unique',
  'default_value',
  'default_option_key',
  'options',
  'target_entity_type_keys',
  'cardinality',
  'temporal_kind',
  'native_projection',
  'read_only_input',
])

/**
 * Members a `native_projection` field may carry: presentation (`display`), the resolve marker
 * itself, and `temporal_kind`, which only states the runtime type the descriptor is expected to have.
 */
const NATIVE_FIELD_PRESENTATION_MEMBERS: ReadonlySet<string> = new Set([
  'display',
  'native_projection',
  'temporal_kind',
])

interface FieldContext {
  readonly canonical: CanonicalBoardManifestFieldV1
  readonly config: BoardManifestFieldConfigV1
  readonly index: number
}

function checkKey(sink: IssueSink, value: string, path: Path): void {
  if (!BOARD_MANIFEST_PORTABLE_KEY_PATTERN.test(value)) {
    sink.add('key_format', path, `"${value}" is not a lower-case portable stable key`)
  }
}

function checkText(sink: IssueSink, value: string | undefined, max: number, path: Path): void {
  if (value !== undefined && value.length > max) {
    sink.add('string_too_long', path, `At most ${max} characters`)
  }
}

function checkCap(sink: IssueSink, count: number, max: number, path: Path, what: string): void {
  if (count > max) {
    sink.add(
      'section_cap_exceeded',
      path,
      `A manifest may declare at most ${max} ${what} (got ${count})`
    )
  }
}

function numericBoundsIssue(config: BoardManifestFieldConfigV1, value: number): string | null {
  const storage = config.number_storage ?? 'plain'
  if (storage !== 'plain' && !Number.isSafeInteger(value)) {
    return `A ${storage} number must be a safe integer`
  }
  if (config.minimum !== undefined && value < Number(config.minimum)) {
    return `Below the declared minimum ${config.minimum}`
  }
  if (config.maximum !== undefined && value > Number(config.maximum)) {
    return `Above the declared maximum ${config.maximum}`
  }
  return null
}

/**
 * The one value check shared by field defaults and seed records: BRD3's pure value rules, then the
 * checks that need the manifest's own field definition (option keys, numeric storage, URL scheme,
 * portability of identity-valued types).
 */
function validateValueForField(
  sink: IssueSink,
  field: FieldContext,
  value: BoardFieldValueInput,
  path: Path,
  invalidCode: 'default_value_invalid' | 'seed_value_invalid'
): void {
  const fieldType = field.canonical.field_type

  if (fieldType === 'user' || fieldType === 'ai_employee') {
    sink.add(
      'value_unportable',
      path,
      `${fieldType} values are actor identities; they resolve through authorized bindings at install time, never from a manifest`
    )
    return
  }

  const optionKeys = value.option_keys ?? []
  for (const rule of evaluateBoardFieldValueRules({
    field_type: fieldType,
    field_is_system: false,
    populated_columns: boardFieldValueInputColumns(value),
    option_mapping_count: boardFieldUsesOptionMapping(fieldType) ? optionKeys.length : undefined,
    value_date: value.date ?? null,
    value_date_end: value.date_end ?? null,
  })) {
    sink.add(rule, path, `BRD3 value rule "${rule}" rejects this ${fieldType} value`)
  }
  if (!boardFieldUsesOptionMapping(fieldType) && optionKeys.length > 0) {
    sink.add(invalidCode, [...path, 'option_keys'], `option_keys is only valid for multi_select`)
  }

  const known = new Set(field.canonical.options.map((option) => option.key))
  const referenced = [...(value.option_key ? [value.option_key] : []), ...optionKeys]
  for (const optionKey of referenced) {
    if (!known.has(optionKey)) {
      sink.add(
        'option_not_found_for_field',
        path,
        `Option "${optionKey}" is not defined on field "${field.canonical.key}"`
      )
    }
  }
  if (new Set(optionKeys).size !== optionKeys.length) {
    sink.add(invalidCode, [...path, 'option_keys'], 'Option keys must be unique')
  }

  if ((fieldType === 'number' || fieldType === 'human_hours') && typeof value.number === 'number') {
    const problem = numericBoundsIssue(field.config, value.number)
    if (problem) sink.add(invalidCode, [...path, 'number'], problem)
  }

  if (
    fieldType === 'url' &&
    typeof value.text === 'string' &&
    !/^(?:https?:\/\/|mailto:)/i.test(value.text)
  ) {
    sink.add(invalidCode, [...path, 'text'], 'URL values must use http, https or mailto')
  }
}

function collectFilterRefs(
  filter: BoardQueryFilter | null,
  path: Path,
  refs: { field_key: string; field_type: string; path: Path }[]
): void {
  if (filter === null) return
  if (filter.kind === 'condition') {
    refs.push({ field_key: filter.field_key, field_type: filter.field_type, path })
  } else if (filter.kind === 'group') {
    filter.filters.forEach((nested, index) =>
      collectFilterRefs(nested, [...path, 'filters', index], refs)
    )
  } else {
    collectFilterRefs(filter.filter, [...path, 'filter'], refs)
  }
}

function normalizeSemantics(
  manifest: BoardManifestV1,
  sink: IssueSink
): CanonicalBoardManifestV1 | null {
  const limits = BOARD_MANIFEST_V1_LIMITS

  checkCap(
    sink,
    manifest.entity_types.length,
    limits.max_entity_types,
    ['entity_types'],
    'entity types'
  )
  checkCap(sink, manifest.fields.length, limits.max_fields, ['fields'], 'fields')
  checkCap(sink, manifest.relations.length, limits.max_relations, ['relations'], 'relations')
  checkCap(sink, manifest.scopes.length, limits.max_scopes, ['scopes'], 'scopes')
  checkCap(sink, manifest.views.length, limits.max_views, ['views'], 'views')
  checkCap(sink, manifest.formulas.length, limits.max_formulas, ['formulas'], 'formulas')
  checkCap(sink, manifest.templates.length, limits.max_templates, ['templates'], 'templates')
  checkCap(
    sink,
    manifest.canonical_records?.length ?? 0,
    limits.max_seed_records,
    ['canonical_records'],
    'seed records'
  )
  if (!sink.empty) return null

  // ---- Board -------------------------------------------------------------------------------
  checkKey(sink, manifest.board.key, ['board', 'key'])
  checkText(sink, manifest.board.name, limits.max_name_length, ['board', 'name'])
  checkText(sink, manifest.board.description, limits.max_description_length, [
    'board',
    'description',
  ])

  // ---- Entity types ------------------------------------------------------------------------
  const entityTypes = new Map<string, CanonicalBoardManifestEntityTypeV1>()
  manifest.entity_types.forEach((entityType, index) => {
    const path: Path = ['entity_types', index]
    checkKey(sink, entityType.key, [...path, 'key'])
    checkText(sink, entityType.name, limits.max_name_length, [...path, 'name'])
    checkText(sink, entityType.description, limits.max_description_length, [...path, 'description'])

    if (!entityType.config || !hasOwnMember(entityType.config, 'entity_kind')) {
      sink.add(
        'entity_kind_required',
        [...path, 'config', 'entity_kind'],
        'Declare entity_kind: "custom" to create a type or "system" to resolve a native one; a missing kind is never guessed'
      )
      return
    }
    const parsed = BoardManifestEntityTypeConfigV1Schema.safeParse(entityType.config)
    if (!parsed.success) {
      sink.addZod('entity_type_config_invalid', [...path, 'config'], parsed.error)
      return
    }
    const config = parsed.data
    entityTypes.set(entityType.key, {
      key: entityType.key,
      name_singular: entityType.name,
      name_plural: config.name_plural ?? entityType.name,
      description: entityType.description ?? null,
      icon: config.icon ?? null,
      color: config.color ?? null,
      title_field_key: entityType.title_field_key ?? null,
      entity_kind: config.entity_kind,
      disposition: config.entity_kind === 'system' ? 'resolve_native' : 'create',
      backing_object_type: config.entity_kind === 'system' ? config.backing_object_type : null,
    })
  })

  // ---- Fields ------------------------------------------------------------------------------
  const fields = new Map<string, FieldContext>()
  const fieldOrder: string[] = []
  const fieldsPerEntity = new Map<string, number>()
  /** Native targets reached only through a legacy alias; declared implicitly as resolve-only. */
  const aliasTargets = new Map<string, Path>()

  manifest.fields.forEach((field, index) => {
    const path: Path = ['fields', index]
    checkKey(sink, field.key, [...path, 'key'])
    checkText(sink, field.name, limits.max_name_length, [...path, 'name'])
    checkText(sink, field.description, limits.max_description_length, [...path, 'description'])

    const perEntity = (fieldsPerEntity.get(field.entity_key) ?? 0) + 1
    fieldsPerEntity.set(field.entity_key, perEntity)
    if (perEntity === limits.max_fields_per_entity + 1) {
      sink.add(
        'section_cap_exceeded',
        path,
        `An entity type may declare at most ${limits.max_fields_per_entity} fields`
      )
    }

    const parsed = BoardManifestFieldConfigV1Schema.safeParse(field.config ?? {})
    if (!parsed.success) {
      sink.addZod('field_config_invalid', [...path, 'config'], parsed.error)
      return
    }
    const config = parsed.data
    const configPath: Path = [...path, 'config']
    const entity = entityTypes.get(field.entity_key)
    if (!entity) return // entity_kind issue already reported

    // Resolve the runtime type.
    let fieldType: BoardEntityFieldType
    let targets: readonly string[] | null = config.target_entity_type_keys ?? null
    const portableType = field.field_type
    if ((BOARD_ENTITY_FIELD_TYPES_V1 as readonly string[]).includes(portableType)) {
      fieldType = portableType as BoardEntityFieldType
    } else {
      const alias = portableType as BoardManifestLegacyRelationAlias
      const target = hasOwnMember(BOARD_MANIFEST_LEGACY_RELATION_ALIASES_V1, alias)
        ? BOARD_MANIFEST_LEGACY_RELATION_ALIASES_V1[alias]
        : null
      if (target === null) {
        sink.add(
          'native_mapping_required',
          [...path, 'field_type'],
          `"${alias}" has no registry-independent native mapping; declare a relation with explicit target_entity_type_keys`
        )
        return
      }
      if (targets !== null && (targets.length !== 1 || targets[0] !== target)) {
        sink.add(
          'alias_target_conflict',
          [...configPath, 'target_entity_type_keys'],
          `field_type "${alias}" already targets "${target}"`
        )
        return
      }
      const declared = entityTypes.get(target)
      if (declared && declared.entity_kind !== 'system') {
        sink.add(
          'alias_target_conflict',
          [...path, 'field_type'],
          `field_type "${alias}" targets the native "${target}" type, but "${target}" is declared as a custom type`
        )
        return
      }
      if (declared && declared.backing_object_type !== target) {
        sink.add(
          'alias_target_conflict',
          [...path, 'field_type'],
          `field_type "${alias}" targets the native "${target}" type, but "${target}" is declared with backing_object_type "${String(declared.backing_object_type)}"`
        )
        return
      }
      if (!declared && !aliasTargets.has(target)) aliasTargets.set(target, [...path, 'field_type'])
      fieldType = 'relation'
      targets = [target]
    }

    if (config.temporal_kind !== undefined) {
      if (portableType !== 'date') {
        sink.add(
          'temporal_kind_invalid',
          [...configPath, 'temporal_kind'],
          'temporal_kind is only valid on a date field'
        )
      } else if (config.temporal_kind === 'instant') {
        fieldType = 'datetime'
      }
    }

    // Which config members this runtime type may carry.
    const isOptionType = boardFieldSupportsOptions(fieldType)
    const isNumber = fieldType === 'number'
    const misplaced: [keyof BoardManifestFieldConfigV1, boolean][] = [
      ['default_option_key', isOptionType],
      ['target_entity_type_keys', fieldType === 'relation'],
      ['cardinality', fieldType === 'relation'],
      ['display', isNumber || boardFieldIsComputed(fieldType) || config.native_projection === true],
      ['number_storage', isNumber],
      ['minimum', isNumber],
      ['maximum', isNumber],
      ['result_unit', boardFieldIsComputed(fieldType)],
      ['derived', fieldType === 'date' || fieldType === 'datetime'],
    ]
    for (const [member, allowed] of misplaced) {
      if (config[member] !== undefined && !allowed) {
        sink.add(
          'field_config_invalid',
          [...configPath, member],
          `${member} is not valid on a ${fieldType} field`
        )
      }
    }

    // Native disposition.
    const isNative = config.native_projection === true
    if (isNative && entity.entity_kind !== 'system') {
      sink.add(
        'native_projection_on_custom',
        [...configPath, 'native_projection'],
        'Only a native entity type has native fields to resolve'
      )
    }
    const disposition: BoardManifestDisposition =
      isNative && entity.entity_kind === 'system' ? 'resolve_native' : 'create'
    if (disposition === 'resolve_native') {
      // A resolve declaration may only say how the native field is presented and which runtime
      // type it is expected to have; storage, units, bounds, options, targets and constraints all
      // belong to the native adapter descriptor.
      for (const member of Object.keys(config) as (keyof BoardManifestFieldConfigV1)[]) {
        if (config[member] !== undefined && !NATIVE_FIELD_PRESENTATION_MEMBERS.has(member)) {
          sink.add(
            'native_field_constraint',
            [...configPath, member],
            'A native field resolves to its adapter descriptor; only presentation (display) may be declared'
          )
        }
      }
      if (field.scope !== 'object') {
        sink.add(
          'native_field_constraint',
          [...path, 'scope'],
          'A native field is intrinsic to the native record; it is object-scoped'
        )
      }
    } else if (entity.entity_kind === 'system') {
      for (const member of ['required', 'unique'] as const) {
        if (config[member] !== undefined && config[member] !== false) {
          sink.add(
            'native_field_constraint',
            [...configPath, member],
            'A field added to a native type cannot be required or unique; native creation rules stay owned by the native domain'
          )
        }
      }
    }

    // Options.
    const options: CanonicalBoardManifestOptionV1[] = []
    if (config.options !== undefined) {
      if (config.options.length > limits.max_options_per_field) {
        sink.add(
          'section_cap_exceeded',
          [...configPath, 'options'],
          `A field may declare at most ${limits.max_options_per_field} options`
        )
      }
      const seen = new Set<string>()
      config.options.forEach((option, optionIndex) => {
        if (seen.has(option.key)) {
          sink.add(
            'option_duplicate',
            [...configPath, 'options', optionIndex, 'key'],
            `Duplicate option key "${option.key}"`
          )
        }
        seen.add(option.key)
        options.push({
          key: option.key,
          label: option.label,
          color: option.color ?? null,
          sort_order: optionIndex,
          is_default: option.is_default === true,
        })
      })
    } else if (isOptionType && disposition === 'create') {
      sink.add(
        'options_required',
        [...configPath, 'options'],
        `A ${fieldType} field needs at least one option`
      )
    }
    if (isOptionType && disposition === 'create' && config.options?.length === 0) {
      sink.add(
        'options_required',
        [...configPath, 'options'],
        `A ${fieldType} field needs at least one option`
      )
    }

    // BRD3 definition rules, for fields this manifest creates.
    const isRequired = config.required === true
    const isUnique = config.unique === true
    if (disposition === 'create') {
      for (const rule of evaluateBoardFieldDefinitionRules({
        field_type: fieldType,
        scope: field.scope,
        // The Board does not exist yet; any non-null stands in for "bound to the installed Board".
        board_id: field.scope === 'board_membership' ? 'manifest-board' : null,
        is_system: false,
        native_column: null,
        is_required: isRequired,
        is_unique: isUnique,
        introduced_in_schema_version: 1,
        retired_in_schema_version: null,
        has_options: config.options !== undefined,
      })) {
        sink.add(rule, configPath, `BRD3 field rule "${rule}" rejects this definition`)
      }
    }

    // Number config consistency.
    if (isNumber) {
      const storage = config.number_storage ?? 'plain'
      const display = config.display
      if (display?.kind === 'currency' && (storage !== 'minor_units' || !display.currency)) {
        sink.add(
          'number_config_invalid',
          [...configPath, 'display'],
          'A currency display needs a currency code and number_storage "minor_units"'
        )
      }
      if (display?.kind === 'percentage' && storage !== 'basis_points') {
        sink.add(
          'number_config_invalid',
          [...configPath, 'display'],
          'A percentage display needs number_storage "basis_points"'
        )
      }
      if (storage === 'minor_units' && display?.kind !== 'currency') {
        sink.add(
          'number_config_invalid',
          [...configPath, 'number_storage'],
          'minor_units storage is only meaningful with a currency display'
        )
      }
      if (
        config.minimum !== undefined &&
        config.maximum !== undefined &&
        Number(config.minimum) > Number(config.maximum)
      ) {
        sink.add(
          'number_config_invalid',
          [...configPath, 'minimum'],
          'minimum must not exceed maximum'
        )
      }
    }

    // Derived fields are computed by the engine; nothing may be typed into them.
    const isDerived = config.derived !== undefined
    if (
      isDerived &&
      (isRequired || config.default_value !== undefined || config.read_only_input === false)
    ) {
      sink.add(
        'field_config_invalid',
        [...configPath, 'derived'],
        'A derived field is read-only and has neither a default nor a required value'
      )
    }

    // A unique field cannot have a default: every record left empty would receive the same value.
    // Lane decision refuses this at authoring time, and so does the manifest.
    if (
      isUnique &&
      (config.default_value !== undefined || config.default_option_key !== undefined)
    ) {
      sink.add(
        'unique_field_default_forbidden',
        [
          ...configPath,
          config.default_value !== undefined ? 'default_value' : 'default_option_key',
        ],
        'A unique field cannot declare a default value'
      )
    }

    // Default value: explicit, legacy shorthand, or option flags — one canonical spelling.
    let defaultValue: BoardFieldValueInput | null = config.default_value
      ? canonicalValueInput(config.default_value)
      : null
    if (config.default_option_key !== undefined) {
      if (defaultValue !== null) {
        sink.add(
          'default_value_invalid',
          [...configPath, 'default_option_key'],
          'Declare default_value or default_option_key, not both'
        )
      } else {
        defaultValue = { option_key: config.default_option_key }
      }
    }
    const flagged = options.filter((option) => option.is_default).map((option) => option.key)
    if (isOptionType) {
      if (!boardFieldUsesOptionMapping(fieldType) && flagged.length > 1) {
        sink.add(
          'option_default_invalid',
          [...configPath, 'options'],
          `A ${fieldType} field has at most one default option`
        )
      }
      if (defaultValue === null && flagged.length > 0) {
        defaultValue = boardFieldUsesOptionMapping(fieldType)
          ? { option_keys: flagged }
          : { option_key: flagged[0] }
      }
      if (defaultValue !== null) {
        const declared = boardFieldUsesOptionMapping(fieldType)
          ? [...(defaultValue.option_keys ?? [])]
          : defaultValue.option_key
            ? [defaultValue.option_key]
            : []
        if (
          flagged.length > 0 &&
          stableStringifyPortable([...flagged].sort()) !==
            stableStringifyPortable([...declared].sort())
        ) {
          sink.add(
            'option_default_invalid',
            [...configPath, 'options'],
            'Options flagged is_default disagree with the declared default'
          )
        }
        for (const option of options) {
          ;(option as { is_default: boolean }).is_default = declared.includes(option.key)
        }
      }
    } else if (flagged.length > 0) {
      sink.add(
        'option_default_invalid',
        [...configPath, 'options'],
        'is_default needs an option-typed field'
      )
    }

    // Everything the canonical form carries explicitly is consumed; the remainder stays config.
    const cardinality = config.cardinality
    const readOnlyInput = config.read_only_input
    const remaining = Object.fromEntries(
      Object.entries(config).filter(([member]) => !CONSUMED_FIELD_CONFIG_KEYS.has(member))
    )

    const canonical: CanonicalBoardManifestFieldV1 = {
      entity_type_key: field.entity_key,
      key: field.key,
      name: field.name,
      description: field.description ?? null,
      field_type: fieldType,
      scope: field.scope,
      disposition,
      is_required: isRequired,
      is_unique: isUnique,
      is_read_only: readOnlyInput === true || isDerived,
      default_value: defaultValue,
      options,
      relation: boardFieldIsRelation(fieldType)
        ? {
            target_entity_type_keys: targets ? [...targets] : null,
            cardinality: cardinality ?? 'multi',
          }
        : null,
      config: portableCopy(remaining),
    }
    const context: FieldContext = { canonical, config, index }
    fields.set(fieldRef(field.entity_key, field.key), context)
    fieldOrder.push(fieldRef(field.entity_key, field.key))

    if (defaultValue !== null) {
      validateValueForField(
        sink,
        context,
        defaultValue,
        [...configPath, 'default_value'],
        'default_value_invalid'
      )
    }
  })

  // Legacy alias targets that were not declared become explicit resolve-only native declarations.
  for (const [target] of aliasTargets) {
    entityTypes.set(target, {
      key: target,
      name_singular: target,
      name_plural: target,
      description: null,
      icon: null,
      color: null,
      title_field_key: null,
      entity_kind: 'system',
      disposition: 'resolve_native',
      backing_object_type: target,
    })
  }

  // Relation field targets must be declared (explicitly or through an alias).
  for (const fieldKey of fieldOrder) {
    const { canonical, index } = fields.get(fieldKey)!
    canonical.relation?.target_entity_type_keys?.forEach((target, targetIndex) => {
      if (!entityTypes.has(target)) {
        sink.add(
          'relation_target_unknown',
          ['fields', index, 'config', 'target_entity_type_keys', targetIndex],
          `Relation target "${target}" is not a declared entity type`
        )
      }
    })
  }

  // Title fields of created types are plain text.
  manifest.entity_types.forEach((entityType, index) => {
    const entity = entityTypes.get(entityType.key)
    if (!entity || entity.disposition !== 'create' || !entity.title_field_key) return
    const title = fields.get(fieldRef(entity.key, entity.title_field_key))
    if (title && title.canonical.field_type !== 'text') {
      sink.add(
        'title_field_type',
        ['entity_types', index, 'title_field_key'],
        'A created type titles itself with a text field'
      )
    }
  })

  // ---- Relations ---------------------------------------------------------------------------
  const relations: CanonicalBoardManifestRelationV1[] = manifest.relations.map(
    (relation, index) => {
      checkKey(sink, relation.key, ['relations', index, 'key'])
      checkText(sink, relation.name, limits.max_name_length, ['relations', index, 'name'])
      const field = fields.get(fieldRef(relation.source_entity_key, relation.key))
      let fieldKey: string | null = null
      if (field && field.canonical.relation) {
        fieldKey = field.canonical.key
        const targets = field.canonical.relation.target_entity_type_keys
        if (targets !== null && !targets.includes(relation.target_entity_key)) {
          sink.add(
            'relation_mismatch',
            ['relations', index, 'target_entity_key'],
            `Relation field "${relation.key}" does not allow target "${relation.target_entity_key}"`
          )
        }
      } else if (field) {
        sink.add(
          'relation_mismatch',
          ['relations', index, 'key'],
          `"${relation.key}" names a non-relation field on "${relation.source_entity_key}"`
        )
      }
      return {
        key: relation.key,
        name: relation.name,
        source_entity_type_key: relation.source_entity_key,
        target_entity_type_key: relation.target_entity_key,
        field_key: fieldKey,
        config: nonEmptyConfig(relation.config),
      }
    }
  )

  // ---- Scopes ------------------------------------------------------------------------------
  const scopes: CanonicalBoardManifestScopeV1[] = manifest.scopes.map((scope, index) => {
    checkKey(sink, scope.key, ['scopes', index, 'key'])
    if (scope.object_key !== undefined)
      checkKey(sink, scope.object_key, ['scopes', index, 'object_key'])
    return {
      key: scope.key,
      scope_type: scope.scope_type,
      mode: scope.mode,
      entity_type_key: scope.entity_key ?? null,
      object_key: scope.object_key ?? null,
      include_descendants: scope.include_descendants === true,
      is_default_creation_context: scope.is_default_creation_context === true,
      config: nonEmptyConfig(scope.config),
    }
  })

  // ---- Views -------------------------------------------------------------------------------
  const primaryKey = manifest.primary_entity_key
  const views: CanonicalBoardManifestViewV1[] = []
  manifest.views.forEach((view, index) => {
    const path: Path = ['views', index]
    checkKey(sink, view.key, [...path, 'key'])
    checkText(sink, view.name, limits.max_name_length, [...path, 'name'])
    const typeCapability = hasOwnMember(VIEW_TYPE_CAPABILITY, view.view_type)
      ? VIEW_TYPE_CAPABILITY[view.view_type]
      : undefined
    const base = {
      key: view.key,
      name: view.name,
      view_type: view.view_type,
      is_default: view.is_default === true,
      field_keys: view.field_keys ? [...view.field_keys] : null,
    }

    if (view.config === undefined) {
      if (typeCapability) {
        sink.add(
          'view_requires_inactive',
          [...path, 'config'],
          `A ${view.view_type} view must be declared inactive until "${typeCapability}" exists`
        )
      }
      views.push({
        ...base,
        state: 'unconfigured',
        saved_view: null,
        required_capabilities: [],
        pending_config: null,
      })
      return
    }

    const parsed = BoardManifestViewConfigV1Schema.safeParse(view.config)
    if (!parsed.success) {
      sink.addZod('view_config_invalid', [...path, 'config'], parsed.error)
      return
    }
    const config = parsed.data

    if (config.state === 'inactive') {
      const capabilities = [...new Set(config.required_capabilities)].sort(compareKeys)
      if (capabilities.length !== config.required_capabilities.length) {
        sink.add(
          'view_config_invalid',
          [...path, 'config', 'required_capabilities'],
          'Capabilities must be unique'
        )
      }
      if (typeCapability && !capabilities.includes(typeCapability)) {
        sink.add(
          'view_requires_inactive',
          [...path, 'config', 'required_capabilities'],
          `A ${view.view_type} view must name "${typeCapability}"`
        )
      }
      views.push({
        ...base,
        state: 'inactive',
        saved_view: null,
        required_capabilities: capabilities,
        pending_config: config.pending_config,
      })
      return
    }

    if (typeCapability) {
      sink.add(
        'view_requires_inactive',
        [...path, 'config', 'state'],
        `A ${view.view_type} view cannot be active until "${typeCapability}" exists`
      )
      return
    }

    const savedPath: Path = [...path, 'config', 'saved_view']
    const saved = config.saved_view
    const query = saved.query
    const scope = isPlainObject(query) ? query.scope : undefined
    if (!isPlainObject(scope) || Object.keys(scope).join() !== 'entity_type_key') {
      sink.add(
        'view_config_invalid',
        [...savedPath, 'query', 'scope'],
        'A portable view scope names exactly entity_type_key; the installer binds the Board'
      )
      return
    }
    // Validate with the saved-view contract itself, with the Board binding left unset.
    const candidate = {
      ...saved,
      query: { ...(query as object), scope: { ...scope, board_id: null } },
    }
    const result = BoardViewConfigSchema.safeParse(candidate)
    if (!result.success) {
      sink.addZod('view_config_invalid', savedPath, result.error)
      return
    }
    const runtime = result.data

    if (runtime.view_type !== view.view_type) {
      sink.add(
        'view_type_mismatch',
        [...savedPath, 'view_type'],
        `saved_view.view_type "${runtime.view_type}" differs from view_type "${view.view_type}"`
      )
    }
    if (runtime.query.scope.entity_type_key !== primaryKey) {
      sink.add(
        'view_scope_mismatch',
        [...savedPath, 'query', 'scope', 'entity_type_key'],
        `A Board view addresses the primary entity type "${primaryKey}"`
      )
    }

    const refs: { field_key: string; field_type: string; path: Path }[] = []
    runtime.visible_fields.forEach((ref, i) =>
      refs.push({ ...ref, path: [...savedPath, 'visible_fields', i] })
    )
    runtime.card_fields.forEach((ref, i) =>
      refs.push({ ...ref, path: [...savedPath, 'card_fields', i] })
    )
    runtime.column_layout.forEach((column, i) =>
      refs.push({ ...column.field, path: [...savedPath, 'column_layout', i, 'field'] })
    )
    if (runtime.grouping) {
      refs.push({ ...runtime.grouping.group_by, path: [...savedPath, 'grouping', 'group_by'] })
      if (runtime.grouping.subgroup_by) {
        refs.push({
          ...runtime.grouping.subgroup_by,
          path: [...savedPath, 'grouping', 'subgroup_by'],
        })
      }
    }
    runtime.metrics.forEach((metric, i) => {
      if (metric.field) refs.push({ ...metric.field, path: [...savedPath, 'metrics', i, 'field'] })
      collectFilterRefs(metric.filter, [...savedPath, 'metrics', i, 'filter'], refs)
    })
    collectFilterRefs(runtime.query.filter, [...savedPath, 'query', 'filter'], refs)
    runtime.query.sort.forEach((sort, i) =>
      refs.push({ ...sort, path: [...savedPath, 'query', 'sort', i] })
    )

    for (const ref of refs) {
      const field = fields.get(fieldRef(primaryKey, ref.field_key))
      if (!field) {
        sink.add(
          'view_field_unknown',
          ref.path,
          `"${ref.field_key}" is not a field of "${primaryKey}"`
        )
      } else if (field.canonical.field_type !== ref.field_type) {
        sink.add(
          'view_field_type_mismatch',
          [...ref.path, 'field_type'],
          `"${ref.field_key}" is a ${field.canonical.field_type} field, not ${ref.field_type}`
        )
      }
    }

    if (
      view.field_keys &&
      stableStringifyPortable(view.field_keys) !==
        stableStringifyPortable(runtime.visible_fields.map((ref) => ref.field_key))
    ) {
      sink.add(
        'view_field_keys_mismatch',
        [...path, 'field_keys'],
        'field_keys must list saved_view.visible_fields in the same order'
      )
    }

    views.push({
      ...base,
      // Already proven equal to saved_view.visible_fields; carrying it twice would give the same
      // view two spellings (declared vs omitted) and two hashes.
      field_keys: null,
      state: 'active',
      saved_view: {
        ...runtime,
        query: {
          filter: runtime.query.filter,
          sort: runtime.query.sort,
          scope: { entity_type_key: runtime.query.scope.entity_type_key },
        },
      },
      required_capabilities: [],
      pending_config: null,
    })
  })

  // ---- Formulas, templates -----------------------------------------------------------------
  const formulas = manifest.formulas.map((formula, index) => {
    checkKey(sink, formula.key, ['formulas', index, 'key'])
    return {
      key: formula.key,
      entity_type_key: formula.entity_key,
      field_key: formula.field_key,
      expression: formula.expression,
      config: nonEmptyConfig(formula.config),
    }
  })
  const templates = manifest.templates.map((template, index) => {
    checkKey(sink, template.key, ['templates', index, 'key'])
    checkText(sink, template.name, limits.max_name_length, ['templates', index, 'name'])
    checkText(sink, template.description, limits.max_description_length, [
      'templates',
      index,
      'description',
    ])
    return {
      key: template.key,
      name: template.name,
      description: template.description ?? null,
      entity_type_key: template.entity_key ?? null,
      config: nonEmptyConfig(template.config),
    }
  })

  // ---- Sync / Development-PM projection (before seeds: projected fields are read-only) ----------------------------------------------------
  if (!SYNC_SOURCE_PATTERN.test(manifest.sync.source)) {
    sink.add(
      'sync_source_invalid',
      ['sync', 'source'],
      'sync.source is a provenance key, never a path or URL'
    )
  }
  if (manifest.sync.revision !== undefined && !SYNC_SOURCE_PATTERN.test(manifest.sync.revision)) {
    sink.add(
      'sync_source_invalid',
      ['sync', 'revision'],
      'sync.revision is a revision label, never a path or URL'
    )
  }
  let projection: CanonicalBoardManifestV1['sync']['projection'] = null
  if (manifest.sync.config !== undefined) {
    const parsed = BoardManifestProjectionV1Schema.safeParse(manifest.sync.config)
    if (!parsed.success) {
      sink.addZod('projection_invalid', ['sync', 'config'], parsed.error)
    } else {
      const declared = parsed.data
      if (declared.status_authority === 'controlling' && declared.direction !== 'read_projection') {
        sink.add(
          'projection_invalid',
          ['sync', 'config', 'direction'],
          'Controlling stays authoritative; its data is only ever a read projection'
        )
      }
      const readOnly = new Map<string, { entity_type_key: string; field_key: string }>()
      declared.read_only_fields?.forEach((ref, index) => {
        const field = fields.get(fieldRef(ref.entity_key, ref.field_key))
        if (!field) {
          sink.add(
            'projection_invalid',
            ['sync', 'config', 'read_only_fields', index],
            `"${ref.entity_key}.${ref.field_key}" is not a declared field`
          )
          return
        }
        if (declared.direction === 'read_projection') {
          ;(field.canonical as { is_read_only: boolean }).is_read_only = true
        }
        readOnly.set(fieldRef(ref.entity_key, ref.field_key), {
          entity_type_key: ref.entity_key,
          field_key: ref.field_key,
        })
      })
      projection = {
        direction: declared.direction,
        status_authority: declared.status_authority,
        read_only_fields: [...readOnly.entries()]
          .sort(([left], [right]) => compareKeys(left, right))
          .map(([, ref]) => ref),
      }
    }
  }

  // ---- Seed records ------------------------------------------------------------------------
  const seedRecords: CanonicalBoardManifestSeedRecordV1[] = []
  const uniqueSeen = new Map<string, Map<string, number>>()
  manifest.canonical_records?.forEach((record, recordIndex) => {
    const path: Path = ['canonical_records', recordIndex]
    checkKey(sink, record.key, [...path, 'key'])
    const entity = entityTypes.get(record.entity_key)
    if (!entity) return
    if (entity.disposition !== 'create') {
      sink.add(
        'seed_native_entity',
        [...path, 'entity_key'],
        'Native records are resolved through authorized bindings, never seeded by a template'
      )
      return
    }
    const rawEntries = canonicalRecordEntries(record.values)
    if (rawEntries === null) {
      sink.add(
        'seed_entries_required',
        [...path, 'values'],
        'Seed values are written as values.entries: [{ field_key, value }]'
      )
      return
    }
    if (rawEntries.length > limits.max_seed_entries_per_record) {
      sink.add(
        'section_cap_exceeded',
        [...path, 'values', 'entries'],
        `A seed record may carry at most ${limits.max_seed_entries_per_record} entries`
      )
      return
    }

    const entries: { field_key: string; value: BoardFieldValueInput }[] = []
    const present = new Set<string>()
    rawEntries.forEach((rawEntry, entryIndex) => {
      const entryPath: Path = [...path, 'values', 'entries', entryIndex]
      const parsedEntry = BoardManifestSeedEntryV1Schema.safeParse(rawEntry)
      if (!parsedEntry.success) {
        sink.addZod('seed_value_invalid', entryPath, parsedEntry.error)
        return
      }
      const { field_key: fieldKey, value } = parsedEntry.data
      if (present.has(fieldKey)) {
        sink.add('seed_field_duplicate', [...entryPath, 'field_key'], `"${fieldKey}" appears twice`)
        return
      }
      present.add(fieldKey)
      const field = fields.get(fieldRef(record.entity_key, fieldKey))
      if (!field) return // outer parser reported the unknown field
      if (field.canonical.scope !== 'object') {
        sink.add(
          'seed_field_scope',
          [...entryPath, 'field_key'],
          'Seed records carry intrinsic (object-scoped) values only'
        )
        return
      }
      if (field.canonical.is_read_only) {
        sink.add('seed_value_invalid', [...entryPath, 'field_key'], `"${fieldKey}" is read-only`)
        return
      }
      const canonicalValue = canonicalValueInput(value)
      validateValueForField(
        sink,
        field,
        canonicalValue,
        [...entryPath, 'value'],
        'seed_value_invalid'
      )
      entries.push({ field_key: fieldKey, value: canonicalValue })

      if (field.canonical.is_unique) {
        const ref = fieldRef(record.entity_key, fieldKey)
        const seen = uniqueSeen.get(ref) ?? new Map<string, number>()
        // The runtime's comparison, not JSON equality: "ACME" and " acme " collide at install time.
        const valueKey = boardFieldUniqueComparisonKey(field.canonical.field_type, canonicalValue)
        // An empty value (null key) takes part in no uniqueness comparison.
        if (valueKey !== null) {
          const first = seen.get(valueKey)
          if (first !== undefined) {
            sink.add(
              'unique_value_already_used',
              [...entryPath, 'value'],
              `Seed record ${first} already uses this unique value`
            )
          } else {
            seen.set(valueKey, recordIndex)
          }
        }
        uniqueSeen.set(ref, seen)
      }
    })

    for (const fieldKey of fieldOrder) {
      const { canonical } = fields.get(fieldKey)!
      if (
        canonical.entity_type_key === record.entity_key &&
        canonical.is_required &&
        canonical.default_value === null &&
        !present.has(canonical.key)
      ) {
        sink.add(
          'seed_required_missing',
          [...path, 'values', 'entries'],
          `Required field "${canonical.key}" has no value and no default`
        )
      }
    }

    entries.sort((left, right) => compareKeys(left.field_key, right.field_key))
    seedRecords.push({ entity_type_key: record.entity_key, canonical_key: record.key, entries })
  })

  if (!sink.empty) return null

  return {
    contract: BOARD_MANIFEST_V1_CANONICAL_CONTRACT,
    schema: BOARD_MANIFEST_V1,
    board: {
      key: manifest.board.key,
      name: manifest.board.name,
      description: manifest.board.description ?? null,
      default_view_key: manifest.board.default_view_key ?? null,
      primary_entity_type_key: primaryKey,
      config: nonEmptyConfig(manifest.board.config),
    },
    entity_types: [...entityTypes.values()].sort((left, right) => compareKeys(left.key, right.key)),
    // Field and view order is display order, so it is kept as declared.
    fields: fieldOrder.map((key) => fields.get(key)!.canonical),
    relations: relations.sort((left, right) => compareKeys(left.key, right.key)),
    scopes: scopes.sort((left, right) => compareKeys(left.key, right.key)),
    views,
    formulas: formulas.sort((left, right) => compareKeys(left.key, right.key)),
    templates: templates.sort((left, right) => compareKeys(left.key, right.key)),
    permissions: manifest.permissions?.config ?? null,
    seed_records: seedRecords.sort(
      (left, right) =>
        compareKeys(left.entity_type_key, right.entity_type_key) ||
        compareKeys(left.canonical_key, right.canonical_key)
    ),
    sync: {
      source: manifest.sync.source,
      revision: manifest.sync.revision ?? null,
      projection,
    },
  }
}

// ---------------------------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------------------------

/** The string the install/dry-run token hashes. Pure; the server applies the digest. */
export function boardManifestV1HashInput(manifest: CanonicalBoardManifestV1): string {
  return `${BOARD_MANIFEST_V1_HASH_INPUT_VERSION}\n${stableStringifyPortable(manifest)}`
}

/**
 * Parse, validate and normalize a portable manifest without throwing. Stages, in order: bounded
 * structural walk, the existing outer `board-manifest.v1` parser, then the semantic adapter. Each
 * stage runs only when the previous one passed, so issues describe the first failing layer.
 */
export function safeNormalizeBoardManifestV1(input: unknown): BoardManifestV1NormalizeResult {
  const sink = new IssueSink()

  inspectRawInput(input, sink)
  if (!sink.empty) return { success: false, issues: sink.issues }

  const outer = BoardManifestV1Schema.safeParse(input)
  if (!outer.success) {
    sink.addZod('manifest_invalid', [], outer.error)
    return { success: false, issues: sink.issues }
  }

  const manifest = normalizeSemantics(outer.data, sink)
  if (manifest === null) return { success: false, issues: sink.issues }

  return { success: true, manifest, hash_input: boardManifestV1HashInput(manifest) }
}

/** As `safeNormalizeBoardManifestV1`, throwing `BoardManifestNormalizationError` on any issue. */
export function normalizeBoardManifestV1(input: unknown): NormalizedBoardManifestV1 {
  const result = safeNormalizeBoardManifestV1(input)
  if (!result.success) throw new BoardManifestNormalizationError(result.issues)
  return { manifest: result.manifest, hash_input: result.hash_input }
}

/**
 * Encode a canonical manifest back into the portable `board-manifest.v1` shape — the export half of
 * the round trip. `datetime` is written as `date` + `temporal_kind: instant`, native declarations
 * keep `entity_kind: system`, and seed values use `values.entries`. Normalizing the result yields a
 * canonical manifest with the identical hash input.
 */
export function toPortableBoardManifestV1(manifest: CanonicalBoardManifestV1): BoardManifestV1 {
  const optional = <T>(value: T | null): T | undefined => (value === null ? undefined : value)
  const portable = (value: unknown): PortableJsonObject => value as PortableJsonObject

  return {
    schema: BOARD_MANIFEST_V1,
    board: portableCopy({
      key: manifest.board.key,
      name: manifest.board.name,
      description: optional(manifest.board.description),
      default_view_key: optional(manifest.board.default_view_key),
      config: optional(manifest.board.config),
    }) as unknown as BoardManifestV1['board'],
    primary_entity_key: manifest.board.primary_entity_type_key,
    scopes: manifest.scopes.map(
      (scope) =>
        portableCopy({
          key: scope.key,
          scope_type: scope.scope_type,
          mode: scope.mode,
          entity_key: optional(scope.entity_type_key),
          object_key: optional(scope.object_key),
          include_descendants: scope.include_descendants || undefined,
          is_default_creation_context: scope.is_default_creation_context || undefined,
          config: optional(scope.config),
        }) as unknown as BoardManifestV1['scopes'][number]
    ),
    entity_types: manifest.entity_types.map(
      (entity) =>
        portableCopy({
          key: entity.key,
          name: entity.name_singular,
          description: optional(entity.description),
          title_field_key: optional(entity.title_field_key),
          config: portableCopy({
            entity_kind: entity.entity_kind,
            backing_object_type: optional(entity.backing_object_type),
            name_plural: entity.name_plural,
            icon: optional(entity.icon),
            color: optional(entity.color),
          }),
        }) as unknown as BoardManifestV1['entity_types'][number]
    ),
    fields: manifest.fields.map((field) => {
      const optionType = boardFieldSupportsOptions(field.field_type)
      const config = portableCopy({
        ...field.config,
        required: field.is_required || undefined,
        unique: field.is_unique || undefined,
        read_only_input:
          field.is_read_only && field.config.derived === undefined ? true : undefined,
        native_projection: field.disposition === 'resolve_native' ? true : undefined,
        temporal_kind: field.field_type === 'datetime' ? 'instant' : undefined,
        default_value: field.default_value === null ? undefined : portable(field.default_value),
        options:
          optionType && field.disposition === 'create'
            ? field.options.map((option) =>
                portableCopy({
                  key: option.key,
                  label: option.label,
                  color: optional(option.color),
                  is_default: option.is_default || undefined,
                })
              )
            : undefined,
        target_entity_type_keys: field.relation?.target_entity_type_keys
          ? [...field.relation.target_entity_type_keys]
          : undefined,
        cardinality: field.relation?.cardinality,
      })
      return portableCopy({
        key: field.key,
        entity_key: field.entity_type_key,
        name: field.name,
        description: optional(field.description),
        field_type: field.field_type === 'datetime' ? 'date' : field.field_type,
        scope: field.scope,
        config: Object.keys(config).length > 0 ? config : undefined,
      }) as unknown as BoardManifestV1['fields'][number]
    }),
    relations: manifest.relations.map(
      (relation) =>
        portableCopy({
          key: relation.key,
          name: relation.name,
          source_entity_key: relation.source_entity_type_key,
          target_entity_key: relation.target_entity_type_key,
          config: optional(relation.config),
        }) as unknown as BoardManifestV1['relations'][number]
    ),
    views: manifest.views.map((view) => {
      const config =
        view.state === 'active'
          ? {
              contract: BOARD_VIEW_CONFIG_PORTABLE_CONTRACT_V1,
              state: 'active',
              saved_view: portable(view.saved_view),
            }
          : view.state === 'inactive'
            ? {
                contract: BOARD_VIEW_CONFIG_PORTABLE_CONTRACT_V1,
                state: 'inactive',
                required_capabilities: [...view.required_capabilities],
                pending_config: view.pending_config,
              }
            : undefined
      return portableCopy({
        key: view.key,
        name: view.name,
        view_type: view.view_type,
        field_keys: optional(view.field_keys ? [...view.field_keys] : null),
        is_default: view.is_default || undefined,
        config: config ? portable(config) : undefined,
      }) as unknown as BoardManifestV1['views'][number]
    }),
    formulas: manifest.formulas.map(
      (formula) =>
        portableCopy({
          key: formula.key,
          entity_key: formula.entity_type_key,
          field_key: formula.field_key,
          expression: formula.expression,
          config: optional(formula.config),
        }) as unknown as BoardManifestV1['formulas'][number]
    ),
    templates: manifest.templates.map(
      (template) =>
        portableCopy({
          key: template.key,
          name: template.name,
          description: optional(template.description),
          entity_key: optional(template.entity_type_key),
          config: optional(template.config),
        }) as unknown as BoardManifestV1['templates'][number]
    ),
    ...(manifest.permissions ? { permissions: { config: manifest.permissions } } : {}),
    ...(manifest.seed_records.length > 0
      ? {
          canonical_records: manifest.seed_records.map((record) => ({
            key: record.canonical_key,
            entity_key: record.entity_type_key,
            values: portable({
              entries: record.entries.map((entry) => ({
                field_key: entry.field_key,
                value: entry.value,
              })),
            }),
          })),
        }
      : {}),
    sync: portableCopy({
      source: manifest.sync.source,
      revision: optional(manifest.sync.revision),
      config: manifest.sync.projection
        ? portable({
            direction: manifest.sync.projection.direction,
            status_authority: manifest.sync.projection.status_authority,
            read_only_fields: manifest.sync.projection.read_only_fields.map((ref) => ({
              entity_key: ref.entity_type_key,
              field_key: ref.field_key,
            })),
          })
        : undefined,
    }) as unknown as BoardManifestV1['sync'],
  }
}
