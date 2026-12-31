import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { BoardQueryApiRequestError, runBoardQuery } from '../board-query'

vi.mock('../../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({
    'Content-Type': 'application/json',
    Authorization: 'Bearer test-token',
  })),
}))

vi.mock('../../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText: status === 200 ? 'OK' : 'Bad Request',
    headers: { 'Content-Type': 'application/json' },
  })
}

const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const query = {
  scope: { entity_type_key: 'task', board_id: boardId },
  filter: null,
  sort: [],
}

function loadedEnvelope() {
  return {
    read_state: 'loaded',
    subject: 'board_query',
    storage_state: 'present',
    content_state: 'empty',
    mode: 'read_only',
    item_count: 0,
    unavailable: null,
    disclosure_lines: ['Board query result is empty: the storage exists.'],
    data: {
      storage_present: true,
      mode: 'read_only',
      entity_type_key: 'task',
      board_id: boardId,
      rows: [],
      has_more: false,
      next_cursor: null,
      page_size: 50,
    },
  }
}

describe('Board query API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('sends authenticated JSON and validates the canonical success envelope', async () => {
    const payload = loadedEnvelope()
    fetchMock.mockResolvedValueOnce(jsonResponse(payload))

    await expect(runBoardQuery(boardId, { query, limit: 50, cursor: null })).resolves.toEqual(
      payload
    )

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${boardId}/query`)
    expect(init.method).toBe('POST')
    expect(init.headers.Authorization).toBe('Bearer test-token')
    expect(init.body).toBe(JSON.stringify({ query, limit: 50, cursor: null }))
  })

  it('rejects a malformed successful payload as a typed contract error', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ read_state: 'loaded' }))

    const error = await runBoardQuery(boardId, { query }).catch((caught) => caught)

    expect(error).toBeInstanceOf(BoardQueryApiRequestError)
    expect(error.code).toBe('CONTRACT_INVALID')
    expect(error.status).toBe(200)
  })

  it.each([
    [400, 'invalid_cursor'],
    [409, 'QUERY_SNAPSHOT_STALE'],
    [503, 'BOARD_QUERY_UNAVAILABLE'],
  ])('preserves backend code and status for %s failures', async (status, code) => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({ error: { code, message: `failure: ${code}` } }, status)
    )

    const error = await runBoardQuery(boardId, { query }).catch((caught) => caught)

    expect(error).toBeInstanceOf(BoardQueryApiRequestError)
    expect(error.status).toBe(status)
    expect(error.code).toBe(code)
    expect(error.payload).toEqual({ error: { code, message: `failure: ${code}` } })
  })
})
