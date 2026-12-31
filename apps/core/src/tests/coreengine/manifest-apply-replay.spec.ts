import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { CoreEngineCommand } from '../../coreengine/types'

const state = vi.hoisted(() => ({
  events: [] as string[],
  lookupResult: { kind: 'none' } as unknown,
  tenantContext: {
    tenantId: '11111111-1111-4111-8111-111111111111',
    tenantRole: 'user',
    isPlatformAdmin: false,
    memberships: [],
  } as unknown,
}))

vi.mock('../../config/database', () => ({ getDatabase: vi.fn(() => ({})) }))
vi.mock('../../config/rollout', () => ({ isCoreEngineCanaryEnabled: vi.fn(() => true) }))
vi.mock('../../coreengine/context/resolveContext', () => ({
  resolveCoreContext: vi.fn(async (command: Record<string, unknown>) => {
    const actor = (command.actor as { type?: string; id?: string } | undefined) ?? {
      type: 'user',
      id: '22222222-2222-4222-8222-222222222222',
    }
    return {
      tenant_id: command.tenant_id,
      hat_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
      actor,
      principal: {
        type: command.principal_type ?? (actor.type === 'user' ? 'human' : actor.type),
        id: command.principal_id ?? actor.id,
      },
    }
  }),
}))
vi.mock('../../coreengine/idempotency/idempotencyStore', () => ({
  buildInProgressIdempotencyResult: vi.fn(),
  getIdempotencyLookup: vi.fn(async () => {
    state.events.push('lookup')
    return state.lookupResult
  }),
  isIdempotencyRequired: vi.fn(() => false),
  reserveIdempotentRun: vi.fn(),
}))
vi.mock('../../services/TenantAccessService', () => ({
  TenantAccessError: class TenantAccessError extends Error {
    statusCode = 403
  },
  tenantAccessService: {
    resolveTenantContext: vi.fn(async () => {
      state.events.push('tenant')
      return state.tenantContext
    }),
  },
}))
vi.mock('../../services/BoardManifestApplyService', () => ({
  boardManifestApplyService: {
    assertTargetAuthority: vi.fn(async () => {
      state.events.push('target')
    }),
  },
}))
vi.mock('../../coreengine/journal/writeActionLog', () => ({
  createActionLogEntry: vi.fn(async () => 'action-log-id'),
  updateActionLogEntry: vi.fn(async () => undefined),
}))
vi.mock('../../coreengine/journal/writeTimeline', () => ({
  writeCoreTimelineEvent: vi.fn(async () => undefined),
}))
vi.mock('../../coreengine/journal/writeAudit', () => ({
  writeCoreAuditEvent: vi.fn(async () => undefined),
}))
vi.mock('../../services/AgentRuntimeService', () => ({
  agentRuntimeService: { getResolvedPromptPreview: vi.fn() },
}))

import { CoreEngine } from '../../coreengine/coreEngine'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const boardId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const otherBoardId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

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

function applyPayload(overrides: Record<string, unknown> = {}) {
  return {
    target: { mode: 'existing', board_id: boardId },
    manifest,
    expected_current_hash: null,
    confirmed: true,
    ...overrides,
  }
}

function cachedResult(payload: unknown, options: { plan?: unknown; data?: unknown[] } = {}) {
  return {
    status: 'success',
    action_log_id: 'action-log-id',
    result_json: null,
    error_json: null,
    assistant_text: 'Applied Board manifest.',
    gate: 'confirm',
    plan:
      'plan' in options
        ? options.plan
        : {
            intent: 'boards.import_manifest',
            actions: [{ type: 'boards.import_manifest', payload }],
            policy_reason: 'confirm',
          },
    data: options.data ?? [
      {
        type: 'boards.import_manifest.result',
        contract: 'board-manifest-apply.v1',
        status: 'applied',
      },
    ],
    anchors: { last_entity_refs: [] },
    schema_version: 'test-v1',
    schema_hash: 'test-hash',
    execution: { status: 'executed', mutation_count: 1 },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: 'trace-cached',
  }
}

function command(
  rawIntent: unknown,
  overrides: Partial<CoreEngineCommand> = {}
): CoreEngineCommand {
  return {
    source: 'ui',
    lane: 'execution',
    tenant_id: tenantId,
    actor: { type: 'user', id: userId },
    raw_intent: rawIntent,
    idempotency_key: 'manifest-apply-key',
    ...overrides,
  }
}

