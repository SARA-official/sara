/**
 * BRD-M07 — the web transport for the Board's legacy Task Kanban view, read from
 * `GET /api/boards/:boardId`.
 *
 * Transport only. The canonical Board read carries `system_view` — the Board's `board_view` row with
 * key `legacy-kanban` (`BoardMembershipService.getSystemView`) — when Board membership is active.
 * Its `version` is `board_view.version`, the same value `GET …/views/:viewId/positions` answers as
 * `order_version`, and it is what a legacy Kanban move sends as `expected_order_version`
 * (a query has no view context, so the order token comes from the view being
 * rendered). The legacy view groups by the native Task status (`status:<task status>`), which Core
 * fixes; nothing here infers a grouping from the Board.
 *
 * A Board without `system_view` (membership mode not active, or no legacy view row) is `absent`,
 * never an error. Only a non-2xx response, a network failure or a body outside the contract throws.
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Restates `BoardSystemViewSchema` (packages/contracts/src/boards/membership.ts).
 *
 * TODO(BRD-M07): `membership.ts` is not exported from the `@sara/contracts` index, so this shape is
 * restated and checked here; switch to the contract schema once the index exports it.
 */
export interface BoardSystemView {
  readonly id: string
  readonly board_id: string
  readonly key: 'legacy-kanban'
  readonly name: string
  readonly view_type: 'kanban'
  readonly is_system: boolean
  /** `board_view.version`, a decimal string. */
  readonly version: string
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function isBoardSystemView(value: unknown): value is BoardSystemView {
  if (value === null || typeof value !== 'object') return false
  const record = value as Record<string, unknown>
  const keys = ['id', 'board_id', 'key', 'name', 'view_type', 'is_system', 'version']
  return (
    Object.keys(record).every((key) => keys.includes(key)) &&
    typeof record.id === 'string' &&
    UUID.test(record.id) &&
    typeof record.board_id === 'string' &&
    UUID.test(record.board_id) &&
    record.key === 'legacy-kanban' &&
    typeof record.name === 'string' &&
    record.view_type === 'kanban' &&
    typeof record.is_system === 'boolean' &&
    typeof record.version === 'string' &&
    /^\d+$/.test(record.version)
  )
}

export type BoardLegacyViewRead =
  | { readonly state: 'available'; readonly view: BoardSystemView }
  | { readonly state: 'absent' }

export type BoardLegacyViewFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardLegacyViewApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardLegacyViewFailureKind,
    /** `0` when no HTTP answer arrived. */
    readonly status: number
  ) {
    super(message)
    this.name = 'BoardLegacyViewApiRequestError'
  }
}

function failureKind(status: number): BoardLegacyViewFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404 || status === 400) return 'not_found'
  return 'server'
}

export interface ReadBoardLegacyViewOptions {
  readonly signal?: AbortSignal
}

export async function readBoardLegacyKanbanView(
  boardId: string,
  options: ReadBoardLegacyViewOptions = {}
): Promise<BoardLegacyViewRead> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}`, {
      method: 'GET',
      headers: await getAuthHeaders(),
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardLegacyViewApiRequestError(
      error instanceof Error ? error.message : 'The Board could not be read.',
      'network',
      0
    )
  }

  if (!response.ok) {
    throw new BoardLegacyViewApiRequestError(
      `Board read failed with status ${response.status}`,
      failureKind(response.status),
      response.status
    )
  }

  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (payload === null || typeof payload !== 'object') {
    throw new BoardLegacyViewApiRequestError(
      'The Board response was not an object.',
      'contract_invalid',
      response.status
    )
  }
  const systemView = (payload as { system_view?: unknown }).system_view
  if (systemView === undefined || systemView === null) return { state: 'absent' }
  if (!isBoardSystemView(systemView)) {
    throw new BoardLegacyViewApiRequestError(
      'The Board system view did not match the canonical contract.',
      'contract_invalid',
      response.status
    )
  }
  return { state: 'available', view: systemView }
}
