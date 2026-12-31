import type { BoardViewConfig, BoardViewRead } from '@sara/contracts'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../api-config', () => ({ getApiBaseUrl: () => 'https://core.example.invalid' }))
vi.mock('../auth-utils', () => ({ getAuthHeaders: async () => ({ Authorization: 'Bearer test' }) }))

import {
  BoardViewsApiRequestError,
  createBoardView,
  listBoardViews,
  saveBoardView,
  setDefaultBoardView,
} from './board-views'

const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const viewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const budget = { field_key: 'budget', field_type: 'number' } as const
const stage = { field_key: 'stage', field_type: 'text' } as const

const config: BoardViewConfig = {
  view_type: 'table',
  schema_version: 3,
  config_version: 1,
  query: {
    scope: { board_id: boardId, entity_type_key: 'opportunity' },
    filter: {
      kind: 'condition',
      field_key: 'budget',
      field_type: 'number',
      operator: 'gte',
      value: 100,
    },
    sort: [{ field_key: 'budget', field_type: 'number', direction: 'desc', nulls: 'last' }],
  },
  order_mode: 'sorted',
  grouping: {
    group_by: stage,
    subgroup_by: budget,
    group_order: 'metric',
    group_metric_key: 'total',
  },
  visible_fields: [budget, stage],
  card_fields: [stage, budget],
  column_layout: [{ field: budget, width_px: 320, order: 0, pinned: 'right', visible: false }],
  density: 'compact',
  metrics: [
    {
      key: 'total',
      operation: 'sum',
      field: budget,
      filter: null,
      label: 'Budget',
      format: 'currency',
      placement: 'footer',
    },
  ],
  hidden_group_keys: ['stage:won'],
  show_empty_groups: true,
}
const view: BoardViewRead = {
  id: viewId,
  board_id: boardId,
  owner_user_id: null,
  visibility: 'shared',
  is_default: false,
  version: '7',
  config,
}

beforeEach(() => {
  vi.stubGlobal('fetch', vi.fn())
})

describe('Board saved-view transport', () => {
  it('roundtrips the entire versioned config in create, list, and CAS save', async () => {
    const fetcher = vi.mocked(fetch)
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify(view), { status: 201 }))
    fetcher.mockResolvedValueOnce(new Response(JSON.stringify([view]), { status: 200 }))
    fetcher.mockResolvedValueOnce(
      new Response(JSON.stringify({ ...view, version: '8' }), { status: 200 })
    )
    expect((await createBoardView(boardId, 'shared', config)).config).toEqual(config)
    expect((await listBoardViews(boardId))[0].config).toEqual(config)
    expect((await saveBoardView(boardId, viewId, '7', config)).version).toBe('8')
    const createBody = JSON.parse(String(fetcher.mock.calls[0]?.[1]?.body))
    const saveBody = JSON.parse(String(fetcher.mock.calls[2]?.[1]?.body))
    expect(createBody).toEqual({ board_id: boardId, visibility: 'shared', config })
    expect(saveBody).toEqual({ board_id: boardId, expected_version: '7', config })
  })

  it('keeps invalid entries distinguishable and preserves a version conflict', async () => {
    const invalid = {
      id: viewId,
      board_id: boardId,
      owner_user_id: null,
      visibility: 'shared',
      is_default: false,
      version: '7',
      config: null,
      invalid_reason: 'stale_schema',
    }
    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(JSON.stringify([invalid]), { status: 200 }))
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ error: { code: 'BOARD_VIEW_VERSION_CONFLICT', message: 'Reload' } }),
          { status: 409 }
        )
      )
    expect((await listBoardViews(boardId))[0]).toEqual(invalid)
    await expect(saveBoardView(boardId, viewId, '7', config)).rejects.toMatchObject({
      code: 'BOARD_VIEW_VERSION_CONFLICT',
      status: 409,
    } satisfies Partial<BoardViewsApiRequestError>)
  })

  it('sets default using the authenticated bodyless route', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ ...view, is_default: true }), { status: 200 })
    )
    expect((await setDefaultBoardView(boardId, viewId)).is_default).toBe(true)
    expect(vi.mocked(fetch).mock.calls[0]?.[1]?.body).toBeUndefined()
  })
})
