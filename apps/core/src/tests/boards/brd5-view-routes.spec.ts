import type { BoardViewConfig, BoardViewRead } from '@sara/contracts'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/database', async (importOriginal) => ({ ...(await importOriginal<Record<string, unknown>>()), getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', async (importOriginal) => {
  const originalDatabaseUrl = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://unit:unit@127.0.0.1:1/unused'
  let actual: typeof import('../../config/env')
  try {
    actual = await importOriginal<typeof import('../../config/env')>()
  } finally {
    if (originalDatabaseUrl === undefined) {
      delete process.env.DATABASE_URL
    } else {
      process.env.DATABASE_URL = originalDatabaseUrl
    }
  }
  return {
    ...actual,
    env: {
      ...actual.env,
      SARA_BOARD_MEMBERSHIP_MODE: 'membership',
      SARA_BOARD_ENTITY_SCHEMA_MODE: 'legacy',
    },
  }
})
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'brd5-view-route' })),
}))

import { boardRoutesWithDependencies } from '../../routes/boards'
import type {
  CreateBoardViewInput,
  ListBoardViewsInput,
  SaveBoardViewInput,
  SetDefaultBoardViewInput,
} from '../../services/BoardViewConfigService'
import { OperationError } from '../../utils/errors'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const viewId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

function config(): BoardViewConfig {
  return {
    view_type: 'table',
    schema_version: 1,
    config_version: 1,
    query: {
      scope: { entity_type_key: 'task', board_id: boardId },
      filter: null,
      sort: [{ field_key: 'title', field_type: 'text', direction: 'asc', nulls: null }],
    },
    order_mode: 'sorted',
    grouping: null,
    visible_fields: [],
    card_fields: [],
    column_layout: [],
    density: 'comfortable',
    metrics: [],
    hidden_group_keys: [],
    show_empty_groups: false,
  }
}

function read(): BoardViewRead {
  return {
    id: viewId,
    board_id: boardId,
    owner_user_id: userId,
    visibility: 'private',
    is_default: false,
    version: '1',
    config: config(),
  }
}

async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  request.tenantId = tenantId
  request.tenantRole = 'viewer'
  request.isPlatformAdmin = false
  request.user = { id: userId, email: 'brd5@example.invalid' }
}

interface AppOptions {
  authenticate?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  listViews?: (input: ListBoardViewsInput) => Promise<BoardViewRead[]>
  createView?: (input: CreateBoardViewInput) => Promise<BoardViewRead>
  saveView?: (input: SaveBoardViewInput) => Promise<BoardViewRead>
  setDefault?: (input: SetDefaultBoardViewInput) => Promise<BoardViewRead>
}

async function buildApp(options: AppOptions = {}) {
  const listViews = vi.fn(options.listViews ?? (async () => [read()]))
  const createView = vi.fn(options.createView ?? (async () => read()))
  const saveView = vi.fn(options.saveView ?? (async () => ({ ...read(), version: '2' })))
  const setDefault = vi.fn(
    options.setDefault ??
      (async (): Promise<BoardViewRead> => ({
        ...read(),
        owner_user_id: null,
        visibility: 'shared',
        is_default: true,
        version: '2',
      }))
  )
  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => null),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      },
      boardMembershipService: {
        getSystemView: vi.fn(async () => null),
        listBoardMemberships: vi.fn(async () => ({ items: [], next_cursor: null })),
        getViewPositions: vi.fn(async () => ({ items: [], order_version: '0' })),
      } as never,
      coreEngine: { execute: vi.fn() } as never,
      authenticate: (options.authenticate ?? authenticate) as never,
      boardViewConfigService: {
        listViews,
        createView,
        saveView,
        patchView: vi.fn(),
        archiveView: vi.fn(),
        setDefault,
      },
    }),
    { prefix: '/api/boards' }
  )
  await app.ready()
  return { app, listViews, createView, saveView, setDefault }
}

