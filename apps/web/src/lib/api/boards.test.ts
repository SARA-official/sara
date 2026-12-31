import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  BoardListApiRequestError,
  BoardCreateApiRequestError,
  BoardSettingsApiRequestError,
  archiveBoard,
  createBoard,
  readBoardScopeTargetOptions,
  readBoardSettings,
  readBoardPrimaryEntity,
  readBoardTypeChoices,
  readBoards,
  replaceBoardScopes,
  updateBoardSettings,
} from './boards'
import { entityType, loadedSchema } from '@/components/boards/__tests__/entity-schema-fixture'

vi.mock('../auth-utils', () => ({
  getAuthHeaders: vi.fn(async () => ({ Authorization: 'Bearer test-token' })),
}))

vi.mock('../api-config', () => ({
  getApiBaseUrl: () => 'http://core.test',
}))

const fetchMock = vi.fn<Parameters<typeof fetch>, ReturnType<typeof fetch>>()

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

beforeEach(() => {
  fetchMock.mockReset()
  vi.stubGlobal('fetch', fetchMock)
})

afterEach(() => {
  vi.unstubAllGlobals()
})

async function captureFailure(promise: Promise<unknown>): Promise<BoardListApiRequestError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(BoardListApiRequestError)
    return error as BoardListApiRequestError
  }
  throw new Error('expected the read to fail')
}

describe('readBoards', () => {
  it('uses the authenticated canonical route and keeps only disclosed counts', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse([
        {
          id: 'board one',
          name: 'Operations',
          is_task_board: true,
          task_count: 3,
          archived_at: null,
        },
        {
          id: 'board two',
          name: 'Research',
          is_task_board: false,
          object_count: 5,
          archived_at: null,
        },
        {
          id: 'empty',
          name: 'Empty pipeline',
          is_task_board: false,
          object_count: 0,
          archived_at: null,
        },
        {
          id: 'unknown',
          name: 'No count source',
          object_count: null,
          task_count: 8,
          archived_at: null,
        },
        {
          id: 'board three',
          name: 'Old board',
          task_count: 8,
          archived_at: '2026-01-01T00:00:00Z',
        },
      ])
    )

    await expect(readBoards()).resolves.toEqual([
      { id: 'board one', name: 'Operations', isTaskBoard: true, itemCount: 3 },
      { id: 'board two', name: 'Research', isTaskBoard: false, itemCount: 5 },
      { id: 'empty', name: 'Empty pipeline', isTaskBoard: false, itemCount: 0 },
      { id: 'unknown', name: 'No count source' },
    ])
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://core.test/api/boards')
    expect(init?.method).toBe('GET')
    expect(init?.headers).toMatchObject({ Authorization: 'Bearer test-token' })
    expect(init?.cache).toBe('no-store')
  })

  it('forwards abort signals to Core', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse([]))
    const controller = new AbortController()

    await readBoards({ signal: controller.signal })

    expect(fetchMock.mock.calls[0]?.[1]?.signal).toBe(controller.signal)
  })

  it('types HTTP, network and malformed-contract failures', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({}, 401))
    expect((await captureFailure(readBoards())).kind).toBe('unauthorized')
    fetchMock.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    expect(await captureFailure(readBoards())).toMatchObject({ kind: 'network', status: 0 })
    fetchMock.mockResolvedValueOnce(jsonResponse([{ id: 'missing-name' }]))
    expect((await captureFailure(readBoards())).kind).toBe('contract_invalid')
  })
})

describe('readBoardPrimaryEntity', () => {
  const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const typeId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

  it('reads the authenticated canonical Board binding and accepts a legacy null primary type', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: boardId, primary_entity_type_id: typeId }))
    await expect(readBoardPrimaryEntity(boardId)).resolves.toEqual({
      id: boardId,
      primaryEntityTypeId: typeId,
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`http://core.test/api/boards/${boardId}`)
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      headers: { Authorization: 'Bearer test-token' },
    })

    fetchMock.mockResolvedValueOnce(jsonResponse({ id: boardId, primary_entity_type_id: null }))
    await expect(readBoardPrimaryEntity(boardId)).resolves.toEqual({
      id: boardId,
      primaryEntityTypeId: null,
    })
  })

  it('refuses a missing, mismatched or malformed primary binding', async () => {
    for (const payload of [
      { id: boardId },
      { id: 'another-board', primary_entity_type_id: typeId },
      { id: boardId, primary_entity_type_id: 42 },
    ]) {
      fetchMock.mockResolvedValueOnce(jsonResponse(payload))
      expect((await captureFailure(readBoardPrimaryEntity(boardId))).kind).toBe('contract_invalid')
    }
  })
})

