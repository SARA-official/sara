import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { canonicalAgentToolSchemas } from '../../ai-employees/canonical/tools/schemas'
import { executeCanonicalAgentToolBrokerTool } from '../../ai-employees/canonical/tools/executor/toolBrokerTools'
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'
import type { Database } from '../../config/database'
import { ActivityIntelligenceService } from '../../services/ActivityIntelligenceService'
import { ActivityReadAdapter } from '../../services/read-adapters/ActivityReadAdapter'
import { WORKSPACE_READ_DOMAINS } from '../../services/read-adapters/domains'
import {
  buildReadAdapterResult,
  compareEmailQueryDimensions,
  type EmailQueryDimensionsV1,
  type EmailQuerySubstitutionClass,
  encodeReadCursor,
  ReadAdapterRequestError,
} from '../../services/read-adapters/ReadAdapter'
import { EmailReadAdapter } from '../../services/read-adapters/EmailReadAdapter'
import { enforceCanonicalAgentToolResultBudget } from '../../ai-employees/canonical/runtime/toolResultBudget'
import type { ReadAdapterRegistry } from '../../services/read-adapters/ReadAdapterRegistry'
import { ToolBrokerError } from '../errors/ToolBrokerError'
import { ToolBrokerService } from '../ToolBrokerService'
import { ToolBrokerRunService } from '../ToolBrokerRunService'
import { ToolBrokerSessionService } from '../ToolBrokerSessionService'
import { CapabilityGraphSnapshotService } from '../capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerRolloutService } from '../rollout/ToolBrokerRolloutService'
import type { ToolBrokerIntent } from '../types'
import {
  buildInternalReadResult,
  WorkspaceReadInternalExecutor,
  WORKSPACE_READ_CAPABILITY_ID,
} from './InternalCapabilityExecutors'

/**
 * `connected_system_read(capability_id='workspace.read')` reaches this executor and can never get past
 * it: `toolBrokerReadSchema` is `.strict()` and carries no `workspace` property, so the typed
 * request the executor requires cannot be expressed. Measured over the live ledger, the model has
 * never tried it — but the prompt told it to, so the refusal has to point at the door that works.
 */
describe('the workspace door reached through connected_system_read', () => {
  const executor = new WorkspaceReadInternalExecutor({} as ReadAdapterRegistry)
  const brokerReadIntent: ToolBrokerIntent = {
    operation: 'read',
    capability_id: WORKSPACE_READ_CAPABILITY_ID,
    entity: 'workspace',
    mode: 'read',
    count: 5,
    coverage_goal: 'bounded',
    result_level: 'preview',
  } as ToolBrokerIntent

  it('names workspace_read and its domains instead of restating the missing argument', () => {
    let thrown: unknown
    try {
      executor.validateIntent(brokerReadIntent)
    } catch (error) {
      thrown = error
    }

    expect(thrown).toBeInstanceOf(ToolBrokerError)
    const error = thrown as ToolBrokerError
    expect(error.code).toBe('INVALID_ARGUMENT')
    expect(error.message).toContain('not addressable through connected_system_read')
    expect(error.message).toContain('workspace_read')
    for (const domain of WORKSPACE_READ_DOMAINS) {
      expect(error.message).toContain(domain)
    }
  })

  it('blames capability_id, because that is the argument the model has to change', () => {
    // `field: 'workspace'` pointed at a property the model cannot supply on this tool, which reads
    // as "add the argument" - the one repair that cannot work.
    let field: string | null = null
    try {
      executor.validateIntent(brokerReadIntent)
    } catch (error) {
      field = (error as ToolBrokerError).field
    }

    expect(field).toBe('capability_id')
  })
})

