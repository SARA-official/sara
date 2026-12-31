/**
 * BRD3 — the web transport for `GET /api/boards/:boardId/entity-schema`.
 *
 * Transport only, in the style of `./board-query.ts`: one fetch, one canonical-contract `safeParse`
 * of the `BoardEntitySchemaRead` envelope (`packages/contracts/src/boards/entity-read.ts`), and a
 * typed failure. Nothing here interprets the schema: field definitions come back exactly as the
 * server returns them, `{ scope, id }` included, and no portable field key is resolved in Web.
 *
 * The route answers `200` in every reachable read state — `not_loaded` with
 * `rollout_mode_disabled` while `SARA_BOARD_ENTITY_SCHEMA_MODE` is `legacy`, `storage_state:
 * "absent"` when BRD3 storage is missing — so those are envelope values the caller renders, never
 * errors. Only a non-2xx response, a network failure, or a body outside the contract throws.
 */

import { BoardEntitySchemaReadSchema, type BoardEntitySchemaRead } from '@sara/contracts'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

/**
 * Why a schema read failed, as a surface needs to tell it apart. `unauthorized` (401) and
 * `forbidden` (403) are the access states; `invalid_request` is a refused Board ID (400/404/422);
 * `contract_invalid` is a 2xx body the canonical schema rejected.
 */
export const BOARD_ENTITY_SCHEMA_FAILURE_KINDS = [
  'unauthorized',
  'forbidden',
  'invalid_request',
  'contract_invalid',
  'server',
  'network',
] as const
export type BoardEntitySchemaFailureKind = (typeof BOARD_ENTITY_SCHEMA_FAILURE_KINDS)[number]

export class BoardEntitySchemaApiRequestError extends Error {
  constructor(
    message: string,
    readonly kind: BoardEntitySchemaFailureKind,
    /** `0` for a network failure that never produced a response. */
    readonly status: number,
    /** The parsed response body, when there was one. */
    readonly payload: unknown,
    /** The server's machine code, or `CONTRACT_INVALID` / `NETWORK_ERROR` for client-side failures. */
    readonly code: string | null = null
  ) {
    super(message)
    this.name = 'BoardEntitySchemaApiRequestError'
  }
}

function failureKindForStatus(status: number): BoardEntitySchemaFailureKind {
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

function errorField(payload: unknown, field: 'message' | 'code'): string | null {
  if (payload === null || typeof payload !== 'object' || !('error' in payload)) return null
  const error = (payload as { error?: unknown }).error
  if (error === null || typeof error !== 'object') return null
  const value = (error as Record<string, unknown>)[field]
  return typeof value === 'string' && value.length > 0 ? value : null
}

export interface ReadBoardEntitySchemaOptions {
  readonly signal?: AbortSignal
}

/**
 * Read one Board's entity schema envelope and return it unchanged once it matches the contract.
 *
 * Throws `BoardEntitySchemaApiRequestError` on a non-2xx response, a network failure, or a
 * contract-invalid body. An abort is rethrown as the platform's `AbortError`, not wrapped, so a
 * caller that cancelled a stale read can ignore it.
 */
export async function readBoardEntitySchema(
  boardId: string,
  options: ReadBoardEntitySchemaOptions = {}
): Promise<BoardEntitySchemaRead> {
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/entity-schema`,
      {
        method: 'GET',
        headers: await getAuthHeaders(),
        cache: 'no-store',
        signal: options.signal,
      }
    )
  } catch (error) {
    if (options.signal?.aborted) throw error
    throw new BoardEntitySchemaApiRequestError(
      'The Board entity schema could not be reached.',
      'network',
      0,
      null,
      'NETWORK_ERROR'
    )
  }

  const payload = await readJsonBody(response)

  if (!response.ok) {
    throw new BoardEntitySchemaApiRequestError(
      errorField(payload, 'message') ??
        `Board entity schema request failed with status ${response.status}`,
      failureKindForStatus(response.status),
      response.status,
      payload,
      errorField(payload, 'code')
    )
  }

  const parsed = BoardEntitySchemaReadSchema.safeParse(payload)
  if (!parsed.success) {
    throw new BoardEntitySchemaApiRequestError(
      'The Board entity schema response did not match the canonical contract.',
      'contract_invalid',
      response.status,
      payload,
      'CONTRACT_INVALID'
    )
  }
  return parsed.data as BoardEntitySchemaRead
}
