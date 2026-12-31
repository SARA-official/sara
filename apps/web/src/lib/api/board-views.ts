import {
  BoardViewReadSchema,
  BoardViewListEntrySchema,
  type BoardViewConfig,
  type BoardViewListEntry,
  type BoardViewRead,
  type BoardViewVisibility,
} from '@sara/contracts'
import { getApiBaseUrl } from '../api-config'
import { getAuthHeaders } from '../auth-utils'

export class BoardViewsApiRequestError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null
  ) {
    super(message)
    this.name = 'BoardViewsApiRequestError'
  }
}

async function request(
  boardId: string,
  path: string,
  method: string,
  body?: unknown,
  signal?: AbortSignal
): Promise<unknown> {
  let response: Response
  try {
    response = await fetch(
      `${getApiBaseUrl()}/api/boards/${encodeURIComponent(boardId)}/views${path}`,
      {
        method,
        headers: {
          ...(await getAuthHeaders()),
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal ? { signal } : {}),
        cache: 'no-store',
      }
    )
  } catch (error) {
    if (signal?.aborted) throw error
    throw new BoardViewsApiRequestError('The Board views request could not be sent.', 0, 'NETWORK')
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    payload = null
  }
  if (!response.ok) {
    const error =
      payload && typeof payload === 'object' && 'error' in payload
        ? (payload as { error?: { code?: unknown; message?: unknown } }).error
        : undefined
    throw new BoardViewsApiRequestError(
      typeof error?.message === 'string'
        ? error.message
        : `Board views request failed with status ${response.status}`,
      response.status,
      typeof error?.code === 'string' ? error.code : null
    )
  }
  return payload
}

function parseView(payload: unknown): BoardViewRead {
  const parsed = BoardViewReadSchema.safeParse(payload)
  if (!parsed.success)
    throw new BoardViewsApiRequestError(
      'The saved view response was invalid.',
      200,
      'CONTRACT_INVALID'
    )
  return parsed.data
}

export async function listBoardViews(
  boardId: string,
  signal?: AbortSignal
): Promise<BoardViewListEntry[]> {
  const payload = await request(boardId, '', 'GET', undefined, signal)
  if (!Array.isArray(payload))
    throw new BoardViewsApiRequestError('The saved view list was invalid.', 200, 'CONTRACT_INVALID')
  return payload.map((entry) => {
    const parsed = BoardViewListEntrySchema.safeParse(entry)
    if (!parsed.success)
      throw new BoardViewsApiRequestError(
        'The saved view list was invalid.',
        200,
        'CONTRACT_INVALID'
      )
    return parsed.data
  })
}

export async function createBoardView(
  boardId: string,
  visibility: BoardViewVisibility,
  config: BoardViewConfig
): Promise<BoardViewRead> {
  return parseView(await request(boardId, '', 'POST', { board_id: boardId, visibility, config }))
}

export async function saveBoardView(
  boardId: string,
  viewId: string,
  expectedVersion: string,
  config: BoardViewConfig
): Promise<BoardViewRead> {
  return parseView(
    await request(boardId, `/${encodeURIComponent(viewId)}`, 'PUT', {
      board_id: boardId,
      expected_version: expectedVersion,
      config,
    })
  )
}

export async function setDefaultBoardView(boardId: string, viewId: string): Promise<BoardViewRead> {
  return parseView(await request(boardId, `/${encodeURIComponent(viewId)}/default`, 'POST'))
}

/** Rename (null or empty clears the name) and/or change visibility; the name is trimmed by Core. */
export async function patchBoardView(
  boardId: string,
  viewId: string,
  expectedVersion: string,
  patch: { name?: string | null; visibility?: BoardViewVisibility }
): Promise<BoardViewRead> {
  return parseView(
    await request(boardId, `/${encodeURIComponent(viewId)}`, 'PATCH', {
      board_id: boardId,
      expected_version: expectedVersion,
      ...patch,
    })
  )
}

export async function archiveBoardView(
  boardId: string,
  viewId: string,
  expectedVersion: string
): Promise<void> {
  await request(
    boardId,
    `/${encodeURIComponent(viewId)}?expected_version=${encodeURIComponent(expectedVersion)}`,
    'DELETE'
  )
}