function requestContext(authenticatedUserId = userId) {
  return { authenticatedTenantId: tenantId, authenticatedUserId, traceId: 'trace-current' }
}

describe('CoreEngine Board manifest Apply idempotency fence', () => {
  beforeEach(() => {
    state.events.length = 0
    state.lookupResult = { kind: 'none' }
    state.tenantContext = {
      tenantId,
      tenantRole: 'user',
      isPlatformAdmin: false,
      memberships: [],
    }
  })

  afterEach(() => {
    vi.clearAllMocks()
  })

  it('rechecks current tenant and target authority before an exact cached Apply replay', async () => {
    const payload = applyPayload()
    state.lookupResult = { kind: 'replay', result: cachedResult(payload) }

    const result = await new CoreEngine().execute(
      command({ intent: 'boards.import_manifest', payload }),
      requestContext()
    )

    expect(result.trace_id).toBe('trace-cached')
    expect(state.events).toEqual(['tenant', 'target', 'lookup'])
  })

  it('refuses changed content or a changed explicit Board under a cached Apply key', async () => {
    const payload = applyPayload()
    state.lookupResult = { kind: 'replay', result: cachedResult(payload) }
    const engine = new CoreEngine()

    await expect(
      engine.execute(
        command({
          intent: 'boards.import_manifest',
          payload: applyPayload({
            manifest: { ...manifest, board: { key: 'qa_template', name: 'Changed name' } },
          }),
        }),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409 })

    await expect(
      engine.execute(
        command({
          intent: 'boards.import_manifest',
          payload: applyPayload({ target: { mode: 'existing', board_id: otherBoardId } }),
        }),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409 })
  })

  it('never returns a cached Apply result for another intent or a missing/malformed Apply payload', async () => {
    state.lookupResult = {
      kind: 'replay',
      result: cachedResult(applyPayload()),
    }
    await expect(
      new CoreEngine().execute(
        command({ intent: 'tasks.create', payload: { title: 'Different action' } }),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409 })

    state.lookupResult = {
      kind: 'replay',
      result: cachedResult(undefined, {
        plan: null,
        data: [{ type: 'boards.import_manifest.result', status: 'applied' }],
      }),
    }
    await expect(
      new CoreEngine().execute(
        command({ intent: 'tasks.create', payload: { title: 'Different action' } }),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409 })

    state.lookupResult = {
      kind: 'replay',
      result: cachedResult(applyPayload(), {
        plan: {
          intent: 'boards.import_manifest',
          actions: [{ type: 'boards.import_manifest', payload: { invalid: true } }],
        },
      }),
    }
    await expect(
      new CoreEngine().execute(
        command({ intent: 'tasks.create', payload: { title: 'Different action' } }),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'IDEMPOTENCY_KEY_REUSED', statusCode: 409 })
  })

  it('rejects invalid, non-human, or no-longer tenant-authorized Apply before idempotency lookup', async () => {
    const engine = new CoreEngine()

    await expect(
      engine.execute(
        command({ intent: 'boards.import_manifest', payload: { confirmed: true } }),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR', statusCode: 400 })
    expect(state.events).toEqual([])

    await expect(
      engine.execute(
        command({ intent: 'boards.import_manifest', payload: applyPayload() }),
        requestContext('33333333-3333-4333-8333-333333333333')
      )
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
    expect(state.events).toEqual([])

    await expect(
      engine.execute(
        command(
          { intent: 'boards.import_manifest', payload: applyPayload() },
          {
            source: 'agent',
            actor: { type: 'agent', id: '33333333-3333-4333-8333-333333333333' },
            principal_type: 'agent',
            principal_id: '33333333-3333-4333-8333-333333333333',
          }
        ),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'POLICY_VIOLATION', statusCode: 403 })
    expect(state.events).toEqual([])

    state.tenantContext = { tenantId: undefined, tenantRole: undefined, isPlatformAdmin: false }
    await expect(
      engine.execute(
        command({ intent: 'boards.import_manifest', payload: applyPayload() }),
        requestContext()
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
    expect(state.events).toEqual(['tenant'])
  })
})
