import { z } from 'zod'
import { BoardQueryCellTokenSchema } from './entity-read'

export const BoardMembershipModeSchema = z.enum(['legacy', 'dual_write', 'membership'])
export const BoardMembershipEffectSchema = z.enum(['include', 'exclude'])
export const BoardMembershipResolvedEffectSchema = z.enum(['include', 'exclude', 'none'])
export const BoardMembershipOriginKindSchema = z.enum(['legacy_primary', 'explicit', 'scope'])
export const BoardMembershipWinningOriginKindSchema = z.enum([
  'pinned',
  'legacy_primary',
  'explicit',
  'scope',
])

export const BoardMembershipOriginSchema = z
  .object({
    id: z.string().uuid(),
    origin_kind: BoardMembershipOriginKindSchema,
    effect: BoardMembershipEffectSchema,
    origin_key: z.string().min(1),
    board_scope_id: z.string().uuid().nullable(),
    created_by: z.string().uuid().nullable(),
  })
  .strict()

export const BoardMembershipSummarySchema = z
  .object({
    id: z.string().uuid(),
    board_id: z.string().uuid(),
    object_ref_id: z.string().uuid(),
    is_active: z.boolean(),
    resolved_effect: BoardMembershipResolvedEffectSchema,
    winning_origin_kind: BoardMembershipWinningOriginKindSchema.nullable(),
    version: z.string().regex(/^\d+$/),
    board: z
      .object({
        id: z.string().uuid(),
        name: z.string(),
        archived_at: z.string().datetime().nullable(),
      })
      .strict(),
    origins: z.array(BoardMembershipOriginSchema),
  })
  .strict()

export const TaskBoardsResponseSchema = z
  .object({
    task_id: z.string().uuid(),
    primary_board_id: z.string().uuid().nullable(),
    memberships: z.array(BoardMembershipSummarySchema),
  })
  .strict()

export const ExplicitBoardMembershipMutationResponseSchema = z
  .object({
    membership: BoardMembershipSummarySchema.nullable(),
    changed: z.boolean(),
  })
  .strict()

export const ExplicitBoardMembershipInputSchema = z
  .object({ effect: BoardMembershipEffectSchema })
  .strict()

export const BoardMembershipListResponseSchema = z
  .object({
    items: z.array(BoardMembershipSummarySchema),
    next_cursor: z.string().nullable(),
  })
  .strict()

export const BoardSystemViewSchema = z
  .object({
    id: z.string().uuid(),
    board_id: z.string().uuid(),
    key: z.literal('legacy-kanban'),
    name: z.string(),
    view_type: z.literal('kanban'),
    is_system: z.boolean(),
    version: z.string().regex(/^\d+$/),
  })
  .strict()

export const BoardViewPositionSchema = z
  .object({
    membership_id: z.string().uuid(),
    group_key: z.string(),
    position: z.number().int().nonnegative(),
    version: z.string().regex(/^\d+$/),
  })
  .strict()

export const BoardViewPositionsResponseSchema = z
  .object({
    items: z.array(BoardViewPositionSchema),
    order_version: z.string().regex(/^\d+$/),
  })
  .strict()

export const ReplaceBoardViewPositionsInputSchema = z
  .object({
    group_key: z.string(),
    membership_ids: z.array(z.string().uuid()).max(5_000),
    expected_order_version: z.string().regex(/^\d+$/),
  })
  .strict()

/**
 * BRD-M07 anchor-based move of one Board card (`POST /api/boards/:boardId/views/:viewId/moves`).
 *
 * `target_group_key` is `<field_key>:<value>` of the addressed view's grouping (the legacy Task
 * Kanban groups by `status:<task status>`). `before_membership_id` is the card the moved card lands
 * directly before; `after_membership_id` the card it lands directly after; both null appends to
 * the end of the group. `expected_object_version` is the membership version; for the legacy view
 * `expected_order_version` is the view's position `order_version`, for a saved view its revision.
 * Saved custom views are query-sorted: they accept only cross-group moves with both anchors null.
 * `expected_source_group_key` is the group the client saw the card in; if the card has left it the
 * move answers 409 `OBJECT_VERSION_CONFLICT` with `current_group_key` in the error body.
 * CoreEngine persists failures under the idempotency key: mint a new key after any 5xx or
 * retryable error (`BOARD_MOVE_RETRY`).
 */
export const MoveBoardItemInputSchema = z
  .object({
    membership_id: z.string().uuid(),
    expected_source_group_key: z.string().min(3).max(400),
    target_group_key: z.string().min(3).max(400),
    before_membership_id: z.string().uuid().nullable(),
    after_membership_id: z.string().uuid().nullable(),
    expected_object_version: z.string().regex(/^\d+$/),
    expected_order_version: z.string().regex(/^\d+$/),
    /** Required for a custom select move; absent for native Task moves. Null means observed empty. */
    expected_cell_token: BoardQueryCellTokenSchema.nullable().optional(),
    /** Named Task status within the legacy target group. */
    target_status_id: z.string().uuid().optional(),
    waiting_reason: z.string().nullable().optional(),
    idempotency_key: z.string().trim().min(8).max(200),
  })
  .strict()

