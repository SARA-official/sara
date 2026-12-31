/**
 * BRD-M07 — the web transport for `POST /api/boards/:boardId/views/:viewId/moves`.
 *
 * Transport only: it serialises one move command, sends it, and turns the answer into either the
 * parsed move result or a typed `BoardMoveApiRequestError`. Optimistic state, rollback and the
 * announcement belong to the Kanban controller, not here.
 *
 * TODO(BRD-M07): `MoveBoardItemInputSchema` / `MoveBoardItemResponseSchema` and
 * `BOARD_ITEM_MOVE_DENIAL_REASONS_V1` live on `feat/boards-kanban-move` (11ce58d7d), not on this
 * branch's base. The request/response types below restate that contract field for field; switch
 * them to the `@sara/contracts` exports once both branches have landed.
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/** Restates `MoveBoardItemInputSchema` (membership.ts on feat/boards-kanban-move). */
export interface BoardMoveRequest {
  readonly membership_id: string
  /** `<field_key>:<value>` of the group the client saw the card in. */
  readonly expected_source_group_key: string
  /** `<field_key>:<value>` of the target group. */
  readonly target_group_key: string
  /** The card the moved card lands directly before; both anchors null append to the group. */
  readonly before_membership_id: string | null
  readonly after_membership_id: string | null
  /** The membership version (`board_membership.version`). */
  readonly expected_object_version: string
  /** Legacy view: the positions `order_version`; saved view: its revision. */
  readonly expected_order_version: string
  /** Required for custom select moves; null is an observed empty cell, not an omitted token. */
  readonly expected_cell_token?: {
    readonly value_id: string
    readonly value_revision: string
  } | null
  /** New per attempt; a key that answered 5xx or `BOARD_MOVE_RETRY` must never be sent again. */
  readonly idempotency_key: string
}

export const BOARD_MOVE_VIEW_KINDS = ['legacy_manual', 'saved_sorted'] as const
export type BoardMoveViewKind = (typeof BOARD_MOVE_VIEW_KINDS)[number]

/** Restates `MoveBoardItemResponseSchema`. */
export interface BoardMoveResult {
  readonly membership_id: string
  readonly board_id: string
  readonly view_id: string
  readonly view_kind: BoardMoveViewKind
  readonly previous_group_key: string
  readonly group_key: string
  readonly position: number | null
  readonly object_version: string
  readonly order_version: string
  readonly changed: boolean
}

/** Restates `BOARD_ITEM_MOVE_DENIAL_REASONS_V1`; answered as 422 `BOARD_MOVE_DENIED_<REASON>`. */
export const BOARD_MOVE_DENIAL_REASONS = [
  'sorted_view',
  'view_not_grouped',
  'readonly_group_field',
  'multivalue_group_field',
  'grouped_field_cas_unavailable',
] as const
export type BoardMoveDenialReason = (typeof BOARD_MOVE_DENIAL_REASONS)[number]

/**
 * The failure classes a caller has to tell apart. Each maps to one rollback announcement; the
 * idempotency rule is attached to the class, not re-derived by the caller.
 */
export type BoardMoveFailureKind =
  /** 409 `OBJECT_VERSION_CONFLICT` — the card changed or left its lane; `currentGroupKey` says where. */
  | 'object_version_conflict'
  /** 409 `ORDER_VERSION_CONFLICT` — the lane order changed underneath the move. */
  | 'order_version_conflict'
  /** 409 `BOARD_MOVE_RETRY` — a lock conflict; retrying with a NEW key is safe. */
  | 'retry'
  /** 422 `BOARD_MOVE_DENIED_<REASON>` — a capability refusal; `denialReason` names it. */
  | 'denied'
  /** 409 `TASK_CLOSE_NOT_READY` — the Task cannot close yet. */
  | 'close_not_ready'
  /** `BOARD_MOVE_INVALID_GROUP` — the target group is not one of the view's groups (regrouped). */
  | 'invalid_group'
  /** `BOARD_GROUP_TOO_LARGE` — the target group is too large to re-position. */
  | 'group_too_large'
  /** 409/422 anchor refusals — a neighbour card moved or vanished. */
  | 'anchor'
  /** 409 `IDEMPOTENCY_IN_PROGRESS` / `IDEMPOTENCY_KEY_REUSED`. */
  | 'idempotency'
  /** 401/403/`POLICY_VIOLATION`. */
  | 'forbidden'
  /** 404 / archived Board or view. */
  | 'not_found'
  /** 400 or any other 4xx the controller cannot recover from. */
  | 'rejected'
  /** 503 — CoreEngine or the feature is unavailable right now. */
  | 'unavailable'
  /** Any other 5xx. */
  | 'server'
  /** No HTTP answer at all: the outcome is unknown. */
  | 'network'
  /** A 2xx whose body is not a move result. */
  | 'contract_invalid'

const ANCHOR_CODES = new Set([
  'BOARD_MOVE_SELF_ANCHOR',
  'BOARD_MOVE_ANCHOR_NOT_FOUND',
  'BOARD_MOVE_ANCHOR_CONFLICT',
])
const NOT_FOUND_CODES = new Set(['NOT_FOUND', 'BOARD_ARCHIVED', 'BOARD_VIEW_ARCHIVED'])
const DENIAL_PREFIX = 'BOARD_MOVE_DENIED_'

