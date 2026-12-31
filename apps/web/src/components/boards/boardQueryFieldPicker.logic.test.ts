import { describe, expect, it } from 'vitest'
import {
  BOARD_ENTITY_FIELD_TYPES_V1,
  BOARD_QUERY_FIELD_TYPES_V1,
  BOARD_QUERY_PROJECTION_MAX_FIELDS_V1,
  BoardQueryProjectionSchema,
} from '@sara/contracts'
import {
  boardQueryFieldGroups,
  isBoardProjectionFieldType,
  toggleBoardQueryFieldParam,
  withoutBoardLocalFieldParams,
} from '@/features/boards/boardQueryFieldPicker'
import {
  entityField,
  entityType,
  loadedSchema,
  NOTE_TYPE_ID,
} from './__tests__/entity-schema-fixture'

function uuid(n: number): string {
  return `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`
}

function schemaData(read: ReturnType<typeof loadedSchema>) {
  if (read.read_state !== 'loaded') throw new Error('fixture must be loaded')
  return read.data
}

describe('BOARD_QUERY_PROJECTION_MAX_FIELDS_V1', () => {
  it('is 50 and exactly the ceiling the canonical projection schema enforces', () => {
    expect(BOARD_QUERY_PROJECTION_MAX_FIELDS_V1).toBe(50)
    const fields = (count: number) =>
      Array.from({ length: count }, (_, index) => ({ scope: 'object', field_id: uuid(index + 1) }))
    expect(
      BoardQueryProjectionSchema.safeParse({
        row_mode: 'projected',
        fields: fields(BOARD_QUERY_PROJECTION_MAX_FIELDS_V1),
      }).success
    ).toBe(true)
    expect(
      BoardQueryProjectionSchema.safeParse({
        row_mode: 'projected',
        fields: fields(BOARD_QUERY_PROJECTION_MAX_FIELDS_V1 + 1),
      }).success
    ).toBe(false)
  })
})

describe('isBoardProjectionFieldType', () => {
  it('accepts computed projections while relation remains filter-only', () => {
    // The option types joined the contract query types in e52764229; relation joined them in
    // 42cbf16e9 as a filter-only type that Core's projection refuses (290876f4b).
    expect(BOARD_QUERY_FIELD_TYPES_V1).toEqual(
      expect.arrayContaining(['select', 'status', 'multi_select', 'relation'])
    )
    const accepted = BOARD_ENTITY_FIELD_TYPES_V1.filter(isBoardProjectionFieldType)
    expect([...accepted].sort()).toEqual(
      [
        ...BOARD_QUERY_FIELD_TYPES_V1.filter((fieldType) => fieldType !== 'relation'),
        'formula',
        'rollup',
      ].sort()
    )
    expect(isBoardProjectionFieldType('relation')).toBe(false)
    expect(isBoardProjectionFieldType('formula')).toBe(true)
    expect(isBoardProjectionFieldType('rollup')).toBe(true)
  })
})

describe('boardQueryFieldGroups', () => {
  it('lists every field with its runtime ref and the reason the projection would refuse it', () => {
    const data = schemaData(
      loadedSchema([
        {
          type: entityType({ id: NOTE_TYPE_ID, key: 'note', name_plural: 'Notes' }),
          fields: [entityField(uuid(9), 'Body', 'text', { entity_type_id: NOTE_TYPE_ID })],
        },
        {
          fields: [
            entityField(uuid(1), 'Title', 'text'),
            entityField(uuid(2), 'Stage', 'status'),
            entityField(uuid(3), 'Done', 'checkbox', { scope: 'board_membership' }),
            entityField(uuid(4), 'Old', 'text', { archived_at: '2026-09-01T00:00:00.000Z' }),
            entityField(uuid(5), 'Retired', 'text', { retired_in_schema_version: 2 }),
            entityField(uuid(6), 'Hidden', 'number', { readable: false }),
          ],
        },
      ])
    )

    const groups = boardQueryFieldGroups(data, 'task')

    expect(groups.map((group) => group.entityTypeKey)).toEqual(['task', 'note'])
    expect(
      groups[0].candidates.map((field) => [field.param, field.name, field.unavailable])
    ).toEqual([
      [`object:${uuid(1)}`, 'Title', null],
      [`object:${uuid(2)}`, 'Stage', null],
      [`board_membership:${uuid(3)}`, 'Done', null],
      [`object:${uuid(4)}`, 'Old', 'archived'],
      [`object:${uuid(5)}`, 'Retired', 'archived'],
      [`object:${uuid(6)}`, 'Hidden', 'unreadable'],
    ])
    expect(groups[1].candidates.map((field) => field.unavailable)).toEqual(['other_entity_type'])
  })
})

describe('toggleBoardQueryFieldParam', () => {
  it('appends in click order, removes in place, and refuses past the ceiling', () => {
    let selected: readonly string[] = []
    selected = toggleBoardQueryFieldParam(selected, 'object:b')
    selected = toggleBoardQueryFieldParam(selected, 'object:a')
    selected = toggleBoardQueryFieldParam(selected, 'object:c')
    expect(selected).toEqual(['object:b', 'object:a', 'object:c'])
    selected = toggleBoardQueryFieldParam(selected, 'object:a')
    expect(selected).toEqual(['object:b', 'object:c'])

    const full = ['object:1', 'object:2']
    expect(toggleBoardQueryFieldParam(full, 'object:3', 2)).toBe(full)
    expect(toggleBoardQueryFieldParam(full, 'object:1', 2)).toEqual(['object:2'])
  })
})

describe('withoutBoardLocalFieldParams', () => {
  it('drops only board_membership refs and keeps the order of the object refs', () => {
    expect(
      withoutBoardLocalFieldParams([
        `object:${uuid(1)}`,
        `board_membership:${uuid(2)}`,
        `object:${uuid(3)}`,
        `board_membership:${uuid(4)}`,
      ])
    ).toEqual([`object:${uuid(1)}`, `object:${uuid(3)}`])
  })
})