export const BOARD_ITEM_MOVE_VIEW_KINDS_V1 = ['legacy_manual', 'saved_sorted'] as const

export const MoveBoardItemResponseSchema = z
  .object({
    membership_id: z.string().uuid(),
    board_id: z.string().uuid(),
    view_id: z.string().uuid(),
    view_kind: z.enum(BOARD_ITEM_MOVE_VIEW_KINDS_V1),
    previous_group_key: z.string(),
    group_key: z.string(),
    position: z.number().int().nonnegative().nullable(),
    object_version: z.string().regex(/^\d+$/),
    order_version: z.string().regex(/^\d+$/),
    changed: z.boolean(),
  })
  .strict()

/** Capability refusals; each is answered as HTTP 422 with code `BOARD_MOVE_DENIED_<REASON>`. */
export const BOARD_ITEM_MOVE_DENIAL_REASONS_V1 = [
  'sorted_view',
  'view_not_grouped',
  'readonly_group_field',
  'multivalue_group_field',
  'grouped_field_cas_unavailable',
] as const

/** Every stable error code the move route answers with, besides the generic auth/validation ones. */
export const BOARD_ITEM_MOVE_ERROR_CODES_V1 = [
  'NOT_FOUND',
  'FEATURE_DISABLED',
  'BOARD_ARCHIVED',
  'BOARD_VIEW_ARCHIVED',
  'ORDER_VERSION_CONFLICT',
  'OBJECT_VERSION_CONFLICT',
  'BOARD_MOVE_SELF_ANCHOR',
  'BOARD_MOVE_ANCHOR_NOT_FOUND',
  'BOARD_MOVE_ANCHOR_CONFLICT',
  'BOARD_MOVE_INVALID_GROUP',
  'BOARD_GROUP_TOO_LARGE',
  'BOARD_MOVE_RETRY',
  'TASK_CLOSE_NOT_READY',
  'IDEMPOTENCY_IN_PROGRESS',
  'IDEMPOTENCY_KEY_REUSED',
  'POLICY_VIOLATION',
  'BOARD_MOVE_DENIED_SORTED_VIEW',
  'BOARD_MOVE_DENIED_VIEW_NOT_GROUPED',
  'BOARD_MOVE_DENIED_READONLY_GROUP_FIELD',
  'BOARD_MOVE_DENIED_MULTIVALUE_GROUP_FIELD',
  'BOARD_MOVE_DENIED_GROUPED_FIELD_CAS_UNAVAILABLE',
] as const

export type BoardMembershipMode = z.infer<typeof BoardMembershipModeSchema>
export type BoardMembershipEffect = z.infer<typeof BoardMembershipEffectSchema>
export type BoardMembershipResolvedEffect = z.infer<typeof BoardMembershipResolvedEffectSchema>
export type BoardMembershipOriginKind = z.infer<typeof BoardMembershipOriginKindSchema>
export type BoardMembershipWinningOriginKind = z.infer<
  typeof BoardMembershipWinningOriginKindSchema
>
export type BoardMembershipOrigin = z.infer<typeof BoardMembershipOriginSchema>
export type BoardMembershipSummary = z.infer<typeof BoardMembershipSummarySchema>
export type TaskBoardsResponse = z.infer<typeof TaskBoardsResponseSchema>
export type ExplicitBoardMembershipMutationResponse = z.infer<
  typeof ExplicitBoardMembershipMutationResponseSchema
>
export type ExplicitBoardMembershipInput = z.infer<typeof ExplicitBoardMembershipInputSchema>
export type BoardMembershipListResponse = z.infer<typeof BoardMembershipListResponseSchema>
export type BoardSystemView = z.infer<typeof BoardSystemViewSchema>
export type BoardViewPosition = z.infer<typeof BoardViewPositionSchema>
export type BoardViewPositionsResponse = z.infer<typeof BoardViewPositionsResponseSchema>
export type ReplaceBoardViewPositionsInput = z.infer<typeof ReplaceBoardViewPositionsInputSchema>
export type MoveBoardItemInput = z.infer<typeof MoveBoardItemInputSchema>
export type MoveBoardItemResponse = z.infer<typeof MoveBoardItemResponseSchema>
export type BoardItemMoveViewKind = (typeof BOARD_ITEM_MOVE_VIEW_KINDS_V1)[number]
export type BoardItemMoveDenialReason = (typeof BOARD_ITEM_MOVE_DENIAL_REASONS_V1)[number]
export type BoardItemMoveErrorCode = (typeof BOARD_ITEM_MOVE_ERROR_CODES_V1)[number]