export class BoardMoveApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardMoveFailureKind,
    /** `0` when no HTTP answer arrived. */
    readonly status: number,
    readonly code: string | null,
    /** Set only for `kind === 'denied'`. */
    readonly denialReason: BoardMoveDenialReason | null,
    /** Set only when a 409 `OBJECT_VERSION_CONFLICT` names the card's current group. */
    readonly currentGroupKey: string | null,
    readonly payload: unknown
  ) {
    super(message)
    this.name = 'BoardMoveApiRequestError'
  }

  /**
   * CoreEngine persists failures under the idempotency key, so a key that answered 5xx or
   * `BOARD_MOVE_RETRY` is spent: the next attempt must mint a new one. A network failure is the
   * one case where the outcome is unknown and the same key is the safe replay.
   */
  get spendsIdempotencyKey(): boolean {
    return this.kind !== 'network'
  }
}

interface ErrorBody {
  readonly message: string | null
  readonly code: string | null
  readonly currentGroupKey: string | null
}

function readErrorBody(payload: unknown): ErrorBody {
  const error =
    payload !== null && typeof payload === 'object' && 'error' in payload
      ? (payload as { error?: unknown }).error
      : null
  if (error === null || typeof error !== 'object') {
    return { message: null, code: null, currentGroupKey: null }
  }
  const record = error as Record<string, unknown>
  return {
    message: typeof record.message === 'string' && record.message ? record.message : null,
    code: typeof record.code === 'string' ? record.code : null,
    currentGroupKey: typeof record.current_group_key === 'string' ? record.current_group_key : null,
  }
}

function denialReasonOf(code: string | null): BoardMoveDenialReason | null {
  if (code === null || !code.startsWith(DENIAL_PREFIX)) return null
  const reason = code.slice(DENIAL_PREFIX.length).toLowerCase()
  return (BOARD_MOVE_DENIAL_REASONS as readonly string[]).includes(reason)
    ? (reason as BoardMoveDenialReason)
    : null
}

/** Classify a non-2xx answer. Exported so the classification is testable without `fetch`. */
export function classifyBoardMoveFailure(
  status: number,
  code: string | null
): BoardMoveFailureKind {
  if (code === 'OBJECT_VERSION_CONFLICT') return 'object_version_conflict'
  if (code === 'ORDER_VERSION_CONFLICT') return 'order_version_conflict'
  if (code === 'BOARD_MOVE_RETRY') return 'retry'
  if (denialReasonOf(code) !== null) return 'denied'
  if (code === 'TASK_CLOSE_NOT_READY') return 'close_not_ready'
  if (code === 'BOARD_MOVE_INVALID_GROUP') return 'invalid_group'
  if (code === 'BOARD_GROUP_TOO_LARGE') return 'group_too_large'
  if (code !== null && ANCHOR_CODES.has(code)) return 'anchor'
  if (code === 'IDEMPOTENCY_IN_PROGRESS' || code === 'IDEMPOTENCY_KEY_REUSED') return 'idempotency'
  if (status === 401 || status === 403 || code === 'POLICY_VIOLATION') return 'forbidden'
  if (status === 404 || (code !== null && NOT_FOUND_CODES.has(code))) return 'not_found'
  if (status === 503 || code === 'FEATURE_DISABLED') return 'unavailable'
  if (status >= 500) return 'server'
  return 'rejected'
}

const DIGITS = /^\d+$/

function isMoveResult(value: unknown): value is BoardMoveResult {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const strings = ['membership_id', 'board_id', 'view_id', 'previous_group_key', 'group_key']
  return (
    strings.every((key) => typeof record[key] === 'string') &&
    (BOARD_MOVE_VIEW_KINDS as readonly unknown[]).includes(record.view_kind) &&
    (record.position === null ||
      (typeof record.position === 'number' &&
        Number.isInteger(record.position) &&
        record.position >= 0)) &&
    typeof record.object_version === 'string' &&
    DIGITS.test(record.object_version) &&
    typeof record.order_version === 'string' &&
    DIGITS.test(record.order_version) &&
    typeof record.changed === 'boolean'
  )
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

export interface MoveBoardItemOptions {
  readonly signal?: AbortSignal
}

/**
 * Send one move. Resolves with the parsed result; rejects only with `BoardMoveApiRequestError`.
 */
export async function moveBoardItem(
  boardId: string,
  viewId: string,
  request: BoardMoveRequest,
  options: MoveBoardItemOptions = {}
): Promise<BoardMoveResult> {
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/views/${encodeURIComponent(viewId)}/moves`,
      {
        method: 'POST',
        headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify(request),
        cache: 'no-store',
        ...(options.signal ? { signal: options.signal } : {}),
      }
    )
  } catch (error) {
    throw new BoardMoveApiRequestError(
      error instanceof Error ? error.message : 'The Board move request could not be sent.',
      'network',
      0,
      null,
      null,
      null,
      null
    )
  }

  const payload = await readJsonBody(response)

  if (!response.ok) {
    const body = readErrorBody(payload)
    const kind = classifyBoardMoveFailure(response.status, body.code)
    throw new BoardMoveApiRequestError(
      body.message ?? `Board move request failed with status ${response.status}`,
      kind,
      response.status,
      body.code,
      kind === 'denied' ? denialReasonOf(body.code) : null,
      kind === 'object_version_conflict' ? body.currentGroupKey : null,
      payload
    )
  }

  if (!isMoveResult(payload)) {
    throw new BoardMoveApiRequestError(
      'The Board move response did not match the move contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID',
      null,
      null,
      payload
    )
  }
  return payload
}