describe('native workspace_read activity path', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const userId = '22222222-2222-4222-8222-222222222222'
  const approvalId = '33333333-3333-4333-8333-333333333333'
  const taskId = '44444444-4444-4444-8444-444444444444'

  it('passes the authenticated tenant/user workspace scope through the executor into ActivityReadAdapter and preserves a bounded result', async () => {
    const getRecents = vi.fn(async () => [
      {
        object_type: 'approval' as const,
        object_id: approvalId,
        title: 'Review request',
        href: '/approvals',
        last_opened_at: '2026-09-20T10:00:00.000Z',
      },
      {
        object_type: 'task' as const,
        object_id: taskId,
        title: 'Follow up',
        href: `/tasks/${taskId}`,
        last_opened_at: '2026-09-19T10:00:00.000Z',
      },
    ])
    const adapter = new ActivityReadAdapter(
      {
        getRecents,
        searchRecents: vi.fn(),
        getDailyMetrics: vi.fn(async () => []),
        getObjectBehavior: vi.fn(async () => undefined),
      },
      { getFrictionStateForTask: vi.fn(async () => null) }
    )
    const executor = new WorkspaceReadInternalExecutor({
      activity: adapter,
    } as unknown as ReadAdapterRegistry)
    const workspace = canonicalAgentToolSchemas.workspace_read.parse({
      domain: 'activity',
      answer_contract: 'list',
      read_mode: 'recents',
      count: 1,
      question: 'What have I opened recently?',
    })
    // The native tool handler constructs these server-owned routing fields from its parsed input.
    const intent = executor.validateIntent({
      operation: 'read',
      capability_id: WORKSPACE_READ_CAPABILITY_ID,
      entity: 'workspace',
      mode: 'read',
      result_level: 'preview',
      coverage_goal: 'bounded',
      workspace,
      question: workspace.question,
      count: workspace.count,
    } as ToolBrokerIntent)

    const execution = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent,
      traceId: 'native-activity-recents',
      signal: new AbortController().signal,
    })

    expect(getRecents).toHaveBeenCalledTimes(1)
    expect(getRecents).toHaveBeenCalledWith({
      tenantId,
      workspaceId: tenantId,
      userId,
      limit: 2,
    })
    expect(execution).toMatchObject({
      status: 'partial',
      records: [
        {
          ref: `approval:${approvalId}`,
          object_type: 'approval',
          title: 'Review request',
          href: '/approvals',
        },
      ],
      source_refs: [`approval:${approvalId}`],
      returned_count: 1,
      examined_count: 2,
      has_more: true,
      complete_for_request: false,
      negative_claims_allowed: false,
      read_adapter_meta: {
        query_shape: 'activity.recents',
        authority: {
          entity: 'activity',
          source_of_truth: 'activity-intelligence-service',
          tenant_scoped: true,
          read_path: 'canonical_domain_service',
        },
      },
    })
    expect(execution.limitations?.join(' ')).toContain('not a full activity log')

    await expect(
      executor.execute({
        tenantId,
        requestedBy: null,
        intent,
        traceId: 'native-activity-no-user',
        signal: new AbortController().signal,
      })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', field: 'requested_by' })
    expect(getRecents).toHaveBeenCalledTimes(1)
  })

  it('returns an empty result for an accessible approval with no computed profile', async () => {
    const getObjectBehavior = vi.fn(async () => undefined)
    const adapter = new ActivityReadAdapter(
      {
        getRecents: vi.fn(async () => []),
        searchRecents: vi.fn(),
        getDailyMetrics: vi.fn(async () => []),
        getObjectBehavior,
      },
      { getFrictionStateForTask: vi.fn(async () => null) }
    )
    const executor = new WorkspaceReadInternalExecutor({
      activity: adapter,
    } as unknown as ReadAdapterRegistry)
    const workspace = canonicalAgentToolSchemas.workspace_read.parse({
      domain: 'activity',
      answer_contract: 'fact',
      read_mode: 'object_behavior',
      record_ref: `approval:${approvalId}`,
      question: 'What behavior profile is recorded for this approval?',
    })
    const intent = executor.validateIntent({
      operation: 'read',
      capability_id: WORKSPACE_READ_CAPABILITY_ID,
      entity: 'workspace',
      mode: 'read',
      result_level: 'preview',
      coverage_goal: 'bounded',
      workspace,
      question: workspace.question,
    } as ToolBrokerIntent)

    const execution = await executor.execute({
      tenantId,
      requestedBy: userId,
      intent,
      traceId: 'native-activity-approval-profile',
      signal: new AbortController().signal,
    })
    expect(execution.records).toEqual([])
    expect(execution.source_refs).toEqual([`approval:${approvalId}`])
    expect(execution.limitations?.join(' ')).toContain('No computed activity behavior profile')

    expect(getObjectBehavior).toHaveBeenCalledTimes(1)
    expect(getObjectBehavior).toHaveBeenCalledWith(
      tenantId,
      'approval',
      approvalId,
      userId,
      tenantId
    )
  })
})

