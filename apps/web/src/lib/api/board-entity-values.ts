/**
 * BRD-M08 — the web transports for the two BRD3 value reads:
 * `GET /api/boards/objects/:objectRefId/values` (object-scope fields) and
 * `GET /api/boards/:boardId/memberships/:membershipId/values` (Board-local fields).
 *
 * Transport only, in the style of `./board-entity-schema.ts`: one fetch, one canonical-contract
 * `safeParse` of the `BoardEntityValuesRead` envelope, and a typed failure. Both routes answer
 * `200` in every reachable read state — `not_loaded` with `rollout_mode_disabled` while
 * `SARA_BOARD_ENTITY_SCHEMA_MODE` is `legacy` (every environment today), `storage_state: "absent"`,
 * or a disclosure that the subject was not found — so those are envelope values the caller
 * renders, never errors. Only a non-2xx response, a network failure or a body outside the contract
 * throws.
 */

import { BoardEntityValuesReadSchema, type BoardEntityValuesRead } from '@sara/contracts'

import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export type BoardEntityValuesFailureKind =
  | 'unauthorized'
  | 'forbidden'
  | 'invalid_request'
  | 'contract_invalid'
  | 'server'
  | 'network'

export class BoardEntityValuesApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardEntityValuesFailureKind,
    /** `0` for a network failure that never produced a response. */
    readonly status: number,
    readonly code: string | null = null
  ) {
    super(message)
    this.name = 'BoardEntityValuesApiRequestError'
  }
}

function failureKindForStatus(status: number): BoardEntityValuesFailureKind {
  if (status === 401) return 'unauthorized'
  if (status === 403) return 'forbidden'
  if (status === 400 || status === 404 || status === 422) return 'invalid_request'
  return 'server'
}

async function readJsonBody(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function errorCode(payload: unknown): string | null {
  if (payload === null || typeof payload !== 'object' || !('error' in payload)) return null
  const error = (payload as { error?: unknown }).error
  if (error === null || typeof error !== 'object') return null
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && code.length > 0 ? code : null
}

export interface ReadBoardEntityValuesOptions {
  readonly signal?: AbortSignal
}

export interface ReadBoardObjectValuesOptions extends ReadBoardEntityValuesOptions {
  /** Requests Board context; Core authorizes relation disclosure for the authenticated reader. */
  readonly boardId?: string
}

async function readValues(
  path: string,
  options: ReadBoardEntityValuesOptions
): Promise<BoardEntityValuesRead> {
  let response: Response
  try {
    response = await fetch(`${getApiBaseUrl()}${path}`, {
      method: 'GET',
      headers: await getAuthHeaders(),
      cache: 'no-store',
      signal: options.signal,
    })
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardEntityValuesApiRequestError(
      'The Board field data could not be reached.',
      'network',
      0,
      'NETWORK_ERROR'
    )
  }

  const payload = await readJsonBody(response)
  if (!response.ok) {
    throw new BoardEntityValuesApiRequestError(
      `Board field data request failed with status ${response.status}`,
      failureKindForStatus(response.status),
      response.status,
      errorCode(payload)
    )
  }

  const parsed = BoardEntityValuesReadSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardEntityValuesApiRequestError(
      'The Board field data response did not match the canonical contract.',
      'contract_invalid',
      response.status,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data as BoardEntityValuesRead
}

/** Object-scope values of one object reference. */
export function readBoardObjectValues(
  objectRefId: string,
  options: ReadBoardObjectValuesOptions = {}
): Promise<BoardEntityValuesRead> {
  const boardContext =
    options.boardId === undefined ? '' : `?board_id=${encodeURIComponent(options.boardId)}`
  return readValues(
    `/api/boards/objects/${encodeURIComponent(objectRefId)}/values${boardContext}`,
    options
  )
}

/** Board-local values of one Board membership. */
export function readBoardMembershipValues(
  boardId: string,
  membershipId: string,
  options: ReadBoardEntityValuesOptions = {}
): Promise<BoardEntityValuesRead> {
  return readValues(
    `/api/boards/${encodeURIComponent(boardId)}/memberships/${encodeURIComponent(membershipId)}/values`,
    options
  )
}
