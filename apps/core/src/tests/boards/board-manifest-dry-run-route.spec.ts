import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import type { BoardManifestApplyResponse, BoardManifestDryRunResponse } from '@sara/contracts'
import { describe, expect, it, vi } from 'vitest'
import type { coreEngine as coreEngineInstance } from '../../coreengine'
import type { CoreEngineResult } from '../../coreengine/types'

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/env', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../config/env')>()
  return {
    ...actual,
    env: {
      ...actual.env,
      SARA_BOARD_MEMBERSHIP_MODE: 'membership',
      SARA_BOARD_ENTITY_SCHEMA_MODE: 'legacy',
    },
  }
})
vi.mock('../../services/TaskService', () => ({ taskService: {} }))
vi.mock('../../coreengine', () => ({ coreEngine: { execute: vi.fn() } }))
vi.mock('../../middleware/auth', () => ({ requireAuth: vi.fn() }))
vi.mock('../../middleware/request-context', () => ({
  getRequestActorContext: vi.fn(() => ({ traceId: 'board-manifest-dry-run-route' })),
}))

import { boardRoutesWithDependencies } from '../../routes/boards'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

const existingReadyResponse = {
  contract: 'board-manifest-dry-run.v1',
  status: 'ready',
  target: {
    mode: 'existing',
    board_id: boardId,
    name: 'QA Template',
    primary_entity_type_id: null,
  },
  manifest: null,
  diagnostics: [],
} satisfies BoardManifestDryRunResponse

const newReadyResponse = {
  contract: 'board-manifest-dry-run.v1',
  status: 'ready',
  target: {
    mode: 'new',
    board_key: 'qa_template',
    name: 'QA Template',
    primary_entity_type_key: 'qa_item',
  },
  manifest: null,
  diagnostics: [],
} satisfies BoardManifestDryRunResponse

function createDryRunMock(response: BoardManifestDryRunResponse) {
  return vi.fn(async () => response)
}

const manifest = {
  schema: 'board-manifest.v1',
  board: { key: 'qa_template', name: 'QA Template' },
  primary_entity_key: 'qa_item',
  scopes: [],
  entity_types: [
    {
      key: 'qa_item',
      name: 'Item',
      title_field_key: 'title',
      config: { entity_kind: 'custom' },
    },
  ],
  fields: [
    {
      key: 'title',
      entity_key: 'qa_item',
      name: 'Title',
      field_type: 'text',
      scope: 'object',
      config: { required: true },
    },
  ],
  relations: [],
  views: [],
  formulas: [],
  templates: [],
  sync: { source: 'sara.template.qa', revision: 'r1' },
}

async function authenticate(request: FastifyRequest, _reply: FastifyReply) {
  request.tenantId = tenantId
  request.tenantRole = 'viewer'
  request.isPlatformAdmin = false
  request.user = {
    id: userId,
    email: 'manifest-dry-run@example.invalid',
    tenant_id: tenantId,
    role: 'viewer',
    tenant_role: 'viewer',
  }
}

function createCoreEngineMock() {
  return {
    execute: vi.fn<
      Parameters<typeof coreEngineInstance.execute>,
      ReturnType<typeof coreEngineInstance.execute>
    >(),
  }
}

async function buildApp(input: {
  readonly authenticate?: (request: FastifyRequest, reply: FastifyReply) => Promise<void>
  readonly dryRun?: ReturnType<typeof createDryRunMock>
  readonly coreEngine?: ReturnType<typeof createCoreEngineMock>
}) {
  const dryRun = input.dryRun ?? createDryRunMock(existingReadyResponse)
  const coreEngine = input.coreEngine ?? createCoreEngineMock()
  const app = Fastify()
  await app.register(
    boardRoutesWithDependencies({
      boardService: {
        list: vi.fn(async () => []),
        get: vi.fn(async () => null),
        listScopes: vi.fn(async () => []),
        getOwnerOptions: vi.fn(async () => ({ initiatives: [], goals: [] })),
      } as never,
      coreEngine: coreEngine as never,
      authenticate: input.authenticate ?? authenticate,
      boardManifestDryRunService: { dryRun } as never,
    }),
    { prefix: '/api/boards' }
  )
  await app.ready()
  return { app, dryRun, coreEngine }
}

