import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BoardLegacyViewApiRequestError, readBoardLegacyKanbanView } from './board-legacy-view'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

const BOARD = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const VIEW = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  board_id: BOARD,
  key: 'legacy-kanban',
  name: 'Kanban',
  view_type: 'kanban',
  is_system: true,
  version: '12',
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

async function captureFailure(promise: Promise<unknown>): Promise<BoardLegacyViewApiRequestError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BoardLegacyViewApiRequestError)
    return error as BoardLegacyViewApiRequestError
  }
  throw new Error('expected the read to fail')
}

describe('readBoardLegacyKanbanView', () => {
  it('reads system_view from the canonical Board read, version included', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: BOARD, name: 'Ops', system_view: VIEW }))

    await expect(readBoardLegacyKanbanView(BOARD)).resolves.toEqual({
      state: 'available',
      view: VIEW,
    })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${BOARD}`)
    expect(init?.method).toBe('GET')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-token' })
  })

  it('answers absent, not an error, for a Board without a legacy view', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: BOARD, name: 'Ops' }))
    await expect(readBoardLegacyKanbanView(BOARD)).resolves.toEqual({ state: 'absent' })
  })

  it('refuses a system view outside the contract', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ id: BOARD, system_view: { ...VIEW, version: 12 } })
    )
    expect((await captureFailure(readBoardLegacyKanbanView(BOARD))).kind).toBe('contract_invalid')
  })

  it('types HTTP and network failures', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 'NOT_FOUND' } }, 404))
    expect((await captureFailure(readBoardLegacyKanbanView(BOARD))).kind).toBe('not_found')
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 403))
    expect((await captureFailure(readBoardLegacyKanbanView(BOARD))).kind).toBe('forbidden')
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 500))
    expect((await captureFailure(readBoardLegacyKanbanView(BOARD))).kind).toBe('server')
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await captureFailure(readBoardLegacyKanbanView(BOARD))).toMatchObject({
      kind: 'network',
      status: 0,
    })
  })
})