describe('native activity read through the durable Broker and canonical services', () => {
  const tenantId = '11111111-1111-4111-8111-111111111111'
  const otherTenantId = '99999999-9999-4999-8999-999999999999'
  const userId = '22222222-2222-4222-8222-222222222222'
  const otherUserId = '88888888-8888-4888-8888-888888888888'
  const approvalId = '33333333-3333-4333-8333-333333333333'
  const taskId = '44444444-4444-4444-8444-444444444444'
  const privateThreadId = '55555555-5555-4555-8555-555555555555'
  const foreignApprovalId = '66666666-6666-4666-8666-666666666666'
  const missingApprovalId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const sessionId = '77777777-7777-4777-8777-777777777777'

  afterEach(() => {
    vi.restoreAllMocks()
  })

  function database(queries: CompiledQuery[]): Kysely<Database> {
    const engagement = [
      {
        tenant: tenantId,
        workspace: tenantId,
        user: userId,
        object_type: 'approval',
        object_id: approvalId,
        last_opened_at: new Date('2026-09-20T10:00:00Z'),
      },
      {
        tenant: tenantId,
        workspace: tenantId,
        user: userId,
        object_type: 'chat_thread',
        object_id: privateThreadId,
        last_opened_at: new Date('2026-09-20T09:00:00Z'),
      },
      {
        tenant: tenantId,
        workspace: tenantId,
        user: userId,
        object_type: 'task',
        object_id: taskId,
        last_opened_at: new Date('2026-09-19T10:00:00Z'),
      },
      {
        tenant: otherTenantId,
        workspace: otherTenantId,
        user: userId,
        object_type: 'approval',
        object_id: foreignApprovalId,
        last_opened_at: new Date('2026-09-21T10:00:00Z'),
      },
    ]
    class FixtureDriver extends DummyDriver {
      override async acquireConnection(): Promise<DatabaseConnection> {
        return {
          executeQuery: async <Row>(query: CompiledQuery) => {
            queries.push(query)
            const params = query.parameters
            let rows: Record<string, unknown>[] = []
            if (query.sql.includes('FROM user_object_engagement')) {
              rows = engagement
                .filter(
                  (item) =>
                    item.tenant === params[0] &&
                    item.workspace === params[1] &&
                    item.user === params[2]
                )
                .map(({ object_type, object_id, last_opened_at }) => ({
                  object_type,
                  object_id,
                  last_opened_at,
                }))
            } else if (query.sql.includes('"tool_broker_session"')) {
              rows = [{ status: 'active' }]
            } else if (query.sql.includes('"action_log"')) {
              if (params.includes(tenantId) && params.includes(approvalId)) {
                rows = [{ id: approvalId, intent_json: { payload: { title: 'Review request' } } }]
              }
            } else if (query.sql.includes('"task"')) {
              if (params.includes(tenantId) && params.includes(taskId)) {
                rows = [{ id: taskId, title: 'Follow up' }]
              }
            } else if (query.sql.includes('"chat_threads"')) {
              // This fixture is private and belongs to a different user. Honor the resolver's
              // owner-or-tenant-visible predicate; an unscoped query must not make it visible.
              if (params.includes(otherUserId)) {
                rows = [{ id: privateThreadId, title: 'Private thread' }]
              }
            } else if (query.sql.includes('"object_behavior_profile"')) {
              if (params.includes(tenantId) && params.includes(taskId)) {
                rows = [
                  {
                    object_type: 'task',
                    object_id: taskId,
                    object_title: 'Follow up',
                    view_count: 3,
                    update_count: 1,
                    total_view_duration_ms: 1000,
                    total_active_duration_ms: 900,
                    total_idle_duration_ms: 100,
                    known_friction_reason: 'too_big',
                    recommended_support_level: 2,
                    calculated_at: new Date('2026-09-20T10:00:00Z'),
                  },
                ]
              }
            }
            return { rows: rows as Row[] }
          },
          streamQuery: async function* <Row>() {
            yield { rows: [] as Row[] }
          },
        }
      }
    }
    return new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => new FixtureDriver(),
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })
  }

  function brokerBookkeeping() {
    const read = vi.spyOn(ToolBrokerService.prototype, 'read')
    const execute = vi.spyOn(WorkspaceReadInternalExecutor.prototype, 'execute')
    const adapterRead = vi.spyOn(ActivityReadAdapter.prototype, 'read')
    const recents = vi.spyOn(ActivityIntelligenceService.prototype, 'getRecents')
    const objectBehavior = vi.spyOn(ActivityIntelligenceService.prototype, 'getObjectBehavior')
    const createOrReplay = vi
      .spyOn(ToolBrokerRunService.prototype, 'createOrReplay')
      .mockImplementation(
        async () =>
          ({
            run: { id: 'broker-run-1', trace_id: 'trace-1', status: 'planning', result_json: null },
            fresh: true,
          }) as never
      )
    const transition = vi
      .spyOn(ToolBrokerRunService.prototype, 'transition')
      .mockImplementation(async () => ({}) as never)
    vi.spyOn(ToolBrokerRunService.prototype, 'appendEvent').mockImplementation(
      async () => ({}) as never
    )
    vi.spyOn(ToolBrokerRunService.prototype, 'isCancellationRequested').mockResolvedValue(false)
    vi.spyOn(ToolBrokerSessionService.prototype, 'markBrokerRunActive').mockImplementation(
      async () => ({}) as never
    )
    const attach = vi
      .spyOn(ToolBrokerSessionService.prototype, 'attachBrokerRun')
      .mockImplementation(async () => ({}) as never)
    vi.spyOn(ToolBrokerRolloutService.prototype, 'assertExecutionAllowed').mockImplementation(
      async () =>
        ({
          capability_id: WORKSPACE_READ_CAPABILITY_ID,
          capability_version: '2.0.0',
          managed: false,
          stage: null,
          execution_allowed: true,
          emergency_disabled: false,
          decision_id: null,
          reason: null,
        }) as never
    )
    vi.spyOn(CapabilityGraphSnapshotService.prototype, 'getCurrentSnapshot').mockImplementation(
      async () =>
        ({
          reference: {
            id: 'snapshot-1',
            schema: 'sara.toolbroker.capability-graph.v1',
            graph_hash: '1'.repeat(64),
            manifest_hash: '2'.repeat(64),
            source_fingerprint: '3'.repeat(64),
            generated_at: '2026-09-20T10:00:00Z',
          },
          input_versions: {
            capability_cards: [
              {
                id: WORKSPACE_READ_CAPABILITY_ID,
                version: '2.0.0',
                schema: 'sara.toolbroker.capability-card.v2',
                adapter: { id: 'sara.internal', version: '1.0.0' },
              },
            ],
          },
          snapshot: {
            workspace_read: { available: true, unavailable_reason: null },
            capabilities: [],
            adapter_manifests: [],
            connector_catalog: [],
          },
        }) as never
    )
    return {
      read,
      execute,
      adapterRead,
      recents,
      objectBehavior,
      createOrReplay,
      transition,
      attach,
    }
  }

  function context(db: Kysely<Database>, payload: unknown): CanonicalAgentExecutorContext {
    const data = canonicalAgentToolSchemas.workspace_read.parse(payload)
    return {
      input: {
        tenantId,
        agentId: 'agent-1',
        userId,
        toolName: 'workspace_read',
        payload: data,
        runtime: { toolBrokerSessionId: sessionId },
      },
      db,
      parsed: { data },
    } as CanonicalAgentExecutorContext
  }

  it('5.62 carries the confirmed runtime open-work scope outside the model-facing workspace request', async () => {
    const db = database([])
    const path = brokerBookkeeping()
    path.read.mockResolvedValue({ result: { records: [], provenance: { source_refs: [] } } } as never)
    const threadId = '55555555-5555-4555-8555-555555555555'
    const payload = { domain: 'knowledge', read_mode: 'search', answer_contract: 'research', question: 'What awaits me?' }
    const ctx = context(db, payload)
    ctx.input.runtime = { ...ctx.input.runtime!, chatThreadId: threadId, openWorkChatThreadId: threadId }
    try {
      await executeCanonicalAgentToolBrokerTool(ctx)
      const requested = path.read.mock.calls[0]![0]
      expect(requested).toMatchObject({ chatThreadId: threadId, intent: { open_work_chat_thread_id: threadId } })
      expect(requested.intent.workspace).not.toHaveProperty('open_work_chat_thread_id')
      await executeCanonicalAgentToolBrokerTool(context(db, payload))
      expect(path.read.mock.calls[1]![0].intent).not.toHaveProperty('open_work_chat_thread_id')
    } finally { await db.destroy() }
  })

  it('filename inventory aligns native and normalized page counts while preserving ordinary defaults', async () => {
    const queries: CompiledQuery[] = [], db = database(queries)
    const path = brokerBookkeeping()
    path.read.mockResolvedValue({ result: { records: [], provenance: { source_refs: [] } } } as never)
    const projection = { domain: 'document', read_mode: 'enumeration', answer_contract: 'list',
      document_projection: 'filename_inventory', inventory_page_size: 105 }
    try {
      await executeCanonicalAgentToolBrokerTool(context(db, projection))
      const request = path.read.mock.calls[0][0]
      expect(request.intent).toMatchObject({ document_result_time_zone: expect.any(String), count: 105, workspace: { count: 105, document_projection: 'filename_inventory', inventory_page_size: 105 } })
      const executor = new WorkspaceReadInternalExecutor({ document: {} } as unknown as ReadAdapterRegistry)
      expect(executor.validateIntent(request.intent)).toMatchObject({ count: 105, workspace: { count: 105 } })
      expect(() => executor.validateIntent({ ...request.intent, workspace: { ...request.intent.workspace, count: 106, inventory_page_size: 106 } }))
        .toThrow('count must be between 1 and 105')
      expect(() => executor.validateIntent({ ...request.intent, workspace: { ...request.intent.workspace, count: 100, inventory_page_size: 105 } }))
        .toThrow('inventory_page_size must equal count')
      await executeCanonicalAgentToolBrokerTool(context(db, { domain: 'document', read_mode: 'enumeration', answer_contract: 'list' }))
      expect(path.read.mock.calls[1][0].intent.count).toBe(25)
      expect(() => executor.validateIntent({ ...request.intent, workspace: { domain: 'document', read_mode: 'enumeration', answer_contract: 'list', count: 101 } }))
        .toThrow('count must be between 1 and 100')
      const mismatch = JSON.parse((await executeCanonicalAgentToolBrokerTool(context(db, { ...projection, count: 100 })))!)
      expect(mismatch).toHaveProperty('error_code')
      expect(path.read).toHaveBeenCalledTimes(2)
    } finally { await db.destroy() }
  })

  it('routes native recents through Broker run/session bookkeeping into the real scoped activity query and resolver', async () => {
    const queries: CompiledQuery[] = []
    const db = database(queries)
    const path = brokerBookkeeping()
    try {
      const result = JSON.parse(
        (await executeCanonicalAgentToolBrokerTool(
          context(db, {
            domain: 'activity',
            answer_contract: 'list',
            read_mode: 'recents',
            count: 1,
            question: 'What have I opened recently?',
          })
        ))!
      )
      expect(path.read).toHaveBeenCalledOnce()
      expect(path.execute).toHaveBeenCalledOnce()
      expect(path.adapterRead).toHaveBeenCalledOnce()
      expect(path.recents).toHaveBeenCalledOnce()
      expect(path.createOrReplay).toHaveBeenCalledOnce()
      expect(path.transition).toHaveBeenCalledWith(expect.objectContaining({ to: 'partial' }))
      expect(path.attach).toHaveBeenCalledOnce()
      expect(path.read.mock.calls[0]?.[0]).toMatchObject({
        tenantId,
        requestedBy: userId,
        toolBrokerSessionId: sessionId,
        intent: {
          capability_id: WORKSPACE_READ_CAPABILITY_ID,
          workspace: { domain: 'activity', read_mode: 'recents', count: 1 },
        },
      })
      expect(result.tool_broker_session_id).toBe(sessionId)
      expect(result.result.records).toEqual([
        expect.objectContaining({
          ref: `approval:${approvalId}`,
          title: 'Review request',
          href: `/approvals?approval=${approvalId}`,
        }),
      ])
      expect(result.result.coverage).toMatchObject({
        has_more: true,
        negative_claims_allowed: false,
      })
      expect(JSON.stringify(result)).not.toContain('Private thread')
      expect(JSON.stringify(result)).not.toContain(foreignApprovalId)
      const engagementQuery = queries.find((query) =>
        query.sql.includes('FROM user_object_engagement')
      )!
      expect(engagementQuery.sql).toContain('tenant_id = $1')
      expect(engagementQuery.sql).toContain('workspace_id = $2')
      expect(engagementQuery.sql).toContain('user_id = $3')
      expect(engagementQuery.parameters.slice(0, 3)).toEqual([tenantId, tenantId, userId])
      const privateQuery = queries.find((query) => query.sql.includes('"chat_threads"'))!
      expect(privateQuery.sql).toContain('"tenant_id" =')
      expect(privateQuery.sql).toContain('"owner_user_id" =')
      expect(privateQuery.sql).toContain('"visibility" =')
    } finally {
      await db.destroy()
    }
  })

  it('returns the same generic full refusal for private and foreign profiles, but an empty result for accessible uncomputed profiles', async () => {
    const queries: CompiledQuery[] = []
    const db = database(queries)
    const path = brokerBookkeeping()
    try {
      const refusals = []
      for (const record_ref of [
        `chat_thread:${privateThreadId}`,
        `approval:${foreignApprovalId}`,
        `approval:${missingApprovalId}`,
      ]) {
        const result = JSON.parse(
          (await executeCanonicalAgentToolBrokerTool(
            context(db, {
              domain: 'activity',
              answer_contract: 'fact',
              read_mode: 'object_behavior',
              record_ref,
              question: 'What is this object activity profile?',
            })
          ))!
        )
        expect(result).toMatchObject({
          error_code: 'NOT_FOUND',
          detected: { broker_error_code: 'RESOURCE_UNAVAILABLE', entity: 'activity' },
          runtime_retryable: false,
        })
        expect(result).not.toHaveProperty('result')
        expect(result).not.toHaveProperty('source_refs')
        expect(JSON.stringify(result)).not.toContain(record_ref)
        expect(JSON.stringify(result)).not.toContain('Private thread')
        expect(JSON.stringify(result)).not.toContain(
          'No activity behavior profile has been computed'
        )
        refusals.push(result)
      }
      expect(refusals[1]).toEqual(refusals[0])
      expect(refusals[2]).toEqual(refusals[0])
      const accessible = JSON.parse(
        (await executeCanonicalAgentToolBrokerTool(
          context(db, {
            domain: 'activity',
            answer_contract: 'fact',
            read_mode: 'object_behavior',
            record_ref: `approval:${approvalId}`,
            question: 'What is this object activity profile?',
          })
        ))!
      )
      expect(accessible).not.toHaveProperty('error_code')
      expect(accessible.result.records).toEqual([])
      expect(accessible.result.coverage).toMatchObject({
        returned_count: 0,
        negative_claims_allowed: true,
      })
      expect(JSON.stringify(accessible)).toContain('No computed activity behavior profile')
      const present = JSON.parse(
        (await executeCanonicalAgentToolBrokerTool(
          context(db, {
            domain: 'activity',
            answer_contract: 'fact',
            read_mode: 'object_behavior',
            record_ref: `task:${taskId}`,
            question: 'What is this task activity profile?',
          })
        ))!
      )
      expect(present.result.records).toEqual([
        expect.objectContaining({
          ref: `task:${taskId}`,
          view_count: 3,
          known_friction_reason: 'too_big',
        }),
      ])
      expect(path.read).toHaveBeenCalledTimes(5)
      expect(path.execute).toHaveBeenCalledTimes(5)
      expect(path.adapterRead).toHaveBeenCalledTimes(5)
      expect(path.objectBehavior).toHaveBeenCalledTimes(5)
      expect(
        queries.filter((query) => query.sql.includes('"object_behavior_profile"'))
      ).toHaveLength(2)
      const foreignQuery = queries.find((query) => query.sql.includes('"action_log"'))!
      expect(foreignQuery.parameters).toContain(tenantId)
      expect(foreignQuery.parameters).toContain(foreignApprovalId)
      expect(foreignQuery.sql).toContain('"tenant_id" =')
    } finally {
      await db.destroy()
    }
  })
})

