import {
  BOARD_QUERY_FIELD_TYPES_V1,
  BOARD_QUERY_PROJECTION_MAX_FIELDS_V1,
  type BoardEntityField,
  type BoardEntityFieldType,
  type BoardEntitySchemaResponse,
  type BoardFieldScope,
} from '@sara/contracts'

/**
 * BRD6 — the pure half of the projected-query field picker.
 *
 * It lists field definitions exactly as the entity-schema read returns them and identifies each by
 * its runtime ref `{ scope, field_id }` — serialised as the `scope:field_id` string the
 * `?field=` URL params already carry. No portable field key is resolved here: `key` is never read.
 */

/**
 * The types a projection can decode: the query types, which include the option-backed ones since
 * e52764229, minus `relation`. Relation filters are graph predicates and stay filter-only
 * (290876f4b); Core refuses a projected relation field. TODO(BRD6): mirrors Core's
 * `BOARD_QUERY_PROJECTION_FIELD_TYPES_V1`; computed fields are read-only projections.
 */
const PROJECTION_FIELD_TYPES: ReadonlySet<string> = new Set<string>([
  ...BOARD_QUERY_FIELD_TYPES_V1.filter((fieldType) => fieldType !== 'relation'),
  'formula',
  'rollup',
])

export function isBoardProjectionFieldType(fieldType: BoardEntityFieldType): boolean {
  return PROJECTION_FIELD_TYPES.has(fieldType)
}

/** Why a listed field cannot be added to the projection. The server refuses each of these. */
export type BoardQueryFieldUnavailableReason =
  | 'other_entity_type'
  | 'archived'
  | 'unreadable'
  | 'unsupported_type'

export interface BoardQueryFieldCandidate {
  /** `scope:field_id` — the exact value of one `?field=` URL param. */
  readonly param: string
  readonly name: string
  readonly nativeColumn: string | null
  readonly scope: BoardFieldScope
  readonly fieldType: BoardEntityFieldType
  readonly unavailable: BoardQueryFieldUnavailableReason | null
}

export interface BoardQueryFieldGroup {
  readonly entityTypeId: string
  readonly entityTypeKey: string
  readonly entityTypeName: string
  readonly isSystemType: boolean
  readonly candidates: readonly BoardQueryFieldCandidate[]
}

export function boardQueryFieldParam(scope: BoardFieldScope, fieldId: string): string {
  return `${scope}:${fieldId}`
}

function unavailableReason(
  field: BoardEntityField,
  inQueryScope: boolean
): BoardQueryFieldUnavailableReason | null {
  if (!inQueryScope) return 'other_entity_type'
  if (field.archived_at !== null || field.retired_in_schema_version !== null) return 'archived'
  if (!field.readable) return 'unreadable'
  if (!isBoardProjectionFieldType(field.field_type)) return 'unsupported_type'
  return null
}

/**
 * Group the schema's fields by entity type, the query's own entity type first, keeping the
 * server's field order within each group. Every field is listed; the ones the projection would
 * refuse carry the reason instead of being dropped.
 */
export function boardQueryFieldGroups(
  schema: BoardEntitySchemaResponse,
  queryEntityTypeKey: string
): readonly BoardQueryFieldGroup[] {
  const groups = schema.entity_types.map(({ entity_type, fields }) => {
    const inQueryScope = entity_type.key === queryEntityTypeKey
    return {
      entityTypeId: entity_type.id,
      entityTypeKey: entity_type.key,
      entityTypeName: entity_type.name_plural,
      isSystemType: entity_type.entity_kind === 'system',
      candidates: fields.map((field) => ({
        param: boardQueryFieldParam(field.scope, field.id),
        name: field.name,
        nativeColumn: field.is_system ? field.native_column : null,
        scope: field.scope,
        fieldType: field.field_type,
        unavailable: unavailableReason(field, inQueryScope),
      })),
    }
  })
  return [
    ...groups.filter((group) => group.entityTypeKey === queryEntityTypeKey),
    ...groups.filter((group) => group.entityTypeKey !== queryEntityTypeKey),
  ]
}

const BOARD_LOCAL_SCOPE: BoardFieldScope = 'board_membership'

/**
 * Drop the Board-local (`board_membership`-scope) params, keeping the order of the rest. Used when
 * the user switches Boards: a Board-local field belongs to exactly one Board by definition, while
 * an object-scope ref may still exist in the next Board's schema (the picker flags it if not).
 */
export function withoutBoardLocalFieldParams(selected: readonly string[]): readonly string[] {
  return selected.filter((param) => !param.startsWith(`${BOARD_LOCAL_SCOPE}:`))
}

/**
 * Add `param` at the end of the selection, or remove it; the order of everything else is kept.
 * Adding past `max` returns the selection unchanged.
 */
export function toggleBoardQueryFieldParam(
  selected: readonly string[],
  param: string,
  max: number = BOARD_QUERY_PROJECTION_MAX_FIELDS_V1
): readonly string[] {
  if (selected.includes(param)) return selected.filter((value) => value !== param)
  if (selected.length >= max) return selected
  return [...selected, param]
}
