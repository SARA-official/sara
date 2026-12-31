import { renderBoardFormattedValue } from './BoardFormattedFieldValue'
import type { SortingState } from '@tanstack/react-table'
import type {
  BoardFieldValueInput,
  BoardQueryComputedCell,
  BoardQueryProjectedField,
  BoardQueryResultResponse,
  BoardQuerySort,
} from '@sara/contracts'
import { boardNumericUnitFromConfig, BoardQueryComputedCellSchema } from '@sara/contracts'

import type { BoardPresentationColumn, BoardPresentationRow } from './boardPresentation'
import { assertBoardObjectRefIds } from './boardSelection'

/**
 * BRD6 — the one client boundary between a projected `/query` result and the Board renderers.
 *
 * Core resolves the projected field set and echoes it in the same response (`fields`); this module
 * only reshapes that echo into `BoardPresentationColumn`/`BoardPresentationRow`. It resolves no
 * portable field key, infers no field type and invents no header: a column's key is the echoed
 * `field_id` (the key its cells are stored under), its header is the server `name`, and its cell is
 * the one typed member of `BoardFieldValueInput` the echoed `field_type` names.
 *
 * Anything it cannot map exactly fails closed with `BoardQueryProjectionAdapterError` rather than
 * degrading to the renderer's `'—'` placeholder, which would make a contract mismatch look like an
 * empty value.
 */

export type BoardQueryProjectedResult = Extract<
  BoardQueryResultResponse,
  { readonly row_mode: 'projected' }
>

export type BoardQueryProjectionAdapterErrorCode =
  | 'cell_not_in_fields'
  | 'cell_value_mismatch'
  | 'duplicate_field'
  | 'duplicate_sort_column'
  | 'invalid_row_identity'
  | 'too_many_sorts'
  | 'unknown_sort_column'
  | 'unsupported_field_type'

export class BoardQueryProjectionAdapterError extends Error {
  constructor(
    readonly code: BoardQueryProjectionAdapterErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'BoardQueryProjectionAdapterError'
  }
}

/** The contract's own ceiling (`BoardQuerySchema.sort`, `.max(5)`); translating more would only be
 * refused by Core, so the adapter refuses first and never truncates. */
export const BOARD_QUERY_MAX_SORTS = 5

/**
 * A projected cell after extraction: the one primitive the field type names, an option key
 * (`select`/`status`), the option keys in the user's order (`multi_select`), or `null`.
 */
export type BoardProjectedCellValue = string | number | boolean | readonly string[] | null

/**
 * The scalar field types a projection decodes, sorts and edits: the contract's sort types. The
 * query (filter) types also hold `relation` since 42cbf16e9, which Core keeps filter-only — never
 * projected, sorted or cell-edited — so it is deliberately not part of this vocabulary.
 */
export type BoardProjectedScalarFieldType = BoardQuerySort['field_type']

/**
 * The field types a projection decodes: the scalar types plus the option-backed ones.
 *
 * TODO(BRD6): mirrors Core's `BOARD_QUERY_PROJECTION_FIELD_TYPES_V1` (feat/boards-projection-options
 * @ c95854b5b); switch to a contract export once one exists.
 */
export const BOARD_PROJECTED_OPTION_FIELD_TYPES = ['select', 'status', 'multi_select'] as const
export type BoardProjectedOptionFieldType = (typeof BOARD_PROJECTED_OPTION_FIELD_TYPES)[number]
export type BoardProjectedFieldType =
  | BoardProjectedScalarFieldType
  | 'user'
  | BoardProjectedOptionFieldType
type BoardComputedFieldType = 'formula' | 'rollup'
type BoardQueryDisplayFieldType = BoardProjectedFieldType | BoardComputedFieldType

function isComputedFieldType(fieldType: string): fieldType is BoardComputedFieldType {
  return fieldType === 'formula' || fieldType === 'rollup'
}

export function isBoardProjectedOptionFieldType(
  fieldType: string
): fieldType is BoardProjectedOptionFieldType {
  return (BOARD_PROJECTED_OPTION_FIELD_TYPES as readonly string[]).includes(fieldType)
}

type BoardFieldValueMember = keyof BoardFieldValueInput

/**
 * The value member each projectable field type reads. Keyed by `BoardProjectedFieldType`, so the
 * compiler requires one entry per projectable type; a type outside it has no entry and fails closed.
 */