const BASE_EMAIL_DIMENSIONS: EmailQueryDimensionsV1 = {
  version: 'EmailQueryDimensionsV1',
  subject: 'participant',
  participant_role: 'sender',
  direction: 'received',
  temporal_scope: {
    kind: 'recency',
    from: null,
    to: null,
    order_by: 'newest_first',
  },
  claim_evidence_intent: {
    answer_contract: 'fact',
    required_evidence_classes: ['email_message_metadata'],
  },
}

describe('the canonical email query-dimension comparator', () => {
  it.each<{
    name: string
    requested: EmailQueryDimensionsV1
    candidate: EmailQueryDimensionsV1
    substitution: EmailQuerySubstitutionClass
  }>([
    {
      name: 'recipient to sender',
      requested: { ...BASE_EMAIL_DIMENSIONS, participant_role: 'recipient' },
      candidate: BASE_EMAIL_DIMENSIONS,
      substitution: 'recipient_to_sender',
    },
    {
      name: 'received to sent',
      requested: BASE_EMAIL_DIMENSIONS,
      candidate: { ...BASE_EMAIL_DIMENSIONS, direction: 'sent' },
      substitution: 'received_to_sent',
    },
    {
      name: 'mailbox to participant',
      requested: {
        ...BASE_EMAIL_DIMENSIONS,
        subject: 'mailbox',
        participant_role: 'not_applicable',
      },
      candidate: {
        ...BASE_EMAIL_DIMENSIONS,
        participant_role: 'not_applicable',
      },
      substitution: 'mailbox_to_participant',
    },
    {
      name: 'any to sender',
      requested: { ...BASE_EMAIL_DIMENSIONS, participant_role: 'any' },
      candidate: BASE_EMAIL_DIMENSIONS,
      substitution: 'any_to_sender',
    },
  ])('classifies $name as different_question', ({ requested, candidate, substitution }) => {
    expect(compareEmailQueryDimensions(requested, candidate)).toMatchObject({
      classification: 'different_question',
      substitutions: [substitution],
      changed_dimensions: [
        substitution === 'mailbox_to_participant'
          ? 'subject'
          : substitution === 'received_to_sent'
            ? 'direction'
            : 'participant_role',
      ],
      requested,
      candidate,
    })
  })

  it('keeps an adjacent, unapproved temporal substitution explicitly unclassified', () => {
    const comparison = compareEmailQueryDimensions(BASE_EMAIL_DIMENSIONS, {
      ...BASE_EMAIL_DIMENSIONS,
      temporal_scope: { ...BASE_EMAIL_DIMENSIONS.temporal_scope, order_by: 'relevance' },
    })

    expect(comparison).toMatchObject({
      classification: 'unclassified_change',
      substitutions: [],
      changed_dimensions: ['temporal_scope'],
    })
  })
})

