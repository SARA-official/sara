import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BoardEntityValuesApiRequestError,
  readBoardMembershipValues,
  readBoardObjectValues,
} from './board-entity-values'
import {
  MEMBERSHIP,
  OBJECT_REF,
  allObjectValues,
  notLoadedValues,
} from '@/components/boards/__tests__/record-detail-fixture'
import { FIXTURE_BOARD_ID } from '@/components/boards/__tests__/entity-schema-fixture'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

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

async function captureFailure(
  promise: Promise<unknown>
): Promise<BoardEntityValuesApiRequestError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BoardEntityValuesApiRequestError)
    return error as BoardEntityValuesApiRequestError
  }
  throw new Error('expected the read to fail')
}

describe('board entity value reads', () => {
  it('reads object values and returns the parsed envelope', async () => {
    const body = allObjectValues()
    fetchMock.mockResolvedValueOnce(jsonResponse(body))
    await expect(readBoardObjectValues(OBJECT_REF)).resolves.toEqual(body)
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `http://core.test/api/boards/objects/${OBJECT_REF}/values`
    )
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'GET' })
  })

  it('passes explicit Board context only on the existing object-values read', async () => {
    const body = allObjectValues()
    fetchMock.mockResolvedValueOnce(jsonResponse(body))
    await expect(readBoardObjectValues(OBJECT_REF, { boardId: FIXTURE_BOARD_ID })).resolves.toEqual(
      body
    )
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `http://core.test/api/boards/objects/${OBJECT_REF}/values?board_id=${FIXTURE_BOARD_ID}`
    )
    expect(fetchMock.mock.calls[0]![1]).toMatchObject({ method: 'GET' })
  })

  it('reads membership values and passes a not_loaded envelope through, not as an error', async () => {
    const body = notLoadedValues('board_membership')
    fetchMock.mockResolvedValueOnce(jsonResponse(body))
    await expect(readBoardMembershipValues(FIXTURE_BOARD_ID, MEMBERSHIP)).resolves.toEqual(body)
    expect(fetchMock.mock.calls[0]![0]).toBe(
      `http://core.test/api/boards/${FIXTURE_BOARD_ID}/memberships/${MEMBERSHIP}/values`
    )
  })

  it('refuses a body outside the contract and types HTTP and network failures', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ read_state: 'loaded' }))
    expect((await captureFailure(readBoardObjectValues(OBJECT_REF))).kind).toBe('contract_invalid')
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 'FORBIDDEN' } }, 403))
    expect(await captureFailure(readBoardObjectValues(OBJECT_REF))).toMatchObject({
      kind: 'forbidden',
      code: 'FORBIDDEN',
    })
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect((await captureFailure(readBoardObjectValues(OBJECT_REF))).kind).toBe('network')
  })
})
