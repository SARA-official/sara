import {
  boardEntitySchemaReadLoaded,
  type BoardEntityField,
  type BoardEntityFieldType,
  type BoardEntitySchemaRead,
  type BoardEntityType,
  type BoardFieldScope,
} from '@sara/contracts'

/** Test-only builders for `BoardEntitySchemaRead` envelopes, built through the contract's own
 * constructor so every fixture is a shape Core can actually send. */

export const FIXTURE_BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
export const TASK_TYPE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
export const NOTE_TYPE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'

export function entityType(overrides: Partial<BoardEntityType> = {}): BoardEntityType {
  return {
    id: TASK_TYPE_ID,
    key: 'task',
    name_singular: 'Task',
    name_plural: 'Tasks',
    description: null,
    icon: null,
    color: null,
    entity_kind: 'system',
    backing_type: 'native_table',
    backing_object_type: 'task',
    backing_table: 'tasks',
    title_field_id: null,
    schema_version: 1,
    status: 'active',
    archived_at: null,
    ...overrides,
  }
}

export function entityField(
  id: string,
  name: string,
  fieldType: BoardEntityFieldType,
  overrides: Partial<BoardEntityField> & { scope?: BoardFieldScope } = {}
): BoardEntityField {
  const scope = overrides.scope ?? 'object'
  return {
    id,
    entity_type_id: TASK_TYPE_ID,
    board_id: scope === 'board_membership' ? FIXTURE_BOARD_ID : null,
    key: name.toLowerCase().replace(/[^a-z0-9]+/g, '_'),
    name,
    description: null,
    field_type: fieldType,
    scope,
    is_system: false,
    native_column: null,
    is_required: false,
    is_unique: false,
    default_value: null,
    validation_json: {},
    config_json: {},
    sort_order: 0,
    introduced_in_schema_version: 1,
    retired_in_schema_version: null,
    archived_at: null,
    readable: true,
    writable: false,
    options: [],
    ...overrides,
  }
}

export function loadedSchema(
  groups: ReadonlyArray<{ readonly type?: BoardEntityType; readonly fields: BoardEntityField[] }>,
  storagePresent = true
): BoardEntitySchemaRead {
  return boardEntitySchemaReadLoaded({
    storage_present: storagePresent,
    mode: 'read_only',
    board_id: FIXTURE_BOARD_ID,
    entity_types: groups.map((group) => {
      const type = group.type ?? entityType()
      return {
        entity_type: type,
        fields: group.fields,
        disclosure: {
          entity_type_key: type.key,
          resolved: true,
          adapter_table_present: type.backing_type === 'native_table' ? true : null,
          retired_field_keys: [],
          unavailable_reason: null,
        },
      }
    }),
  })
}
