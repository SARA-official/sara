import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BoardCellWriteApiRequestError,
  type BoardCellWriteRequest,
  classifyBoardCellWriteFailure,
  writeBoardCell,
  writeBoardCellBatch,
} from './board-cell-write'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

const BOARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MEMBERSHIP = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const FIELD = '11111111-1111-4111-8111-111111111111'
const VALUE = 'eeeeeeee-0000-4000-8000-000000000001'

const REQUEST: BoardCellWriteRequest = {
  field: { scope: 'object', field_id: FIELD },
  expected: { value_id: VALUE, value_revision: '5' },
  value: { text: 'Shipped' },
}

const STATE = {
  token: { value_id: VALUE, value_revision: '6' },
  value: { text: 'Shipped' },
  option_keys: [],
  updated_at: '2026-09-25T10:00:00.000Z',
}

const RESULT = {
  board_id: BOARD,
  board_membership_id: MEMBERSHIP,
  object_ref_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  field: { scope: 'object', field_id: FIELD },
  field_key: 'summary',
  field_type: 'text',
  outcome: 'set',
  cell: STATE,
  mode: 'schema',
  token: STATE.token,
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

async function captureFailure(promise: Promise<unknown>): Promise<BoardCellWriteApiRequestError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BoardCellWriteApiRequestError)
    return error as BoardCellWriteApiRequestError
  }
  throw new Error('expected the write to fail')
}

describe('writeBoardCell', () => {
  it('PUTs the body unchanged to the membership cell route and returns the result', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(RESULT))
    await expect(writeBoardCell(BOARD, MEMBERSHIP, REQUEST)).resolves.toEqual(RESULT)
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${BOARD}/memberships/${MEMBERSHIP}/cell`)
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(String(init?.body))).toEqual(REQUEST)
  })

  it('sends a null token for an observed empty cell and a null value to clear', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ...RESULT, outcome: 'cleared', cell: null, token: null })
    )
    await writeBoardCell(BOARD, MEMBERSHIP, { ...REQUEST, expected: null, value: null })
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({
      expected: null,
      value: null,
    })
  })

  it('carries current on a 409 BOARD_VALUE_CONFLICT', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        { error: { message: 'changed', code: 'BOARD_VALUE_CONFLICT' }, current: STATE },
        409
      )
    )
    const error = await captureFailure(writeBoardCell(BOARD, MEMBERSHIP, REQUEST))
    expect(error).toMatchObject({ kind: 'conflict', status: 409, current: STATE })
  })

  it('types network failures and bodies outside the contract', async () => {
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect((await captureFailure(writeBoardCell(BOARD, MEMBERSHIP, REQUEST))).kind).toBe('network')
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ ...RESULT, token: { value_id: VALUE, value_revision: 6 } })
    )
    expect((await captureFailure(writeBoardCell(BOARD, MEMBERSHIP, REQUEST))).kind).toBe(
      'contract_invalid'
    )
  })
})

describe('writeBoardCellBatch', () => {
  it('sends both CAS writes in one request to the existing cell-write route', async () => {
    const changes = [
      REQUEST,
      {
        ...REQUEST,
        field: { scope: 'object' as const, field_id: '22222222-2222-4222-8222-222222222222' },
      },
    ] as const
    fetchMock.mockResolvedValueOnce(jsonResponse({ cells: [RESULT, RESULT] }))
    await expect(writeBoardCellBatch(BOARD, MEMBERSHIP, changes)).resolves.toEqual([RESULT, RESULT])
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${BOARD}/memberships/${MEMBERSHIP}/cell`)
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(String(init?.body))).toEqual({ changes })
  })

  it('rejects a response that does not contain exactly two write results', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ cells: [RESULT] }))
    const error = await captureFailure(writeBoardCellBatch(BOARD, MEMBERSHIP, [REQUEST, REQUEST]))
    expect(error.kind).toBe('contract_invalid')
  })
})

describe('classifyBoardCellWriteFailure', () => {
  it.each([
    [409, 'BOARD_VALUE_CONFLICT', 'conflict'],
    [401, 'UNAUTHORIZED', 'unauthenticated'],
    [403, 'BOARD_FIELD_NOT_WRITABLE', 'forbidden'],
    [403, 'POLICY_VIOLATION', 'forbidden'],
    [404, 'NOT_FOUND', 'not_found'],
    [503, 'VALUE_REVISION_STORAGE_ABSENT', 'unavailable'],
    [503, 'FEATURE_DISABLED', 'unavailable'],
    [400, 'BOARD_VALUE_RULE_VIOLATION', 'invalid'],
    [400, 'VALIDATION_ERROR', 'invalid'],
    [500, 'BOARD_MUTATION_ERROR', 'server'],
  ] as const)('%i %s is %s', (status, code, kind) => {
    expect(classifyBoardCellWriteFailure(status, code)).toBe(kind)
  })
})
