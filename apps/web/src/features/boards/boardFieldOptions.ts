import type { BoardEntitySchemaResponse } from '@sara/contracts'

import type { BoardPresentationOption } from './boardPresentation'
import { isBoardProjectedOptionFieldType } from './boardQueryProjectionAdapter'

/**
 * BRD6 — option labels for option-backed cells, from the Board's entity-schema read.
 *
 * Projected `select`/`status` cells carry `{option_key}` and `multi_select` cells `{option_keys}`
 * (feat/boards-projection-options); the labels live only in the schema. A key is described as
 * `live`, `archived` (still rendered where set, never offered for a new pick) or `unknown` (not in
 * the schema read: rendered as the key itself with a marker, never blank).
 */

export interface BoardFieldOptionCatalog {
  /** Options per field id, in schema order, archived ones included. */
  readonly options: ReadonlyMap<string, readonly BoardPresentationOption[]>
  /** Field ids that require a value. */
  readonly required: ReadonlySet<string>
  readonly configs?: ReadonlyMap<string, Record<string, unknown>>
}

export const EMPTY_BOARD_FIELD_OPTION_CATALOG: BoardFieldOptionCatalog = {
  options: new Map(),
  required: new Set(),
  configs: new Map(),
}

export function boardFieldOptionCatalog(
  schema: BoardEntitySchemaResponse
): BoardFieldOptionCatalog {
  const options = new Map<string, readonly BoardPresentationOption[]>()
  const required = new Set<string>()
  const configs = new Map<string, Record<string, unknown>>()
  for (const { fields } of schema.entity_types) {
    for (const field of fields) {
      configs.set(field.id, field.config_json)
      if (field.is_required) required.add(field.id)
      // Every option-backed field is listed, even with no options: its presence says the schema
      // read has the field, which is what makes its cells editable.
      if (field.options.length === 0 && !isBoardProjectedOptionFieldType(field.field_type)) continue
      options.set(
        field.id,
        [...field.options]
          .sort(
            (left, right) => left.sort_order - right.sort_order || left.key.localeCompare(right.key)
          )
          .map((option) => ({
            key: option.key,
            label: option.label,
            archived: option.archived_at !== null,
          }))
      )
    }
  }
  return { options, required, configs }
}

export type BoardOptionDescription =
  | { readonly state: 'live'; readonly label: string }
  | { readonly state: 'archived'; readonly label: string }
  | { readonly state: 'unknown'; readonly label: string }

export function describeBoardOption(
  options: readonly BoardPresentationOption[] | undefined,
  key: string
): BoardOptionDescription {
  const option = options?.find((candidate) => candidate.key === key)
  if (!option) return { state: 'unknown', label: key }
  return { state: option.archived ? 'archived' : 'live', label: option.label }
}
