import { describe, expect, it } from 'vitest'
import {
  BOARD_ITEM_MOVE_DENIAL_REASONS_V1,
  BOARD_ITEM_MOVE_ERROR_CODES_V1,
  BoardMembershipSummarySchema,
  MoveBoardItemInputSchema,
  MoveBoardItemResponseSchema,
  BoardViewPositionsResponseSchema,
  ReplaceBoardViewPositionsInputSchema,
} from './membership'

const id = (suffix: string) => `00000000-0000-4000-8000-${suffix.padStart(12, '0')}`

describe('Board membership wire contracts', () => {
  it.each(['include', 'exclude'] as const)(
    'preserves %s origins and lossless decimal versions',
    (effect) => {
      const version = '900719925474099312345'
      const parsed = BoardMembershipSummarySchema.parse({
        id: id('1'),
        board_id: id('2'),
        object_ref_id: id('3'),
        is_active: effect === 'include',
        resolved_effect: effect,
        winning_origin_kind: 'explicit',
        version,
        board: { id: id('2'), name: 'Board', archived_at: null },
        origins: [
          {
            id: id('4'),
            origin_kind: 'explicit',
            effect,
            origin_key: 'explicit',
            board_scope_id: null,
            created_by: id('5'),
          },
        ],
      })

      expect(parsed.version).toBe(version)
      expect(parsed.origins[0]?.effect).toBe(effect)
    }
  )

  it('treats optimistic versions as opaque decimal strings', () => {
    const version = '18446744073709551615'
    expect(
      ReplaceBoardViewPositionsInputSchema.parse({
        group_key: 'status:in_progress',
        membership_ids: [id('1')],
        expected_order_version: version,
      }).expected_order_version
    ).toBe(version)
    expect(
      BoardViewPositionsResponseSchema.parse({ items: [], order_version: version }).order_version
    ).toBe(version)
    expect(() =>
      ReplaceBoardViewPositionsInputSchema.parse({
        group_key: 'status:todo',
        membership_ids: [],
        expected_order_version: Number.MAX_SAFE_INTEGER + 1,
      })
    ).toThrow()
  })
})

describe('Board item move wire contract', () => {
  const move = {
    membership_id: id('10'),
    expected_source_group_key: 'status:todo',
    target_group_key: 'status:review',
    before_membership_id: id('11'),
    after_membership_id: null,
    expected_object_version: '900719925474099312345',
    expected_order_version: '7',
    idempotency_key: 'move-00000001',
  }

  it('accepts an anchored move and keeps decimal versions lossless', () => {
    const parsed = MoveBoardItemInputSchema.parse(move)
    expect(parsed.expected_object_version).toBe('900719925474099312345')
    expect(parsed.after_membership_id).toBeNull()
  })

  it('preserves an explicit observed-empty token for a custom select move', () => {
    expect(
      MoveBoardItemInputSchema.parse({
        ...move,
        expected_source_group_key: 'qa_status:',
        target_group_key: 'qa_status:blue',
        expected_cell_token: null,
      }).expected_cell_token
    ).toBeNull()
    expect(
      MoveBoardItemInputSchema.safeParse({
        ...move,
        expected_cell_token: { value_id: id('12'), value_revision: '3' },
      }).success
    ).toBe(true)
    expect(
      MoveBoardItemInputSchema.safeParse({
        ...move,
        expected_cell_token: { value_id: id('12'), value_revision: '0' },
      }).success
    ).toBe(false)
  })

  it('never accepts a column name, tenant or an omitted anchor', () => {
    expect(MoveBoardItemInputSchema.safeParse({ ...move, column: 'status' }).success).toBe(false)
    expect(MoveBoardItemInputSchema.safeParse({ ...move, tenant_id: id('1') }).success).toBe(false)
    const withoutAnchor: Record<string, unknown> = { ...move }
    delete withoutAnchor.before_membership_id
    const withoutSource: Record<string, unknown> = { ...move }
    delete withoutSource.expected_source_group_key
    expect(MoveBoardItemInputSchema.safeParse(withoutSource).success).toBe(false)
    expect(MoveBoardItemInputSchema.safeParse(withoutAnchor).success).toBe(false)
    expect(MoveBoardItemInputSchema.safeParse({ ...move, idempotency_key: 'short' }).success).toBe(
      false
    )
  })

  it('describes both view kinds, with no position for a sorted saved view', () => {
    const base = {
      membership_id: id('10'),
      board_id: id('2'),
      view_id: id('3'),
      previous_group_key: 'status:todo',
      group_key: 'status:review',
      object_version: '2',
      order_version: '8',
      changed: true,
    }
    expect(
      MoveBoardItemResponseSchema.parse({ ...base, view_kind: 'legacy_manual', position: 2048 })
        .position
    ).toBe(2048)
    expect(
      MoveBoardItemResponseSchema.parse({ ...base, view_kind: 'saved_sorted', position: null })
        .position
    ).toBeNull()
  })

  it('names one stable denial code per denial reason', () => {
    for (const reason of BOARD_ITEM_MOVE_DENIAL_REASONS_V1) {
      expect(BOARD_ITEM_MOVE_ERROR_CODES_V1).toContain(`BOARD_MOVE_DENIED_${reason.toUpperCase()}`)
    }
  })
})
