/**
 * The list of the workspace's boards: small, tenant-scoped, and read by every board switcher. Apart
 * from `boards.ts` because that one brings the contract checks of board definitions with it.
 */

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export interface BoardDirectoryEntry {
  readonly createdAt?: string
  readonly updatedAt?: string
  readonly updatedBy?: string
  readonly archived?: boolean
  readonly readOnly?: boolean
  /** Native Task binding published by the canonical Board read. */
  readonly isTaskBoard?: boolean
  /** Canonical test marker published by Core for the Board name. */
  readonly isTest?: boolean
  readonly id: string
  readonly name: string
  /** Canonical primary type binding, when the list includes it. */
  readonly primaryEntityTypeId?: string | null
  /** Omitted when Core did not disclose a usable count. */
  readonly itemCount?: number
}

export type BoardListFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'not_found'
  | 'server'
  | 'network'
  | 'contract_invalid'

export class BoardListApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardListFailureKind,
    /** `0` when no HTTP response arrived. */
    readonly status: number
  ) {
    super(message)
    this.name = 'BoardListApiRequestError'
  }
}

export function failureKind(status: number): BoardListFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 404 || status === 400) return 'not_found'
  return 'server'
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseBoard(value: unknown): BoardDirectoryEntry & { archived: boolean } {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    !value.id ||
    typeof value.name !== 'string'
  ) {
    throw new BoardListApiRequestError(
      'The Board list response did not match the canonical contract.',
      'contract_invalid',
      200
    )
  }
  if (
    value.archived_at !== undefined &&
    value.archived_at !== null &&
    typeof value.archived_at !== 'string'
  ) {
    throw new BoardListApiRequestError(
      'The Board archive state did not match the canonical contract.',
      'contract_invalid',
      200
    )
  }
  if (
    value.primary_entity_type_id !== undefined &&
    value.primary_entity_type_id !== null &&
    typeof value.primary_entity_type_id !== 'string'
  ) {
    throw new BoardListApiRequestError(
      'The Board primary type did not match the canonical contract.',
      'contract_invalid',
      200
    )
  }

  if (value.is_task_board !== undefined && typeof value.is_task_board !== 'boolean') {
    throw new BoardListApiRequestError('Invalid Board type response.', 'contract_invalid', 200)
  }
  if (value.is_test !== undefined && typeof value.is_test !== 'boolean') {
    throw new BoardListApiRequestError(
      'Invalid Board test marker response.',
      'contract_invalid',
      200
    )
  }

  // Canonical Boards disclose object_count for both native Tasks and own record types.
  // An explicit unknown stays unknown; task_count is only the older response fallback.
  const publishedCount = value.object_count === undefined ? value.task_count : value.object_count
  const itemCount =
    typeof publishedCount === 'number' &&
    Number.isSafeInteger(publishedCount) &&
    publishedCount >= 0
      ? publishedCount
      : undefined

  return {
    id: value.id,
    name: value.name,
    ...(typeof value.is_task_board === 'boolean' ? { isTaskBoard: value.is_task_board } : {}),
    ...(typeof value.is_test === 'boolean' ? { isTest: value.is_test } : {}),
    ...(value.primary_entity_type_id !== undefined
      ? { primaryEntityTypeId: value.primary_entity_type_id as string | null }
      : {}),
    ...(itemCount !== undefined ? { itemCount } : {}),
    archived: typeof value.archived_at === 'string',
    ...(typeof value.created_at === 'string' ? { createdAt: value.created_at } : {}),
    ...(typeof value.updated_at === 'string' ? { updatedAt: value.updated_at } : {}),
    ...(typeof value.updated_by_name === 'string' ? { updatedBy: value.updated_by_name } : {}),
    ...(value.read_only === true || value.can_edit === false ? { readOnly: true } : {}),
  }
}

export interface ReadBoardsOptions {
  readonly directory?: boolean
  readonly signal?: AbortSignal
}

/** Read active Boards from Core's canonical, authenticated GET /api/boards endpoint. */
export async function readBoards(options: ReadBoardsOptions = {}): Promise<BoardDirectoryEntry[]> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}/api/boards${options.directory ? "?directory=true&include_archived=true" : ""}`, {
      method: 'GET',
      headers: await getAuthHeaders(),
      cache: 'no-store',
      ...(options.signal ? { signal: options.signal } : {}),
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardListApiRequestError(
      error instanceof Error ? error.message : 'The Board list could not be read.',
      'network',
      0
    )
  }

  if (!response.ok) {
    throw new BoardListApiRequestError(
      `Board list failed with status ${response.status}`,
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
  if (!Array.isArray(payload)) {
    throw new BoardListApiRequestError(
      'The Board list response was not an array.',
      'contract_invalid',
      response.status
    )
  }

  if (options.directory) return payload.map(parseBoard)
  return payload
    .map(parseBoard)
    .filter((board) => !board.archived)
    .map(({ archived: _archived, ...board }) => board)
}