describe('workspace email semantic admission', () => {
  function emailIntent(role: 'sender' | 'recipient' | 'any' | undefined): ToolBrokerIntent {
    return {
      operation: 'read',
      capability_id: WORKSPACE_READ_CAPABILITY_ID,
      entity: 'workspace',
      mode: 'read',
      result_level: 'preview',
      workspace: {
        domain: 'email',
        answer_contract: 'fact',
        participants: [{ name: 'Nora', ...(role ? { role } : {}) }],
        direction: 'inbound',
        order_by: 'newest_first',
        question: 'What was the latest email I received from Nora?',
      },
    }
  }

  it.each([
    ['recipient', 'recipient'],
    ['explicit any', 'any'],
    ['omitted role', undefined],
    ['sender', 'sender'],
  ] as const)('does not change %s execution behavior at validateIntent', (_name, role) => {
    const registryRead = vi.fn()
    const executor = new WorkspaceReadInternalExecutor({
      email: { read: registryRead },
    } as unknown as ReadAdapterRegistry)
    const validated = executor.validateIntent(emailIntent(role))

    expect(validated.workspace).toMatchObject({
      domain: 'email',
      participants: [{ name: 'Nora', ...(role ? { role } : {}) }],
    })
    expect(registryRead).not.toHaveBeenCalled()
  })

  it.each([
    ['USEFUL_PARTIAL', true, 'partial'],
    ['INSUFFICIENT', true, 'partial'],
    ['AUTHORITATIVE', false, 'partial'],
    ['AUTHORITATIVE', true, 'success'],
  ] as const)(
    'reports %s answerability with complete_for_request=%s as %s without losing the adapter envelope',
    async (answerability, completeForRequest, expectedStatus) => {
      const records = [{ ref: 'email_message:message-1', subject: 'Kept result' }]
      const sourceRefs = ['email_message:message-1']
      const limitations = ['A measured limitation that must survive.']
      const continuation = {
        supported: true,
        token: 'opaque-continuation-token',
      }
      const meta = {
        source_refs: sourceRefs,
        coverage: {
          complete_for_request: completeForRequest,
          has_more: !completeForRequest,
          examined_count: completeForRequest ? 1 : 2,
          returned_count: 1,
          negative_claims_allowed: false,
          predicate_exhausted: completeForRequest,
        },
        limitations,
        authority: {
          entity: 'email_message',
          source_of_truth: 'email_message',
          tenant_scoped: true as const,
          read_path: 'canonical_domain_service' as const,
        },
        query_shape: 'email.sender_recency',
        continuation,
        answerability: {
          answer_contract: 'fact' as const,
          executed_shape: 'email.sender_recency',
          answerability,
          reason_code: 'status_truth_fixture',
          directive: answerability === 'INSUFFICIENT' ? 'Ask a narrower question.' : null,
          resolution: null,
        },
      }
      const registryRead = vi.fn(async () => ({ records, meta }))
      const executor = new WorkspaceReadInternalExecutor({
        email: { read: registryRead },
      } as unknown as ReadAdapterRegistry)
      const intent = executor.validateIntent(emailIntent('sender'))

      const execution = await executor.execute({
        tenantId: '11111111-1111-4111-8111-111111111111',
        requestedBy: '22222222-2222-4222-8222-222222222222',
        intent,
        traceId: 'trace-p19-workspace-status-truth',
        signal: new AbortController().signal,
      })

      expect(execution.status).toBe(expectedStatus)
      expect(execution.records).toBe(records)
      expect(execution.source_refs).toBe(sourceRefs)
      expect(execution.limitations).toBe(limitations)
      expect(execution.read_adapter_meta).toBe(meta)
      expect(execution.read_adapter_meta?.continuation).toBe(continuation)
    }
  )

  it.each([
    {
      name: 'recipient to sender',
      comparison: compareEmailQueryDimensions(
        { ...BASE_EMAIL_DIMENSIONS, participant_role: 'recipient' },
        BASE_EMAIL_DIMENSIONS
      ),
      field: 'participants[].role',
    },
    {
      name: 'received to sent',
      comparison: compareEmailQueryDimensions(BASE_EMAIL_DIMENSIONS, {
        ...BASE_EMAIL_DIMENSIONS,
        direction: 'sent',
      }),
      field: 'direction',
    },
    {
      name: 'mailbox to participant',
      comparison: compareEmailQueryDimensions(
        {
          ...BASE_EMAIL_DIMENSIONS,
          subject: 'mailbox',
          participant_role: 'not_applicable',
        },
        { ...BASE_EMAIL_DIMENSIONS, participant_role: 'not_applicable' }
      ),
      field: 'participants',
    },
    {
      name: 'an adjacent unclassified change',
      comparison: compareEmailQueryDimensions(BASE_EMAIL_DIMENSIONS, {
        ...BASE_EMAIL_DIMENSIONS,
        temporal_scope: { ...BASE_EMAIL_DIMENSIONS.temporal_scope, order_by: 'relevance' },
      }),
      field: null,
    },
    {
      name: 'two changed dimensions',
      comparison: compareEmailQueryDimensions(
        {
          ...BASE_EMAIL_DIMENSIONS,
          subject: 'mailbox',
          participant_role: 'not_applicable',
          direction: 'received',
        },
        {
          ...BASE_EMAIL_DIMENSIONS,
          participant_role: 'not_applicable',
          direction: 'sent',
        }
      ),
      field: null,
    },
  ])(
    'preserves $name classification with only a truthful single field',
    async ({ comparison, field }) => {
      const registryRead = vi
        .fn()
        .mockRejectedValue(
          new ReadAdapterRequestError(
            'invalid_request',
            'The sender-only candidate is a different question.',
            comparison
          )
        )
      const executor = new WorkspaceReadInternalExecutor({
        email: { read: registryRead },
      } as unknown as ReadAdapterRegistry)
      const validated = executor.validateIntent(emailIntent('recipient'))

      await expect(
        executor.execute({
          tenantId: '11111111-1111-4111-8111-111111111111',
          requestedBy: '22222222-2222-4222-8222-222222222222',
          intent: validated,
          traceId: 'trace-p08-email-dimensions',
          signal: new AbortController().signal,
        })
      ).rejects.toMatchObject({
        code: 'INVALID_ARGUMENT',
        field,
        runtime_retryable: false,
        safe_details: { email_query_dimension_comparison: comparison },
      })
      expect(registryRead).toHaveBeenCalledTimes(1)
    }
  )

  it('AR04-AC02 turns a foreign email_cursor into a typed restart through the real adapter', async () => {
    // A token minted for one workspace user, presented by another in the same tenant. The Broker
    // names the field and the closed reason, and no record and no token text reach the model.
    const tenantId = '11111111-1111-4111-8111-111111111111'
    const owner = '22222222-2222-4222-8222-222222222222'
    const other = '33333333-3333-4333-8333-333333333333'
    const token = encodeReadCursor({
      scope: { tenantId, actorId: owner },
      adapter: 'email',
      shape: 'email.sender_recency',
      binding: 'minted-for-the-owner',
      position: { at: '2026-09-01T08:00:00.000Z', id: '44444444-4444-4444-8444-444444444444' },
    })
    const senderRecency = vi.fn()
    const executor = new WorkspaceReadInternalExecutor({
      email: new EmailReadAdapter({ senderRecency } as never),
    } as unknown as ReadAdapterRegistry)
    const intent = executor.validateIntent({
      ...emailIntent('sender'),
      workspace: {
        ...emailIntent('sender').workspace!,
        answer_contract: 'list',
        email_cursor: token,
      },
    } as ToolBrokerIntent)

    const thrown = await executor
      .execute({
        tenantId,
        requestedBy: other,
        intent,
        traceId: 'trace-ar04-foreign-cursor',
        signal: new AbortController().signal,
      })
      .then(
        () => null,
        (error: unknown) => error
      )

    expect(thrown).toBeInstanceOf(ToolBrokerError)
    expect(thrown).toMatchObject({
      code: 'INVALID_ARGUMENT',
      field: 'email_cursor',
      error_class: 'STALE_CURSOR',
      runtime_retryable: false,
      safe_details: { error_code: 'STALE_CURSOR', reason: 'unverified', restart_required: true },
    })
    expect(JSON.stringify(thrown)).not.toContain(token)
    expect(senderRecency).not.toHaveBeenCalled()
  })
})

