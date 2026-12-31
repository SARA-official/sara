/**
 * BRD6 — the web transport for one inline Board cell write,
 * `PUT /api/boards/:boardId/memberships/:membershipId/cell`.
 *
 * Transport only: one request, the parsed result, or a typed `BoardCellWriteApiRequestError`. The
 * optimistic value, the conflict notice and the rollback belong to the table's edit controller.
 *
 * TODO(BRD6): the request and response are restated from `feat/boards-inline-edit` @ 4f57f7499
 * (`cellWriteBodySchema` in `routes/boards.ts`, `BoardCellWriteResult` / `BoardCellState` /
 * `BoardCellValueConflictError` in `EntityValueService.ts`). Switch to `@sara/contracts` exports
 * once that write path and this branch meet.
 */

import type { BoardEntityFieldType, BoardFieldScope, BoardFieldValueInput } from '@sara/contracts'

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/** The value row the client observed and its revision (a `BIGINT` as a decimal string). */
export interface BoardCellWriteToken {
  readonly value_id: string
  readonly value_revision: string
}

export interface BoardCellWriteRequest {
  readonly field: { readonly scope: BoardFieldScope; readonly field_id: string }
  /** The token the client observed; `null` says "I saw no value". There is no token-less write. */
  readonly expected: BoardCellWriteToken | null
  /** `null` clears the value. */
  readonly value: BoardFieldValueInput | null
}

/** One member of the atomic date-range write accepted by the same cell-write route. */
export type BoardCellWriteChange = BoardCellWriteRequest

/** What a cell holds now, with the token to write against next. */
export interface BoardCellWriteState {
  readonly token: BoardCellWriteToken
  readonly value: BoardFieldValueInput
  readonly option_keys: readonly string[]
  readonly updated_at: string | null
}

export interface BoardCellWriteResult {
  readonly board_id: string
  readonly board_membership_id: string
  readonly object_ref_id: string
  readonly field: { readonly scope: BoardFieldScope; readonly field_id: string }
  readonly field_key: string
  readonly field_type: BoardEntityFieldType
  readonly outcome: 'set' | 'cleared' | 'unchanged'
  /** The cell after the write; `null` when it now holds no value. */
  readonly cell: BoardCellWriteState | null
  /** The token to write against next; `null` for an empty cell. */
  readonly token: BoardCellWriteToken | null
}

export type BoardCellWriteFailureKind =
  /** 409 `BOARD_VALUE_CONFLICT` — someone else changed the cell; `current` says to what. */
  | 'conflict'
  /** 403 `BOARD_FIELD_NOT_WRITABLE` / `POLICY_VIOLATION`. */
  | 'forbidden'
  /** 401 — the session is gone; signing in again is the remedy, not a permission. */
  | 'unauthenticated'
  | 'not_found'
  /** 503 `VALUE_REVISION_STORAGE_ABSENT` / `FEATURE_DISABLED` or any 503. */
  | 'unavailable'
  /** 400 `BOARD_VALUE_RULE_VIOLATION` / `VALIDATION_ERROR`. */
  | 'invalid'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardCellWriteApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardCellWriteFailureKind,
    /** `0` when no HTTP answer arrived. */
    readonly status: number,
    readonly code: string | null,
    /**
     * Set only for `conflict`: the cell now, or `null` when it is empty now or the re-read could not
     * answer. Either way the write was refused.
     */
    readonly current: BoardCellWriteState | null
  ) {
    super(message)
    this.name = 'BoardCellWriteApiRequestError'
  }
}

export function classifyBoardCellWriteFailure(
  status: number,
  code: string | null
): BoardCellWriteFailureKind {
  if (status === 409 && code === 'BOARD_VALUE_CONFLICT') return 'conflict'
  if (status === 401) return 'unauthenticated'
  if (status === 403) return 'forbidden'
  if (status === 404) return 'not_found'
  if (status === 503) return 'unavailable'
  if (status === 400 || status === 422) return 'invalid'
  if (status >= 500) return 'server'
  return 'invalid'
}

