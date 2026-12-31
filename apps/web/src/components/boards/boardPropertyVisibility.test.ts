import { describe, expect, it } from 'vitest'

import {
  boardPropertyOrderIds,
  boardPropertyOrderPatch,
  boardPropertyVisibilityKey,
  boardPropertyVisibilityPatch,
  hiddenBoardPropertyIds,
  orderedBoardPropertyIds,
} from '@/features/boards/boardPropertyVisibility'

const BOARD_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const BOARD_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

describe('Board property visibility', () => {
  it('scopes hidden field ids to one Board in the authenticated preference document', () => {
    const preferences = {
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: { hidden_field_ids: ['field-a'] },
        [boardPropertyVisibilityKey(BOARD_B)]: { hidden_field_ids: ['field-b'] },
      },
    }

    expect([...hiddenBoardPropertyIds(preferences, BOARD_A)]).toEqual(['field-a'])
    expect([...hiddenBoardPropertyIds(preferences, BOARD_B)]).toEqual(['field-b'])
    expect([...hiddenBoardPropertyIds(preferences, 'other')]).toEqual([])
  })

  it('writes only the selected Board key and preserves its other hidden fields', () => {
    const preferences = {
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: { hidden_field_ids: ['field-a'] },
      },
    }

    expect(boardPropertyVisibilityPatch(preferences, BOARD_A, 'field-b', false)).toEqual({
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: { hidden_field_ids: ['field-a', 'field-b'] },
      },
    })
    expect(boardPropertyVisibilityPatch(preferences, BOARD_A, 'field-a', true)).toEqual({
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: { hidden_field_ids: [] },
      },
    })
  })

  it('persists additive ordering beside visibility and keeps hidden rows in that order', () => {
    const preference = {
      hidden_field_ids: ['field-hidden'],
      ordered_field_ids: ['field-hidden', 'field-b', 'field-a'],
      appearance: { density: 'comfortable' },
    }
    const preferences = {
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: preference,
      },
    }

    expect(boardPropertyOrderIds(preferences, BOARD_A)).toEqual([
      'field-hidden',
      'field-b',
      'field-a',
    ])
    expect(
      orderedBoardPropertyIds(
        ['field-a', 'field-b', 'field-hidden', 'field-new'],
        preference.ordered_field_ids
      )
    ).toEqual(['field-hidden', 'field-b', 'field-a', 'field-new'])
    expect(boardPropertyVisibilityPatch(preferences, BOARD_A, 'field-c', false)).toEqual({
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: {
          ...preference,
          hidden_field_ids: ['field-c', 'field-hidden'],
        },
      },
    })
    expect(boardPropertyOrderPatch(preferences, BOARD_A, ['field-b', 'field-a'])).toEqual({
      additional_preferences: {
        [boardPropertyVisibilityKey(BOARD_A)]: {
          ...preference,
          ordered_field_ids: ['field-b', 'field-a', 'field-hidden'],
        },
      },
    })
  })
})