it('carries an unresolved conversation read through the real workspace and bounded model result', async () => {
  const predicateFacts = {
    requested: {
      participants: [{ name: 'Example Sender', role: 'sender' }],
      topic_terms: ['Project Cedar', 'share'],
    },
    executed: null,
    unserved_fields: ['participants'],
  }
  const result = buildReadAdapterResult({
    records: [],
    sourceRefs: [],
    examinedCount: 0,
    hasMore: false,
    predicateExhausted: false,
    negativeClaimsAllowed: false,
    authority: {
      entity: 'email_message',
      source_of_truth: 'email_message',
      tenant_scoped: true,
      read_path: 'canonical_domain_service',
    },
    queryShape: 'email.sender_recency',
    answerContract: 'fact',
    resolution: {
      input_kind: 'name',
      method: 'person_book',
      outcome: 'unresolved',
      matched_person_count: 0,
      address_count: 0,
      alternatives_count: 0,
    },
    predicateFacts,
  })
  const executor = new WorkspaceReadInternalExecutor({
    email: { read: vi.fn(async () => result) },
  } as unknown as ReadAdapterRegistry)
  const intent = executor.validateIntent({
    operation: 'read',
    entity: 'workspace',
    mode: 'read',
    result_level: 'preview',
    count: 10,
    workspace: {
      domain: 'email',
      answer_contract: 'fact',
      participants: [{ name: 'Example Sender', role: 'sender' }],
      count: 10,
    },
  } as ToolBrokerIntent)
  const execution = await executor.execute({
    tenantId: '11111111-1111-4111-8111-111111111111',
    requestedBy: '22222222-2222-4222-8222-222222222222',
    intent,
    traceId: 'conversation-read-truth',
    signal: new AbortController().signal,
  })
  const normalized = buildInternalReadResult({
    intent,
    execution,
    traceId: 'conversation-read-truth',
    adapter: { id: 'sara.workspace-read', version: '2.0.0' },
    resource: 'sara.workspace-read',
  })
  expect(normalized.coverage).toMatchObject({
    status: 'unknown',
    completeness: 'unknown',
    negative_claims_allowed: false,
  })
  expect(normalized.read_adapter_meta?.predicate_facts).toEqual(predicateFacts)
  const delivered = JSON.parse(
    enforceCanonicalAgentToolResultBudget({
      toolName: 'workspace_read',
      result: JSON.stringify({ result: normalized, unrelated_large_payload: 'x'.repeat(20000) }),
      maxResultBytes: 4096,
    })
  )
  expect(delivered.coverage.status).toBe('unknown')
  expect(delivered.answerability.reason_code).toBe('resolution_unresolved')
  expect(delivered.predicate_facts).toEqual(predicateFacts)
})

