import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BoardMoveApiRequestError,
  type BoardMoveRequest,
  classifyBoardMoveFailure,
  moveBoardItem,
} from './board-move'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

const BOARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const VIEW = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const MEMBERSHIP = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

const REQUEST: BoardMoveRequest = {
  membership_id: MEMBERSHIP,
  expected_source_group_key: 'status:todo',
  target_group_key: 'status:done',
  before_membership_id: null,
  after_membership_id: null,
  expected_object_version: '3',
  expected_order_version: '7',
  idempotency_key: 'board-move-key-0001',
}

const RESULT = {
  membership_id: MEMBERSHIP,
  board_id: BOARD,
  view_id: VIEW,
  view_kind: 'legacy_manual',
  previous_group_key: 'status:todo',
  group_key: 'status:done',
  position: 4,
  object_version: '4',
  order_version: '8',
  changed: true,
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function captureFailure(promise: Promise<unknown>): Promise<BoardMoveApiRequestError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BoardMoveApiRequestError)
    return error as BoardMoveApiRequestError
  }
  throw new Error('expected the move to fail')
}

function failWith(status: number, error: Record<string, unknown>) {
  fetchMock.mockResolvedValueOnce(jsonResponse({ error, trace_id: 'trace-1' }, status))
  return captureFailure(moveBoardItem(BOARD, VIEW, REQUEST))
}

describe('moveBoardItem', () => {
  it('posts the move body unchanged to the view moves route and parses the result', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(RESULT))

    await expect(moveBoardItem(BOARD, VIEW, REQUEST)).resolves.toEqual(RESULT)

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${BOARD}/views/${VIEW}/moves`)
    expect(init?.method).toBe('POST')
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    })
    expect(JSON.parse(String(init?.body))).toEqual(REQUEST)
  })

  it('carries current_group_key on a 409 OBJECT_VERSION_CONFLICT', async () => {
    const error = await failWith(409, {
      message: 'The card left its lane',
      code: 'OBJECT_VERSION_CONFLICT',
      current_group_key: 'status:review',
    })
    expect(error).toMatchObject({
      kind: 'object_version_conflict',
      status: 409,
      currentGroupKey: 'status:review',
      message: 'The card left its lane',
    })
    expect(error.spendsIdempotencyKey).toBe(true)
  })

  it('names the denial reason of a 422 BOARD_MOVE_DENIED_<REASON>', async () => {
    const error = await failWith(422, {
      message: 'Denied',
      code: 'BOARD_MOVE_DENIED_READONLY_GROUP_FIELD',
      reason: 'readonly_group_field',
    })
    expect(error).toMatchObject({ kind: 'denied', denialReason: 'readonly_group_field' })
  })

  it('classifies order conflicts, retries and 503', async () => {
    expect((await failWith(409, { code: 'ORDER_VERSION_CONFLICT' })).kind).toBe(
      'order_version_conflict'
    )
    const retry = await failWith(409, { code: 'BOARD_MOVE_RETRY' })
    expect(retry.kind).toBe('retry')
    expect(retry.spendsIdempotencyKey).toBe(true)
    const unavailable = await failWith(503, { code: 'SERVICE_UNAVAILABLE' })
    expect(unavailable.kind).toBe('unavailable')
    expect(unavailable.spendsIdempotencyKey).toBe(true)
  })

  it('keeps the idempotency key only when no answer arrived', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const error = await captureFailure(moveBoardItem(BOARD, VIEW, REQUEST))
    expect(error).toMatchObject({ kind: 'network', status: 0 })
    expect(error.spendsIdempotencyKey).toBe(false)
  })

  it('refuses a 2xx body that is not a move result', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ ...RESULT, object_version: 4 }))
    const error = await captureFailure(moveBoardItem(BOARD, VIEW, REQUEST))
    expect(error).toMatchObject({ kind: 'contract_invalid', code: 'CONTRACT_INVALID' })
  })
})

describe('classifyBoardMoveFailure', () => {
  it.each([
    [409, 'TASK_CLOSE_NOT_READY', 'close_not_ready'],
    [422, 'BOARD_MOVE_INVALID_GROUP', 'invalid_group'],
    [409, 'BOARD_GROUP_TOO_LARGE', 'group_too_large'],
    [409, 'BOARD_MOVE_ANCHOR_CONFLICT', 'anchor'],
    [404, 'BOARD_MOVE_ANCHOR_NOT_FOUND', 'anchor'],
    [409, 'IDEMPOTENCY_KEY_REUSED', 'idempotency'],
    [403, 'POLICY_VIOLATION', 'forbidden'],
    [404, 'NOT_FOUND', 'not_found'],
    [409, 'BOARD_VIEW_ARCHIVED', 'not_found'],
    [503, 'FEATURE_DISABLED', 'unavailable'],
    [500, 'BOARD_MUTATION_ERROR', 'server'],
    [400, 'VALIDATION_ERROR', 'rejected'],
    [422, 'BOARD_MOVE_DENIED_SOMETHING_NEW', 'rejected'],
  ] as const)('%i %s is %s', (status, code, kind) => {
    expect(classifyBoardMoveFailure(status, code)).toBe(kind)
  })
})