const PROJECTED_VALUE_MEMBER: Readonly<Record<BoardProjectedFieldType, BoardFieldValueMember>> = {
  text: 'text',
  url: 'text',
  email: 'text',
  number: 'number',
  checkbox: 'boolean',
  date: 'date',
  datetime: 'datetime',
  select: 'option_key',
  status: 'option_key',
  multi_select: 'option_keys',
  user: 'text',
}

const PROJECTED_VALUE_PRIMITIVE: Readonly<
  Record<BoardFieldValueMember, 'string' | 'number' | 'boolean' | 'string[]' | null>
> = {
  text: 'string',
  number: 'number',
  boolean: 'boolean',
  date: 'string',
  datetime: 'string',
  date_end: null,
  option_key: 'string',
  option_keys: 'string[]',
}

export function isProjectedBoardQueryResult(
  data: BoardQueryResultResponse
): data is BoardQueryProjectedResult {
  return 'row_mode' in data && data.row_mode === 'projected'
}

function projectableFieldType(field: BoardQueryProjectedField): BoardQueryDisplayFieldType {
  const fieldType: string = field.field_type
  if (
    !isComputedFieldType(fieldType) &&
    !Object.prototype.hasOwnProperty.call(PROJECTED_VALUE_MEMBER, fieldType)
  ) {
    throw new BoardQueryProjectionAdapterError(
      'unsupported_field_type',
      `Projected field ${field.field.field_id} has field type "${fieldType}", which the Board renderers cannot display.`
    )
  }
  return fieldType as BoardQueryDisplayFieldType
}

/** The sortable subset: option-backed columns are displayed, never sorted (Core refuses them). */
function sortableFieldType(field: BoardQueryProjectedField): BoardProjectedScalarFieldType {
  const fieldType = projectableFieldType(field)
  if (
    fieldType === 'user' ||
    isBoardProjectedOptionFieldType(fieldType) ||
    isComputedFieldType(fieldType)
  ) {
    throw new BoardQueryProjectionAdapterError(
      'unsupported_field_type',
      `Projected field ${field.field.field_id} (${fieldType}) cannot be sorted.`
    )
  }
  return fieldType
}

/** Format exact computed values without converting decimal text through a JS number. */
export function formatBoardComputedCell(
  cell: BoardQueryComputedCell,
  labels: {
    readonly unavailable: string
    readonly empty: string
    readonly checked: string
    readonly unchecked: string
    readonly formatDate: (value: string) => string
  }
): string {
  if (cell.state === 'unavailable') return labels.unavailable
  if (cell.value === null) return labels.empty
  if (cell.type.kind === 'boolean') return cell.value ? labels.checked : labels.unchecked
  const value = cell.value as string
  if (cell.type.kind === 'date') return labels.formatDate(value)
  if (cell.type.kind === 'hours') return `${value} h`
  if (cell.type.kind === 'basis_points') return `${value} bp`
  if (cell.type.kind === 'minor_units') {
    const negative = value.startsWith('-')
    const digits = negative ? value.slice(1) : value
    const scale = cell.type.scale
    const padded = digits.padStart(scale + 1, '0')
    const decimal = scale === 0 ? padded : `${padded.slice(0, -scale)}.${padded.slice(-scale)}`
    return `${negative ? '-' : ''}${decimal} ${cell.type.currency}`
  }
  return value
}

/** Read the one member the field type names; any other non-null member is a contract mismatch. */
export function extractProjectedCellValue(
  fieldType: BoardProjectedFieldType,
  value: BoardFieldValueInput | null | undefined,
  fieldId: string
): BoardProjectedCellValue {
  if (value === null || value === undefined) return null

  const member = PROJECTED_VALUE_MEMBER[fieldType]
  for (const [key, memberValue] of Object.entries(value)) {
    if (key !== member && memberValue !== null && memberValue !== undefined) {
      throw new BoardQueryProjectionAdapterError(
        'cell_value_mismatch',
        `Projected cell for ${fieldId} (${fieldType}) carries "${key}", not "${member}".`
      )
    }
  }

  const extracted: unknown = value[member]
  if (extracted === null || extracted === undefined) return null
  if (PROJECTED_VALUE_PRIMITIVE[member] === 'string[]') {
    if (!Array.isArray(extracted) || !extracted.every((key) => typeof key === 'string')) {
      throw new BoardQueryProjectionAdapterError(
        'cell_value_mismatch',
        `Projected cell for ${fieldId} (${fieldType}) has a non-string-list "${member}".`
      )
    }
    return [...(extracted as string[])]
  }
  if (typeof extracted !== PROJECTED_VALUE_PRIMITIVE[member]) {
    throw new BoardQueryProjectionAdapterError(
      'cell_value_mismatch',
      `Projected cell for ${fieldId} (${fieldType}) has a non-${PROJECTED_VALUE_PRIMITIVE[member]} "${member}".`
    )
  }
  return extracted as string | number | boolean
}

