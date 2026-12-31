import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  clearExplicitTaskBoardMembership,
  getTaskBoardMemberships,
  setExplicitTaskBoardMembership,
  TaskBoardMembershipApiError,
} from './task-board-memberships'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({
    Authorization: 'Bearer test-token',
    'Content-Type': 'application/json',
  })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

function membership(version: string | number = 7) {
  return {
    id: 'membership-1',
    board_id: 'board-2',
    object_ref_id: 'object-ref-1',
    is_active: true,
    resolved_effect: 'include' as const,
    winning_origin_kind: 'explicit' as const,
    version,
    board: {
      id: 'board-2',
      name: 'Delivery',
      archived_at: null,
    },
    origins: [
      {
        id: 'origin-1',
        origin_kind: 'explicit' as const,
        effect: 'include' as const,
        origin_key: 'explicit',
        board_scope_id: null,
        created_by: 'user-1',
      },
    ],
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

describe('Task Board membership API client', () => {
  const fetchMock = vi.fn()

  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  it('loads the Task membership projection and normalizes numeric versions', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        task_id: 'task-1',
        primary_board_id: 'board-1',
        memberships: [membership(7)],
      })
    )

    const response = await getTaskBoardMemberships('task-1')

    expect(response.memberships[0].version).toBe('7')
    expect(fetchMock).toHaveBeenCalledWith(
      'http://core.test/api/tasks/task-1/boards',
      expect.objectContaining({
        cache: 'no-store',
        headers: expect.objectContaining({ Authorization: 'Bearer test-token' }),
      })
    )
  })

  it('writes and clears explicit origins through the planned routes', async () => {
    fetchMock
      .mockResolvedValueOnce(jsonResponse({ membership: membership(8), changed: true }))
      .mockResolvedValueOnce(jsonResponse({ membership: membership('9'), changed: true }))

    const added = await setExplicitTaskBoardMembership('task-1', 'board-2', 'exclude')
    const cleared = await clearExplicitTaskBoardMembership('task-1', 'board-2')

    expect(added.membership?.version).toBe('8')
    expect(cleared.membership?.version).toBe('9')
    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      'http://core.test/api/tasks/task-1/boards/board-2/explicit',
      expect.objectContaining({ method: 'PUT', body: JSON.stringify({ effect: 'exclude' }) })
    )
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      'http://core.test/api/tasks/task-1/boards/board-2/explicit',
      expect.objectContaining({
        method: 'DELETE',
        headers: { Authorization: 'Bearer test-token' },
      })
    )
  })

  it('preserves structured server codes for feature and precedence handling', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(
        {
          error: {
            message: 'The primary Board cannot be overridden.',
            code: 'PRIMARY_BOARD_PRECEDENCE',
          },
        },
        409
      )
    )

    const error = await getTaskBoardMemberships('task-1').catch((caught) => caught)

    expect(error).toBeInstanceOf(TaskBoardMembershipApiError)
    expect(error).toMatchObject({
      status: 409,
      code: 'PRIMARY_BOARD_PRECEDENCE',
      message: 'The primary Board cannot be overridden.',
    })
  })
})
