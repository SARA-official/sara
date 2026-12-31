import {
  boardFieldStoresValueRow,
  type BoardEntityField,
  type BoardEntitySchemaResponse,
  type BoardEntityValuesRead,
  type BoardFieldScope,
  type BoardFieldValueInput,
} from '@sara/contracts'

/**
 * BRD-M08 — the pure half of the read-only record detail.
 *
 * The schema says which fields a record has; the two value reads say what they hold. Each field
 * ends in exactly one state, and none of them is ever rendered as an empty value by accident:
 * - `loaded` — the read answered; the field has a value or is stated empty;
 * - `not_loaded` — the read was not loaded (switched off by rollout today);
 * - `unavailable` — the read answered but could not cover this record (storage absent, subject
 *   not found, a failed request, no Board membership for Board-local fields);
 * - `inaccessible` — the schema marks the field unreadable; no content is shown even if a value
 *   came back.
 */

export type RecordValuesReadState =
  | { readonly status: 'loading' }
  | { readonly status: 'failed' }
  /** Board-local fields of a record without a Board membership: there is nothing to read. */
  | { readonly status: 'no_membership' }
  | { readonly status: 'read'; readonly read: BoardEntityValuesRead }

export type RecordFieldState = 'loaded' | 'not_loaded' | 'unavailable' | 'inaccessible'

export interface RecordDetailField {
  readonly field: BoardEntityField
  readonly state: RecordFieldState
  /** Present only for `loaded`; `null` is a stated empty value. */
  readonly value: BoardFieldValueInput | null
}

export type RecordDetailGroupState = 'loading' | 'loaded' | 'not_loaded' | 'unavailable'

export interface RecordDetailGroup {
  readonly scope: BoardFieldScope
  readonly state: RecordDetailGroupState
  /** The server's own disclosure sentences for this read, when it answered with any. */
  readonly disclosureLines: readonly string[]
  /** Why the group is unavailable when the server said nothing (a failed or impossible read). */
  readonly localReason: 'failed' | 'no_membership' | null
  readonly fields: readonly RecordDetailField[]
}

/** The live fields of the record's entity type in one scope, in schema order. */
export function recordDetailFields(
  schema: BoardEntitySchemaResponse,
  entityTypeKey: string,
  scope: BoardFieldScope,
  boardId: string | null
): readonly BoardEntityField[] {
  const type = schema.entity_types.find((entry) => entry.entity_type.key === entityTypeKey)
  if (!type) return []
  return type.fields.filter(
    (field) =>
      field.scope === scope &&
      field.archived_at === null &&
      field.retired_in_schema_version === null &&
      (scope === 'object' || field.board_id === null || field.board_id === boardId)
  )
}

/** Task value panels show only fields the frozen BRD3 value read can actually answer. */
export function readableTaskValueFields(
  fields: readonly BoardEntityField[]
): readonly BoardEntityField[] {
  return fields.filter(
    (field) => !field.is_system && field.readable && boardFieldStoresValueRow(field.field_type)
  )
}

export function recordDetailGroup(
  scope: BoardFieldScope,
  fields: readonly BoardEntityField[],
  read: RecordValuesReadState
): RecordDetailGroup {
  const every = (state: RecordFieldState): readonly RecordDetailField[] =>
    fields.map((field) => ({
      field,
      state: field.readable ? state : 'inaccessible',
      value: null,
    }))

  if (read.status === 'loading') {
    return { scope, state: 'loading', disclosureLines: [], localReason: null, fields: [] }
  }
  if (read.status === 'failed' || read.status === 'no_membership') {
    return {
      scope,
      state: 'unavailable',
      disclosureLines: [],
      localReason: read.status === 'failed' ? 'failed' : 'no_membership',
      fields: every('unavailable'),
    }
  }
  const envelope = read.read
  if (envelope.read_state === 'not_loaded') {
    return {
      scope,
      state: 'not_loaded',
      disclosureLines: envelope.disclosure_lines,
      localReason: null,
      fields: every('not_loaded'),
    }
  }
  const data = envelope.data
  if (
    envelope.storage_state !== 'present' ||
    !data.storage_present ||
    !data.disclosure.subject_present ||
    (data.disclosure.unavailable_reason !== null &&
      data.disclosure.unavailable_reason !== 'no_value_carrying_fields')
  ) {
    return {
      scope,
      state: 'unavailable',
      disclosureLines: envelope.disclosure_lines,
      localReason: null,
      fields: every('unavailable'),
    }
  }
  const byField = new Map(data.values.map((value) => [value.field_id, value]))
  return {
    scope,
    state: 'loaded',
    disclosureLines: [],
    localReason: null,
    fields: fields.map((field) => {
      if (!field.readable) return { field, state: 'inaccessible', value: null }
      const stored = byField.get(field.id)
      return { field, state: 'loaded', value: stored ? stored.value : null }
    }),
  }
}