export interface BoardProjectionColumnOptions {
  /** Caller-resolved sort labels. Without them every column is rendered unsortable. */
  readonly sortLabels?: {
    readonly sort: (header: string) => string
    readonly ascending: (header: string) => string
    readonly descending: (header: string) => string
  }
  /**
   * Caller-owned formatting per field (dates, checkboxes, option labels). Primitives render as-is
   * otherwise. The echoed field is passed so option labels can be looked up by field id.
   */
  readonly renderCell?: (
    fieldType: BoardProjectedFieldType,
    field: BoardQueryProjectedField
  ) => BoardPresentationColumn['renderCell']
  /** Computed values are read-only; caller supplies localized unavailable/empty/date display. */
  readonly renderComputedCell?: (cell: BoardQueryComputedCell) => string
  /** The options an option-backed field offers, from the caller's entity-schema read. */
  readonly optionsFor?: (field: BoardQueryProjectedField) => BoardPresentationColumn['options']
  /** Whether the field requires a value, from the caller's entity-schema read. */
  readonly requiredFor?: (field: BoardQueryProjectedField) => boolean
  readonly configFor?: (field: BoardQueryProjectedField) => Record<string, unknown> | undefined
  readonly locale?: string
}

export interface BoardProjectionPresentation {
  readonly columns: readonly BoardPresentationColumn[]
  readonly rows: readonly BoardPresentationRow[]
}