describe('Board creation transport', () => {
  it('posts the Task default without client tenant authority', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'board-1', name: 'Planning' }, 201))

    await expect(createBoard({ name: ' Planning ', description: ' Work ' })).resolves.toEqual({
      id: 'board-1',
      name: 'Planning',
    })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe('http://core.test/api/boards')
    expect(init?.method).toBe('POST')
    expect(init?.headers).toMatchObject({
      Authorization: 'Bearer test-token',
      'Content-Type': 'application/json',
    })
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'Planning', description: 'Work' })
  })

  it('posts the selected custom primary entity type ID', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ id: 'board-2', name: 'Invoices' }, 201))

    await createBoard({
      name: 'Invoices',
      primaryEntityTypeId: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    })

    expect(JSON.parse(String(fetchMock.mock.calls[0]?.[1]?.body))).toEqual({
      name: 'Invoices',
      description: null,
      primary_entity_type_id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
    })
  })

  it('uses the tenant-scoped canonical schema read and excludes archived types', async () => {
    const read = loadedSchema([
      { type: entityType(), fields: [] },
      {
        type: entityType({
          id: 'ffffffff-ffff-4fff-8fff-ffffffffffff',
          key: 'invoice',
          name_plural: 'Invoices',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: 'custom_entity_record',
          backing_table: null,
        }),
        fields: [],
      },
      {
        type: entityType({
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          key: 'old',
          name_plural: 'Old',
          entity_kind: 'custom',
          backing_type: 'generic_record',
          backing_object_type: 'custom_entity_record',
          backing_table: null,
          status: 'archived',
          archived_at: '2026-01-01T00:00:00Z',
        }),
        fields: [],
      },
    ])
    fetchMock.mockResolvedValueOnce(jsonResponse(read))

    await expect(readBoardTypeChoices()).resolves.toEqual([
      { id: 'ffffffff-ffff-4fff-8fff-ffffffffffff', name: 'Invoices' },
    ])
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://core.test/api/boards/entity-schema')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', cache: 'no-store' })
  })

  it('reports create refusal and malformed success without inventing a Board', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { code: 'VALIDATION_ERROR' } }, 400))
    await expect(createBoard({ name: 'Bad' })).rejects.toMatchObject({
      kind: 'invalid',
      status: 400,
    } satisfies Partial<BoardCreateApiRequestError>)
    fetchMock.mockResolvedValueOnce(jsonResponse({ name: 'No ID' }, 201))
    await expect(createBoard({ name: 'No ID' })).rejects.toMatchObject({
      kind: 'contract_invalid',
      status: 201,
    } satisfies Partial<BoardCreateApiRequestError>)
  })
})

const SETTINGS_BOARD_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const INITIATIVE_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const GOAL_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

function boardSettingsPayload(overrides: Record<string, unknown> = {}) {
  return {
    id: SETTINGS_BOARD_ID,
    name: 'Delivery roadmap',
    description: 'Team delivery work',
    primary_entity_type_id: null,
    default_view_id: null,
    archived_at: null,
    scopes: [
      {
        id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
        scope_type: 'initiative',
        mode: 'include',
        scope_object_id: INITIATIVE_ID,
        include_descendants: true,
        is_default_creation_context: true,
        sort_order: 0,
      },
    ],
    ...overrides,
  }
}

