import {
  boardEntityValuesReadLoaded,
  boardEntityValuesReadUnavailable,
  type BoardEntityFieldType,
  type BoardEntityValuesRead,
  type BoardFieldScope,
  type BoardFieldValueInput,
} from '@sara/contracts'

import { entityField, FIXTURE_BOARD_ID, loadedSchema } from './entity-schema-fixture'

/** Test-only fixtures for the record detail: one field of every type, and value reads. */

export const OBJECT_REF = 'abababab-abab-4bab-8bab-abababababab'
export const MEMBERSHIP = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd'
export const TASK_ID = 'efefefef-efef-4fef-8fef-efefefefefef'

const id = (n: number) => `${String(n).padStart(8, '0')}-0000-4000-8000-000000000000`

/** One object-scope field per type, plus a Board-local field and an unreadable one. */
export const FIELD_CASES: ReadonlyArray<{
  readonly type: BoardEntityFieldType
  readonly name: string
  readonly value: BoardFieldValueInput
  readonly shown: string
}> = [
  { type: 'text', name: 'Summary', value: { text: 'Ship it' }, shown: 'Ship it' },
  { type: 'rich_text', name: 'Notes', value: { text: '<b>bold</b>' }, shown: '<b>bold</b>' },
  {
    type: 'url',
    name: 'Link',
    value: { text: 'https://example.test' },
    shown: 'https://example.test',
  },
  { type: 'email', name: 'Contact', value: { text: 'a@example.test' }, shown: 'a@example.test' },
  { type: 'number', name: 'Estimate', value: { number: 1234.5 }, shown: '1,234.5' },
  { type: 'human_hours', name: 'Effort', value: { number: 3 }, shown: '3 h' },
  { type: 'checkbox', name: 'Done', value: { boolean: true }, shown: 'Yes' },
  { type: 'date', name: 'Due', value: { date: '2026-10-01' }, shown: '2026' },
  {
    type: 'datetime',
    name: 'Updated',
    value: { datetime: '2026-09-25T08:00:00.000Z' },
    shown: '2026',
  },
  {
    type: 'date_range',
    name: 'Window',
    value: { date: '2026-10-01', date_end: '2026-10-05' },
    shown: '–',
  },
  { type: 'select', name: 'Kind', value: { option_key: 'bug' }, shown: 'Bug' },
  { type: 'status', name: 'Stage', value: { option_key: 'old' }, shown: 'Old stage(archived)' },
  {
    type: 'multi_select',
    name: 'Tags',
    value: { option_keys: ['red', 'mystery'] },
    shown: 'Redmystery(unknown option)',
  },
  { type: 'user', name: 'Owner', value: { text: 'user-1' }, shown: 'user-1' },
  { type: 'ai_employee', name: 'Agent', value: { text: 'agent-1' }, shown: 'agent-1' },
  { type: 'relation', name: 'Parent', value: { text: 'parent-1' }, shown: 'parent-1' },
  { type: 'formula', name: 'Score', value: { number: 7 }, shown: '7' },
  { type: 'rollup', name: 'Total', value: { number: 12 }, shown: '12' },
]

export const FIELD_IDS = FIELD_CASES.map((_, index) => id(index + 1))
export const BOARD_FIELD_ID = id(90)
export const SECRET_FIELD_ID = id(91)

let optionCounter = 0
function option(fieldId: string, key: string, label: string, archived = false) {
  optionCounter += 1
  return {
    id: `${String(optionCounter).padStart(8, '0')}-1111-4111-8111-111111111111`,
    field_definition_id: fieldId,
    key,
    label,
    color: null,
    sort_order: 0,
    is_default: false,
    archived_at: archived ? '2026-09-01T00:00:00.000Z' : null,
  }
}

export function recordSchema() {
  const fields = FIELD_CASES.map((entry, index) => {
    const fieldId = FIELD_IDS[index]!
    const options =
      entry.type === 'select'
        ? [option(fieldId, 'bug', 'Bug')]
        : entry.type === 'status'
          ? [option(fieldId, 'old', 'Old stage', true)]
          : entry.type === 'multi_select'
            ? [option(fieldId, 'red', 'Red')]
            : []
    return entityField(fieldId, entry.name, entry.type, {
      options,
      description: `${entry.name} help`,
    })
  })
  return loadedSchema([
    {
      fields: [
        ...fields,
        entityField(BOARD_FIELD_ID, 'Lane note', 'text', { scope: 'board_membership' }),
        entityField(SECRET_FIELD_ID, 'Salary', 'number', { readable: false }),
      ],
    },
  ])
}

export function valuesRead(
  scope: BoardFieldScope,
  values: ReadonlyArray<{
    readonly fieldId: string
    readonly type: BoardEntityFieldType
    readonly value: BoardFieldValueInput
  }>,
  disclosure: Partial<{
    subject_present: boolean
    unavailable_reason: 'schema_storage_absent' | 'subject_not_found' | null
  }> = {}
): BoardEntityValuesRead {
  return boardEntityValuesReadLoaded({
    storage_present: true,
    mode: 'read_only',
    scope,
    board_id: scope === 'board_membership' ? FIXTURE_BOARD_ID : null,
    object_ref_id: OBJECT_REF,
    board_membership_id: scope === 'board_membership' ? MEMBERSHIP : null,
    values: values.map((entry, index) => ({
      scope,
      field_id: entry.fieldId,
      field_key: `field_${index}`,
      field_type: entry.type,
      value_id: `${String(index).padStart(8, '0')}-2222-4222-8222-222222222222`,
      value: entry.value.option_keys
        ? { ...entry.value, option_keys: [...entry.value.option_keys] }
        : { ...entry.value, option_keys: undefined },
      option_keys: entry.value.option_keys
        ? [...entry.value.option_keys]
        : entry.value.option_key
          ? [entry.value.option_key]
          : [],
      updated_at: null,
    })),
    disclosure: {
      subject_present: disclosure.subject_present ?? true,
      entity_type_key: 'task',
      field_count: values.length,
      value_count: values.length,
      fields_without_value_keys: [],
      unavailable_reason: disclosure.unavailable_reason ?? null,
    },
  })
}

export function allObjectValues(): BoardEntityValuesRead {
  return valuesRead('object', [
    ...FIELD_CASES.map((entry, index) => ({
      fieldId: FIELD_IDS[index]!,
      type: entry.type,
      value: entry.value,
    })),
    { fieldId: SECRET_FIELD_ID, type: 'number', value: { number: 99999 } },
  ])
}

export function notLoadedValues(scope: BoardFieldScope): BoardEntityValuesRead {
  return boardEntityValuesReadUnavailable(scope, 'legacy', {
    reason: 'rollout_mode_disabled',
    detail: 'SARA_BOARD_ENTITY_SCHEMA_MODE is legacy.',
  })
}
