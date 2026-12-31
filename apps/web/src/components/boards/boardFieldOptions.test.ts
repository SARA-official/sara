import { describe, expect, it } from 'vitest'

import { boardFieldOptionCatalog, describeBoardOption } from '@/features/boards/boardFieldOptions'
import { entityField, loadedSchema } from './__tests__/entity-schema-fixture'

const STAGE = '88888888-8888-4888-8888-888888888888'

function option(key: string, label: string, sortOrder: number, archived = false) {
  return {
    id: `${sortOrder}8888888-8888-4888-8888-888888888888`.slice(0, 36),
    field_definition_id: STAGE,
    key,
    label,
    color: null,
    sort_order: sortOrder,
    is_default: false,
    archived_at: archived ? '2026-09-01T00:00:00.000Z' : null,
  }
}

describe('boardFieldOptionCatalog', () => {
  it('keys options by field id in schema order, archived included, with required fields', () => {
    const schema = loadedSchema([
      {
        fields: [
          entityField(STAGE, 'Stage', 'status', {
            is_required: true,
            options: [
              option('won', 'Won', 2),
              option('lead', 'Lead', 1),
              option('old', 'Old', 3, true),
            ],
          }),
        ],
      },
    ])
    if (schema.read_state !== 'loaded') throw new Error('fixture')
    const catalog = boardFieldOptionCatalog(schema.data)
    expect(catalog.options.get(STAGE)).toEqual([
      { key: 'lead', label: 'Lead', archived: false },
      { key: 'won', label: 'Won', archived: false },
      { key: 'old', label: 'Old', archived: true },
    ])
    expect(catalog.required.has(STAGE)).toBe(true)
  })

  it('lists an option field with no options (known, editable) but not other fields', () => {
    const TAGS = '99999999-9999-4999-8999-999999999999'
    const NOTE = '77777777-7777-4777-8777-777777777777'
    const schema = loadedSchema([
      {
        fields: [
          entityField(TAGS, 'Tags', 'multi_select', { options: [] }),
          entityField(NOTE, 'Note', 'text'),
        ],
      },
    ])
    if (schema.read_state !== 'loaded') throw new Error('fixture')
    const catalog = boardFieldOptionCatalog(schema.data)
    expect(catalog.options.get(TAGS)).toEqual([])
    expect(catalog.options.has(NOTE)).toBe(false)
  })

  it('describes live, archived and unknown keys, never as blank', () => {
    const options = [
      { key: 'lead', label: 'Lead', archived: false },
      { key: 'old', label: 'Old', archived: true },
    ]
    expect(describeBoardOption(options, 'lead')).toEqual({ state: 'live', label: 'Lead' })
    expect(describeBoardOption(options, 'old')).toEqual({ state: 'archived', label: 'Old' })
    expect(describeBoardOption(options, 'gone')).toEqual({ state: 'unknown', label: 'gone' })
    expect(describeBoardOption(undefined, 'gone')).toEqual({ state: 'unknown', label: 'gone' })
  })
})