// Review of #1292: a user the gateway cannot scope to is a typed execution-context refusal,
// never an internal error and never a read.
it('maps a mailbox-scope refusal to INVALID_EXECUTION_CONTEXT at the workspace email door', async () => {
  const gateway = {
    senderRecency: vi.fn(),
    participantThreadRecency: vi.fn(),
    messageDetail: vi.fn(),
    search: vi.fn(),
  }
  const workspaceExecutor = new WorkspaceReadInternalExecutor({
    email: new EmailReadAdapter(gateway as any),
  } as unknown as ReadAdapterRegistry)
  const workspace = canonicalAgentToolSchemas.workspace_read.parse({
    domain: 'email',
    answer_contract: 'fact',
    participants: [{ name: 'Nora Sonntag' }],
    count: 1,
    question: 'When did Nora last write?',
  })
  const intent = workspaceExecutor.validateIntent({
    operation: 'read',
    capability_id: WORKSPACE_READ_CAPABILITY_ID,
    entity: 'workspace',
    mode: 'read',
    result_level: 'preview',
    coverage_goal: 'bounded',
    workspace,
    question: workspace.question,
    count: workspace.count,
  } as ToolBrokerIntent)
  await expect(
    workspaceExecutor.execute({
      tenantId: '11111111-1111-4111-8111-111111111111',
      requestedBy: 'not-a-user',
      intent,
      traceId: 'workspace-scope-refusal',
      signal: new AbortController().signal,
    })
  ).rejects.toMatchObject({ code: 'INVALID_EXECUTION_CONTEXT' })
  expect(gateway.senderRecency).not.toHaveBeenCalled()
})

