/**
 * The read-model query string.
 *
 * `taskReadModelSearchParams` is not exported, so it is exercised the way the feature reaches it:
 * through `getTaskReadModel`, asserting the URL that leaves the client. The `task_ids` filter is
 * what makes this worth pinning — the drawer's by-id re-read is the only caller that sends it, the
 * route's schema is `.strict()` and refuses `task_ids=`, and the shape the client picks (one
 * comma-separated parameter out of the three the route accepts) is a decision nothing else records.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createTask, getTaskChildren, getTaskReadModel } from './tasks'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

const TASK_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const TASK_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const fetchMock = vi.fn()

/** The URL of the one request that was made, parsed. */
function requestedUrl(): URL {
  expect(fetchMock).toHaveBeenCalledTimes(1)
  return new URL(fetchMock.mock.calls[0][0] as string)
}

beforeEach(() => {
  fetchMock.mockReset()
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ items: [], page_info: { total: 0 } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
  )
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('the read-model request the client sends', () => {
  it('writes several ids as one comma-separated parameter', async () => {
    await getTaskReadModel({ task_ids: [TASK_A, TASK_B], page_size: 1 })

    const url = requestedUrl()
    expect(url.pathname).toBe('/api/tasks/read-model')
    /* Read back decoded: `URLSearchParams` percent-encodes the separator, and what the route
       splits on is the comma it receives after decoding, not the literal in the request line. */
    expect(url.searchParams.get('task_ids')).toBe(`${TASK_A},${TASK_B}`)
    expect(url.searchParams.get('page_size')).toBe('1')
  })

  it('narrows with the other filters rather than replacing them', async () => {
    await getTaskReadModel({ task_ids: [TASK_A], board_id: TASK_B, status: 'in_progress' })

    const url = requestedUrl()
    expect(url.searchParams.get('task_ids')).toBe(TASK_A)
    expect(url.searchParams.get('board_id')).toBe(TASK_B)
    expect(url.searchParams.get('status')).toBe('in_progress')
  })

  /**
   * An empty list is the case that would break silently.
   *
   * The route reads `task_ids=` as a request to narrow to nothing and answers 400 rather than
   * serving the whole scope. A client that wrote the empty parameter would turn a caller with
   * nothing to ask for into a failed request, so the parameter is omitted entirely.
   */
  it('omits the parameter for an empty list instead of sending one the route refuses', async () => {
    await getTaskReadModel({ task_ids: [], page: 2 })

    const url = requestedUrl()
    expect(url.searchParams.has('task_ids')).toBe(false)
    expect(url.searchParams.get('page')).toBe('2')
  })

  it('sends no query at all when nothing was asked for', async () => {
    await getTaskReadModel()

    expect(requestedUrl().search).toBe('')
  })
})

describe('the normal child Task transport', () => {
  it('reads children from the canonical Task relationship route', async () => {
    await getTaskChildren(TASK_A)

    const url = requestedUrl()
    expect(url.pathname).toBe(`/api/tasks/${TASK_A}/children`)
    expect(fetchMock.mock.calls[0][1]).toEqual({
      headers: { Authorization: 'Bearer test-token' },
    })
  })

  it('creates a child through the normal Task create route with parent_task_id', async () => {
    await createTask({ parent_task_id: TASK_A, title: 'Prepare the appendix' })

    const url = requestedUrl()
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(url.pathname).toBe('/api/tasks')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      parent_task_id: TASK_A,
      title: 'Prepare the appendix',
    })
  })

  it('publishes team-queue routing through the same Task create route without client provenance', async () => {
    await createTask({
      title: 'Prepare the research queue',
      ai_assignment_mode: 'team_queue',
      ai_routing_keys: ['research'],
    })

    const url = requestedUrl()
    const init = fetchMock.mock.calls[0][1] as RequestInit
    expect(url.pathname).toBe('/api/tasks')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      title: 'Prepare the research queue',
      ai_assignment_mode: 'team_queue',
      ai_routing_keys: ['research'],
    })
  })
})