describe('BRD5 saved-view routes', () => {
  it('requires the complete authenticated authority context', async () => {
    const { app } = await buildApp({ authenticate: async () => undefined })
    const response = await app.inject({ method: 'GET', url: `/api/boards/${boardId}/views` })
    expect(response.statusCode).toBe(401)
    await app.close()
  })

  it('forwards only server-derived tenant and principal authority', async () => {
    const { app, createView } = await buildApp()
    const response = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/views`,
      payload: { board_id: boardId, visibility: 'private', config: config() },
    })
    expect(response.statusCode).toBe(201)
    expect(createView).toHaveBeenCalledWith({
      tenantId,
      boardId,
      principal: { id: userId, tenantRole: 'viewer', isPlatformAdmin: false },
      view: { board_id: boardId, visibility: 'private', config: config() },
    })
    await app.close()
  })

  it('rejects malformed input and URL/body Board mismatches before the service', async () => {
    const fixture = await buildApp()
    const malformed = await fixture.app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/views`,
      payload: { board_id: boardId, visibility: 'private', config: {} },
    })
    expect(malformed.statusCode).toBe(400)
    const mismatch = await fixture.app.inject({
      method: 'PUT',
      url: `/api/boards/${boardId}/views/${viewId}`,
      payload: {
        board_id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
        expected_version: '1',
        config: config(),
      },
    })
    expect(mismatch.statusCode).toBe(400)
    expect(fixture.saveView).not.toHaveBeenCalled()
    await fixture.app.close()
  })

  it.each([
    ['FORBIDDEN', 403],
    ['NOT_FOUND', 404],
    ['BOARD_VIEW_VERSION_CONFLICT', 409],
    ['BOARD_VIEW_UNAVAILABLE', 503],
  ] as const)('maps %s service refusals to HTTP %s', async (code, statusCode) => {
    const { app } = await buildApp({
      saveView: async () => {
        throw new OperationError('refused', code, statusCode)
      },
    })
    const response = await app.inject({
      method: 'PUT',
      url: `/api/boards/${boardId}/views/${viewId}`,
      payload: { board_id: boardId, expected_version: '1', config: config() },
    })
    expect(response.statusCode).toBe(statusCode)
    expect(response.json()).toMatchObject({ error: { code } })
    await app.close()
  })

  it.each(['table', 'list'] as const)(
    'returns a stable 400 when the service rejects a legacy save as %s',
    async (viewType) => {
      const { app, saveView } = await buildApp({
        saveView: async () => {
          throw new OperationError(
            'The legacy Kanban view must preserve its Kanban type and manual ordering.',
            'VALIDATION_ERROR',
            400
          )
        },
      })
      const legacyConfig = {
        ...config(),
        view_type: viewType,
        order_mode: 'manual' as const,
        query: { ...config().query, sort: [] },
      }
      const response = await app.inject({
        method: 'PUT',
        url: `/api/boards/${boardId}/views/${viewId}`,
        payload: { board_id: boardId, expected_version: '1', config: legacyConfig },
      })

      expect(saveView).toHaveBeenCalledOnce()
      expect(response.statusCode).toBe(400)
      expect(response.json()).toMatchObject({ error: { code: 'VALIDATION_ERROR' } })
      await app.close()
    }
  )

  it('forwards the authenticated principal to the bodyless set-default action', async () => {
    const { app, setDefault } = await buildApp({
      authenticate: async (request) => {
        request.tenantId = tenantId
        request.tenantRole = 'admin'
        request.isPlatformAdmin = false
        request.user = { id: userId, email: 'brd5-admin@example.invalid' }
      },
    })
    const response = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/views/${viewId}/default`,
    })

    expect(response.statusCode).toBe(200)
    expect(setDefault).toHaveBeenCalledWith({
      tenantId,
      boardId,
      viewId,
      principal: { id: userId, tenantRole: 'admin', isPlatformAdmin: false },
    })
    expect(response.json()).toMatchObject({ id: viewId, visibility: 'shared', is_default: true })
    await app.close()
  })

  it('does not expose archive or delete routes for saved views', async () => {
    const { app } = await buildApp()
    const deletion = await app.inject({
      method: 'DELETE',
      url: `/api/boards/${boardId}/views/${viewId}`,
    })
    const archive = await app.inject({
      method: 'POST',
      url: `/api/boards/${boardId}/views/${viewId}/archive`,
    })
    expect(deletion.statusCode).toBe(404)
    expect(archive.statusCode).toBe(404)
    await app.close()
  })
})
