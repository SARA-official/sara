/**
 * BRD4 Query Engine (Phase 4) — the web transport for `POST /api/boards/:boardId/query`.
 *
 * This module's only export is a function that takes a `BoardQuery` (Phase 1's AST) and returns
 * the `BoardQueryResultRead` envelope Core's route already builds
 * (`packages/contracts/src/boards/entity-read.ts`, Phase 4's `board_query` subject). There is no
 * second query-building vocabulary here — a caller builds a `BoardQuery`/`BoardQueryFilter`/
 * `BoardQuerySort` object and this module serialises exactly that, nothing hand-built from strings.
 */

import {
  BoardQueryResultReadSchema,
  type BoardQuery,
  type BoardQueryResultRead,
} from '@sara/contracts'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * A failed `/query` request — either a transport failure or a `BoardQueryCompileError` the route
 * turned into a typed HTTP error (see `boards.ts`'s `boardQueryCompileErrorStatus`). Mirrors
 * `TaskApiRequestError` (`./tasks.ts`) deliberately: two transports that report a failure
 * differently produce two error vocabularies on the surface.
 */
export class BoardQueryApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    /** The parsed response body — `{ error: { message, code, subject } }` for a compile refusal. */
    readonly payload: unknown,
    readonly code: string | null = null
  ) {
    super(message)
    this.name = 'BoardQueryApiRequestError'
  }
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function errorMessage(payload: unknown, fallback: string): string {
  const message =
    payload !== null && typeof payload === 'object' && 'error' in payload
      ? (payload as { error?: { message?: unknown } }).error?.message
      : undefined
  return typeof message === 'string' && message.length > 0 ? message : fallback
}

function errorCode(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object' || !('error' in payload)) return null
  const code = (payload as { error?: { code?: unknown } }).error?.code
  return typeof code === 'string' ? code : null
}

export interface RunBoardQueryRequest {
  readonly query: BoardQuery
  readonly limit?: number
  readonly cursor?: string | null
  /** One lane of `query.grouping` (its `__group_key`; `null` = the empty lane), paged on its own. */
  readonly group?: { readonly key: string | null }
}

/**
 * Execute one `BoardQuery` page against a Board and return the disclosure envelope unchanged.
 *
 * Throws `BoardQueryApiRequestError` on any non-2xx response — a `BoardQueryCompileError` the route
 * mapped to `400`/`422` included. A `200` is never an error even when the flag is `legacy` or BRD3
 * storage is absent: those are `read_state`/`storage_state` values on the returned envelope, the
 * same disclosure-honest contract every other `/api/boards` read already answers.
 */
export async function runBoardQuery(
  boardId: string,
  request: RunBoardQueryRequest
): Promise<BoardQueryResultRead> {
  const response = await fetch(`${getApiBaseUrl()}/api/boards/${boardId}/query`, {
    method: 'POST',
    headers: { ...(await getAuthHeaders()), 'Content-Type': 'application/json' },
    body: JSON.stringify(request),
    cache: 'no-store',
  })

  const payload = await readJsonBody(response)

  if (!response.ok) {
    throw new BoardQueryApiRequestError(
      errorMessage(payload, `Board query request failed with status ${response.status}`),
      response.status,
      payload,
      errorCode(payload)
    )
  }

  const parsed = BoardQueryResultReadSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardQueryApiRequestError(
      'The Board query response did not match the canonical contract.',
      response.status,
      payload,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data as BoardQueryResultRead
}

/**
 * Exact number of records one Board shows, read from the canonical `count_all` metric over the
 * full authorized result (not from a page). Returns `null` when Core did not compute it, so a
 * caller never displays an invented number. Core scopes a query to a Board, so a count of a whole
 * entity type without a Board has no route.
 */
export async function readBoardRecordCount(
  entityTypeKey: string,
  boardId: string
): Promise<number | null> {
  const result = await runBoardQuery(boardId, {
    query: {
      scope: { entity_type_key: entityTypeKey, board_id: boardId },
      filter: null,
      sort: [],
      metrics: [{ key: 'total', operation: 'count_all', field: null, filter: null }],
    },
    limit: 1,
  })
  if (result.read_state !== 'loaded') return null
  const count = result.data.metrics?.global.population_count
  return count === undefined || count === null ? null : Number(count)
}
