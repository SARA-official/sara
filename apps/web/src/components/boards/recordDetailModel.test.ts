import { describe, expect, it } from 'vitest'

import { entityField } from './__tests__/entity-schema-fixture'
import { valuesRead } from './__tests__/record-detail-fixture'
import { recordDetailGroup } from '@/features/boards/recordDetailModel'

const RELATION_FIELD_ID = '44444444-4444-4444-8444-444444444444'

describe('record detail value projection', () => {
  it('keeps a present subject loaded when it has no value-carrying fields', () => {
    const base = valuesRead('board_membership', [])
    if (base.read_state !== 'loaded') throw new Error('Expected a loaded fixture')
    const read = {
      ...base,
      data: {
        ...base.data,
        disclosure: {
          ...base.data.disclosure,
          unavailable_reason: 'no_value_carrying_fields' as const,
        },
      },
    }
    const group = recordDetailGroup(
      'board_membership',
      [entityField(RELATION_FIELD_ID, 'Linked project', 'relation', { scope: 'board_membership' })],
      { status: 'read', read }
    )
    expect(group.state).toBe('loaded')
    expect(group.fields[0]?.state).toBe('loaded')
  })

  it('keeps a missing subject unavailable', () => {
    const read = valuesRead('board_membership', [], {
      subject_present: false,
      unavailable_reason: 'subject_not_found',
    })
    const group = recordDetailGroup(
      'board_membership',
      [entityField(RELATION_FIELD_ID, 'Linked project', 'relation', { scope: 'board_membership' })],
      { status: 'read', read }
    )
    expect(group.state).toBe('unavailable')
    expect(group.fields[0]?.state).toBe('unavailable')
  })
})