const REVISION = /^[1-9][0-9]{0,17}$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isToken(value: unknown): value is BoardCellWriteToken {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.value_id === 'string' &&
    UUID.test(record.value_id) &&
    typeof record.value_revision === 'string' &&
    REVISION.test(record.value_revision)
  )
}

function isCellState(value: unknown): value is BoardCellWriteState {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    isToken(record.token) &&
    record.value !== null &&
    typeof record.value === 'object' &&
    Array.isArray(record.option_keys) &&
    (record.updated_at === null || typeof record.updated_at === 'string')
  )
}

function isWriteResult(value: unknown): value is BoardCellWriteResult {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  return (
    typeof record.board_membership_id === 'string' &&
    typeof record.object_ref_id === 'string' &&
    (record.outcome === 'set' || record.outcome === 'cleared' || record.outcome === 'unchanged') &&
    (record.cell === null || isCellState(record.cell)) &&
    (record.token === null || isToken(record.token))
  )
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

export interface WriteBoardCellOptions {
  readonly signal?: AbortSignal
}

async function sendBoardCellWrite(
  boardId: string,
  membershipId: string,
  body: unknown,
  options: WriteBoardCellOptions
): Promise<{ readonly response: Response; readonly payload: unknown }> {
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/memberships/${encodeURIComponent(membershipId)}/cell`,
      {
        method: 'PUT',
        headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        cache: 'no-store',
        ...(options.signal ? { signal: options.signal } : {}),
      }
    )
  } catch (error) {
    throw new BoardCellWriteApiRequestError(
      error instanceof Error ? error.message : 'The cell write could not be sent.',
      'network',
      0,
      null,
      null
    )
  }
  return { response, payload: await readJsonBody(response) }
}

function throwForWriteFailure(response: Response, payload: unknown): void {
  if (response.ok) return
  const error =
    payload !== null && typeof payload === 'object' && 'error' in payload
      ? (payload as { error?: { message?: unknown; code?: unknown } }).error
      : undefined
  const code = typeof error?.code === 'string' ? error.code : null
  const kind = classifyBoardCellWriteFailure(response.status, code)
  const current =
    kind === 'conflict' && payload !== null && typeof payload === 'object'
      ? (payload as { current?: unknown }).current
      : null
  throw new BoardCellWriteApiRequestError(
    typeof error?.message === 'string' && error.message
      ? error.message
      : `Cell write failed with status ${response.status}`,
    kind,
    response.status,
    code,
    isCellState(current) ? current : null
  )
}

export async function writeBoardCell(
  boardId: string,
  membershipId: string,
  request: BoardCellWriteRequest,
  options: WriteBoardCellOptions = {}
): Promise<BoardCellWriteResult> {
  const { response, payload } = await sendBoardCellWrite(boardId, membershipId, request, options)
  throwForWriteFailure(response, payload)

  if (!isWriteResult(payload)) {
    throw new BoardCellWriteApiRequestError(
      'The cell write response did not match the write contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID',
      null
    )
  }
  return payload
}

/** Atomically update both date cells through the existing cell-write route. */
export async function writeBoardCellBatch(
  boardId: string,
  membershipId: string,
  changes: readonly [BoardCellWriteChange, BoardCellWriteChange],
  options: WriteBoardCellOptions = {}
): Promise<readonly [BoardCellWriteResult, BoardCellWriteResult]> {
  const { response, payload } = await sendBoardCellWrite(
    boardId,
    membershipId,
    { changes },
    options
  )
  throwForWriteFailure(response, payload)

  if (
    payload === null ||
    typeof payload !== 'object' ||
    !('cells' in payload) ||
    !Array.isArray((payload as { cells?: unknown }).cells) ||
    (payload as { cells: unknown[] }).cells.length !== 2 ||
    !(payload as { cells: unknown[] }).cells.every(isWriteResult)
  ) {
    throw new BoardCellWriteApiRequestError(
      'The cell batch response did not match the write contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID',
      null
    )
  }
  return (payload as { cells: [BoardCellWriteResult, BoardCellWriteResult] }).cells
}