describe('POST /api/boards/manifest/dry-run', () => {
  it('forwards only authenticated tenant and principal plus explicit target and manifest', async () => {
    const dryRun = createDryRunMock(newReadyResponse)
    const { app } = await buildApp({ dryRun })
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/manifest/dry-run',
      payload: { target: { mode: 'new' }, manifest },
    })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(dryRun).toHaveBeenCalledWith({
      tenantId,
      principalId: userId,
      target: { mode: 'new' },
      manifest,
    })
  })

  it('rejects client tenant authority and missing authenticated principal', async () => {
    const dryRun = createDryRunMock(existingReadyResponse)
    const appWithAuth = await buildApp({ dryRun })
    const spoofed = await appWithAuth.app.inject({
      method: 'POST',
      url: '/api/boards/manifest/dry-run',
      payload: {
        tenant_id: '33333333-3333-4333-8333-333333333333',
        target: { mode: 'new' },
        manifest,
      },
    })
    await appWithAuth.app.close()
    expect(spoofed.statusCode).toBe(400)
    expect(dryRun).not.toHaveBeenCalled()

    const appWithoutPrincipal = await buildApp({
      dryRun,
      authenticate: async (request) => {
        request.tenantId = tenantId
      },
    })
    const unauthorized = await appWithoutPrincipal.app.inject({
      method: 'POST',
      url: '/api/boards/manifest/dry-run',
      payload: { target: { mode: 'existing', board_id: boardId }, manifest },
    })
    await appWithoutPrincipal.app.close()
    expect(unauthorized.statusCode).toBe(401)
    expect(dryRun).not.toHaveBeenCalled()
  })
})

const appliedResponse: BoardManifestApplyResponse = {
  contract: 'board-manifest-apply.v1',
  status: 'applied',
  target: { mode: 'new', board_id: boardId, name: 'QA Template' },
  manifest: {
    board_key: 'qa_template',
    name: 'QA Template',
    primary_entity_type_key: 'qa_item',
    manifest_hash: 'a'.repeat(64),
    source: 'sara.template.qa',
    revision: 'r1',
    counts: {
      entity_types: 1,
      fields: 1,
      views: 0,
      relations: 0,
      formulas: 0,
      templates: 0,
      seed_records: 0,
    },
  },
  diagnostics: [],
}

describe('POST /api/boards/manifest/apply', () => {
  it('treats the explicit authenticated human Apply request as confirmation', async () => {
    const coreEngine = createCoreEngineMock()
    coreEngine.execute.mockResolvedValue({
      status: 'success',
      action_log_id: 'manifest-apply-route-action-log',
      result_json: null,
      error_json: null,
      assistant_text: 'Manifest applied',
      gate: 'confirm',
      plan: null,
      data: [{ type: 'boards.import_manifest.result', ...appliedResponse }],
      anchors: { last_entity_refs: [] },
      schema_version: 'test-v1',
      schema_hash: 'test-hash',
      execution: { status: 'executed', mutation_count: 1 },
      system_actions: [],
      links: [],
      errors: [],
      trace_id: 'board-manifest-apply-route',
    } satisfies CoreEngineResult)
    const { app } = await buildApp({ coreEngine })
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/manifest/apply',
      payload: { target: { mode: 'new' }, manifest, expected_current_hash: null },
    })
    await app.close()

    expect(response.statusCode).toBe(200)
    expect(response.json()).toEqual(appliedResponse)
    expect(coreEngine.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: {
          intent: 'boards.import_manifest',
          payload: {
            target: { mode: 'new' },
            manifest,
            expected_current_hash: null,
            confirmed: true,
          },
        },
      }),
      expect.objectContaining({ authenticatedTenantId: tenantId })
    )
  })

  it('refuses agent-origin requests before deriving the confirmation marker', async () => {
    const coreEngine = createCoreEngineMock()
    const { app } = await buildApp({
      coreEngine,
      authenticate: async (request) => {
        request.tenantId = tenantId
        request.user = { id: userId, email: 'manifest-apply@example.invalid' }
        request.source = 'chat'
      },
    })
    const response = await app.inject({
      method: 'POST',
      url: '/api/boards/manifest/apply',
      payload: { target: { mode: 'new' }, manifest, expected_current_hash: null },
    })
    await app.close()

    expect(response.statusCode).toBe(403)
    expect(coreEngine.execute).not.toHaveBeenCalled()
  })
})