describe('canonical Board settings transport', () => {
  it('reads the canonical Board, supported settings, and scope rows', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(boardSettingsPayload()))

    await expect(readBoardSettings(SETTINGS_BOARD_ID)).resolves.toEqual({
      id: SETTINGS_BOARD_ID,
      name: 'Delivery roadmap',
      description: 'Team delivery work',
      primaryEntityTypeId: null,
      defaultViewId: null,
      archivedAt: null,
      scopes: [
        {
          id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
          scopeType: 'initiative',
          mode: 'include',
          scopeObjectId: INITIATIVE_ID,
          includeDescendants: true,
          isDefaultCreationContext: true,
          sortOrder: 0,
        },
      ],
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe(`http://core.test/api/boards/${SETTINGS_BOARD_ID}`)
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'GET',
      cache: 'no-store',
      headers: { Authorization: 'Bearer test-token' },
    })
  })

  it('patches only the supported General fields and normalizes blank descriptions', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(boardSettingsPayload({ name: 'Release plan' })))

    await updateBoardSettings(SETTINGS_BOARD_ID, { name: ' Release plan ', description: '   ' })

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${SETTINGS_BOARD_ID}`)
    expect(init?.method).toBe('PATCH')
    expect(JSON.parse(String(init?.body))).toEqual({ name: 'Release plan', description: null })
    expect(JSON.parse(String(init?.body))).not.toHaveProperty('primary_entity_type_id')
  })

  it('refuses an empty Board name without sending a mutation', async () => {
    await expect(
      updateBoardSettings(SETTINGS_BOARD_ID, { name: '  ', description: '' })
    ).rejects.toMatchObject({
      kind: 'invalid',
      status: 400,
    } satisfies Partial<BoardSettingsApiRequestError>)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('replaces the complete scope list through the canonical route', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse(boardSettingsPayload({ scopes: [] })))

    await replaceBoardScopes(SETTINGS_BOARD_ID, [
      {
        scopeType: 'goal',
        scopeObjectId: GOAL_ID,
        mode: 'exclude',
        includeDescendants: false,
        isDefaultCreationContext: false,
        sortOrder: 4,
      },
    ])

    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${SETTINGS_BOARD_ID}/scopes`)
    expect(init?.method).toBe('PUT')
    expect(JSON.parse(String(init?.body))).toEqual({
      scopes: [
        {
          scope_type: 'goal',
          mode: 'exclude',
          scope_object_id: GOAL_ID,
          include_descendants: false,
          is_default_creation_context: false,
          sort_order: 0,
        },
      ],
    })
  })

  it('reads scope targets from the tenant-scoped canonical options route', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        initiatives: [{ id: INITIATIVE_ID, name: 'Shipping', hat_id: 'hat', status: 'active' }],
        goals: [
          {
            id: GOAL_ID,
            title: 'Release 1',
            initiative_id: INITIATIVE_ID,
            initiative_name: 'Shipping',
            hat_id: 'hat',
            status: 'active',
          },
        ],
      })
    )

    await expect(readBoardScopeTargetOptions()).resolves.toEqual({
      initiatives: [{ id: INITIATIVE_ID, name: 'Shipping', status: 'active' }],
      goals: [
        {
          id: GOAL_ID,
          title: 'Release 1',
          initiativeId: INITIATIVE_ID,
          initiativeName: 'Shipping',
          status: 'active',
        },
      ],
    })
    expect(fetchMock.mock.calls[0]?.[0]).toBe('http://core.test/api/boards/owner-options')
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', cache: 'no-store' })
  })

  it('archives the Board through Core and requires an archived response', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse(boardSettingsPayload({ archived_at: '2026-10-02T00:00:00.000Z' }))
    )

    await expect(archiveBoard(SETTINGS_BOARD_ID)).resolves.toMatchObject({
      id: SETTINGS_BOARD_ID,
      archivedAt: '2026-10-02T00:00:00.000Z',
    })
    const [url, init] = fetchMock.mock.calls[0]!
    expect(url).toBe(`http://core.test/api/boards/${SETTINGS_BOARD_ID}/archive`)
    expect(init?.method).toBe('POST')
    expect(init?.body).toBeUndefined()

    fetchMock.mockResolvedValueOnce(jsonResponse(boardSettingsPayload()))
    await expect(archiveBoard(SETTINGS_BOARD_ID)).rejects.toMatchObject({
      kind: 'contract_invalid',
      status: 200,
    } satisfies Partial<BoardSettingsApiRequestError>)
  })

  it('classifies canonical route failures and rejects a mismatched Board response', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'Scopes unavailable' } }, 503))
    await expect(replaceBoardScopes(SETTINGS_BOARD_ID, [])).rejects.toMatchObject({
      message: 'Scopes unavailable',
      kind: 'unavailable',
      status: 503,
    } satisfies Partial<BoardSettingsApiRequestError>)

    fetchMock.mockResolvedValueOnce(jsonResponse(boardSettingsPayload({ id: GOAL_ID })))
    await expect(readBoardSettings(SETTINGS_BOARD_ID)).rejects.toMatchObject({
      kind: 'contract_invalid',
      status: 200,
    } satisfies Partial<BoardSettingsApiRequestError>)
  })
})