it('5.62 passes open-work note scope only from server intent bound to the current runtime thread', async () => {
  const threadId = '55555555-5555-4555-8555-555555555555'
  const read = vi.fn(async (_input: unknown) => buildReadAdapterResult({ records: [], sourceRefs: [], examinedCount: 0,
    hasMore: false, predicateExhausted: false, negativeClaimsAllowed: false,
    authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit_head', tenant_scoped: true, read_path: 'canonical_domain_service' },
    queryShape: 'knowledge.atomic_search', answerContract: 'research' }))
  const executor = new WorkspaceReadInternalExecutor({ knowledge: { entity: 'atomic_unit', read } } as unknown as ReadAdapterRegistry)
  const workspace = canonicalAgentToolSchemas.workspace_read.parse({ domain: 'knowledge', read_mode: 'search',
    answer_contract: 'research', question: 'What awaits me?' })
  const intent = executor.validateIntent({ operation: 'read', capability_id: WORKSPACE_READ_CAPABILITY_ID,
    entity: 'workspace', mode: 'read', result_level: 'preview', workspace,
    open_work_chat_thread_id: threadId } as ToolBrokerIntent)
  const execute = (chatThreadId: string | undefined) => executor.execute({ tenantId: '11111111-1111-4111-8111-111111111111',
    requestedBy: '22222222-2222-4222-8222-222222222222', chatThreadId, intent,
    traceId: 'open-work-note-scope', signal: new AbortController().signal })
  await execute(threadId)
  expect(read.mock.calls[0]![0]).toMatchObject({ openWorkChatThreadId: threadId })
  await execute(undefined)
  expect(read.mock.calls[1]![0]).not.toHaveProperty('openWorkChatThreadId')
  expect(canonicalAgentToolSchemas.workspace_read.safeParse({ ...workspace, open_work_chat_thread_id: threadId }).success).toBe(false)
})