export function projectedResultToPresentation(
  response: BoardQueryProjectedResult,
  options: BoardProjectionColumnOptions = {}
): BoardProjectionPresentation {
  const fieldTypes = new Map<string, BoardQueryDisplayFieldType>()
  const columns: BoardPresentationColumn[] = []

  for (const field of response.fields) {
    const fieldId = field.field.field_id
    if (fieldTypes.has(fieldId)) {
      throw new BoardQueryProjectionAdapterError(
        'duplicate_field',
        `Projected field ${fieldId} is echoed more than once.`
      )
    }
    const fieldType = projectableFieldType(field)
    fieldTypes.set(fieldId, fieldType)

    if (isComputedFieldType(fieldType)) {
      if (!options.renderComputedCell) {
        throw new BoardQueryProjectionAdapterError(
          'unsupported_field_type',
          `Computed field ${fieldId} has no renderer.`
        )
      }
      columns.push({
        key: fieldId,
        header: field.name,
        field: { scope: field.field.scope, field_id: fieldId },
        renderCell: (value) => options.renderComputedCell!(value as BoardQueryComputedCell),
      })
      continue
    }
    const originalRender = options.renderCell?.(fieldType, field)
    const fieldConfig = options.configFor?.(field)
    const unit = fieldConfig ? boardNumericUnitFromConfig(fieldConfig) : null
    const renderCell = fieldConfig && (fieldType === 'number' || (fieldType === 'text' && fieldConfig.format === 'phone'))
      ? (value: unknown, row: BoardPresentationRow) => renderBoardFormattedValue(value, fieldConfig, options.locale ?? 'en', originalRender?.(value, row))
      : originalRender
    const fieldOptions = isBoardProjectedOptionFieldType(fieldType)
      ? options.optionsFor?.(field)
      : undefined
    const base = {
      key: fieldId,
      header: field.name,
      field: { scope: field.field.scope, field_id: fieldId },
      fieldType,
      ...(fieldConfig ? { fieldConfig } : {}),
      ...(unit?.kind === 'minor_units' ? { numericUnit: unit } : {}),
      ...(renderCell ? { renderCell } : {}),
      ...(fieldOptions ? { options: fieldOptions } : {}),
      ...(options.requiredFor?.(field) ? { required: true as const } : {}),
      // Only the server's `true` makes a column editable; anything else stays read-only.
      ...(field.writable === true ? { writable: true as const } : {}),
    }
    columns.push(
      options.sortLabels && fieldType !== 'user' && !isBoardProjectedOptionFieldType(fieldType)
        ? {
            ...base,
            sortable: true,
            sortLabel: options.sortLabels.sort(field.name),
            sortAscendingLabel: options.sortLabels.ascending(field.name),
            sortDescendingLabel: options.sortLabels.descending(field.name),
          }
        : base
    )
  }

  try {
    assertBoardObjectRefIds(response.rows.map((row) => row.object_ref_id))
  } catch (error) {
    throw new BoardQueryProjectionAdapterError(
      'invalid_row_identity',
      error instanceof Error ? error.message : 'Projected rows have an invalid object_ref_id.'
    )
  }

  const rows = response.rows.map((row): BoardPresentationRow => {
    for (const cellKey of Object.keys(row.cells)) {
      if (!fieldTypes.has(cellKey)) {
        throw new BoardQueryProjectionAdapterError(
          'cell_not_in_fields',
          `Projected row ${row.object_ref_id} has a cell for ${cellKey}, which the response did not echo as a field.`
        )
      }
    }
    const cells: Record<string, BoardProjectedCellValue | BoardQueryComputedCell> = {}
    for (const [fieldId, fieldType] of fieldTypes) {
      if (isComputedFieldType(fieldType)) {
        const parsed = BoardQueryComputedCellSchema.safeParse(row.cells[fieldId])
        if (!parsed.success) {
          throw new BoardQueryProjectionAdapterError(
            'cell_value_mismatch',
            `Projected computed cell for ${fieldId} is invalid.`
          )
        }
        cells[fieldId] = parsed.data
      } else {
        const value = row.cells[fieldId]
        if (value !== null && value !== undefined && 'state' in value) {
          throw new BoardQueryProjectionAdapterError(
            'cell_value_mismatch',
            `Projected stored cell for ${fieldId} carries a computed result.`
          )
        }
        cells[fieldId] = extractProjectedCellValue(fieldType, value, fieldId)
      }
    }
    // Passed through as sent: a token for a field this response did not echo is dropped, and a
    // missing token is left missing, never filled in.
    const cellTokens =
      row.cell_tokens === undefined
        ? undefined
        : Object.fromEntries(
            Object.entries(row.cell_tokens).filter(
              ([fieldId]) =>
                fieldTypes.has(fieldId) && !isComputedFieldType(fieldTypes.get(fieldId)!)
            )
          )
    return {
      object_ref_id: row.object_ref_id,
      cells,
      recordId: row.record_id,
      ...(row.board_membership_id ? { membershipId: row.board_membership_id } : {}),
      ...(cellTokens ? { cellTokens } : {}),
    }
  })

  return { columns, rows }
}

/**
 * Translate renderer sorting (column ids are echoed `field_id`s) into the outbound `BoardQuerySort`,
 * which is still keyed by `field_key`. The only source for that key is `fields` from the same last
 * response — never a client-side lookup. An id the response did not echo fails closed.
 */
export function sortingStateToBoardQuerySort(
  sorting: SortingState,
  fields: readonly BoardQueryProjectedField[]
): BoardQuerySort[] {
  if (sorting.length > BOARD_QUERY_MAX_SORTS) {
    throw new BoardQueryProjectionAdapterError(
      'too_many_sorts',
      `A Board query accepts at most ${BOARD_QUERY_MAX_SORTS} sorts; ${sorting.length} were requested.`
    )
  }

  const seen = new Set<string>()
  return sorting.map((entry) => {
    if (seen.has(entry.id)) {
      throw new BoardQueryProjectionAdapterError(
        'duplicate_sort_column',
        `Column ${entry.id} is sorted more than once.`
      )
    }
    seen.add(entry.id)

    const field = fields.find((candidate) => candidate.field.field_id === entry.id)
    if (!field) {
      throw new BoardQueryProjectionAdapterError(
        'unknown_sort_column',
        `Column ${entry.id} is not a field the last response echoed.`
      )
    }
    return {
      field_key: field.field_key,
      field_type: sortableFieldType(field),
      direction: entry.desc ? 'desc' : 'asc',
      nulls: null,
    }
  })
}
