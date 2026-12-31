import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  evidenceResearchAmendRequestKey,
  evidenceResearchCancelRequestKey,
  evidenceResearchFinishNowRequestKey,
  evidenceResearchProvideInputRequestKey,
  evidenceResearchRunAccessGranted,
  evidenceResearchRoutes,
  serializeEvidenceResearchRun,
} from './evidence-research'
import {
  EvidenceResearchRunService,
  evidenceResearchRunService,
  evidenceResearchEventDisplay,
} from '../services/EvidenceResearchRunService'
import { EvidenceReopenError } from '../workplanner/EvidenceReopen'

function request(input: {
  userId: string
  tenantId?: string | null
  tenantRole?: string | null
  platformAdmin?: boolean
}) {
  return {
    tenantId: input.tenantId ?? 'tenant-1',
    tenantRole: input.tenantRole ?? 'member',
    isPlatformAdmin: input.platformAdmin === true,
    user: {
      id: input.userId,
      tenant_id: input.tenantId ?? 'tenant-1',
      tenant_role: input.tenantRole ?? 'member',
      is_platform_admin: input.platformAdmin === true,
    },
  }
}

type RouteHandler = (request: any, reply: any) => Promise<unknown>

async function captureCoverageHandler(): Promise<RouteHandler> {
  const routes: Array<{ path: string; handler: RouteHandler }> = []
  const fastify = {
    get: (path: string, _options: unknown, handler: RouteHandler) => routes.push({ path, handler }),
    post: (path: string, _options: unknown, handler: RouteHandler) =>
      routes.push({ path, handler }),
  }
  await evidenceResearchRoutes(fastify as any)
  const route = routes.find(({ path }) => path === '/api/evidence-research/runs/:id/coverage')
  if (!route) throw new Error('Coverage route was not registered.')
  return route.handler
}

async function captureControlHandler(): Promise<RouteHandler> {
  const routes: Array<{ path: string; handler: RouteHandler }> = []
  const fastify = {
    get: (path: string, _options: unknown, handler: RouteHandler) => routes.push({ path, handler }),
    post: (path: string, _options: unknown, handler: RouteHandler) =>
      routes.push({ path, handler }),
  }
  await evidenceResearchRoutes(fastify as any)
  const route = routes.find(({ path }) => path === '/api/evidence-research/runs/:id/control')
  if (!route) throw new Error('Control route was not registered.')
  return route.handler
}

function replyStub() {
  const reply: any = {
    statusCode: 200,
    payload: undefined,
    status(code: number) {
      this.statusCode = code
      return this
    },
    send(payload: unknown) {
      this.payload = payload
      return payload
    },
    header() {
      return this
    },
  }
  return reply
}

describe('persisted Research lifecycle on the authorized read', () => {
  it.each(['running', 'completed', 'cancelled', 'failed'])(
    'keeps persisted %s despite a contradictory Planner status, without another Research read or write',
    async (status) => {
      const updatedAt = new Date('2026-10-27T10:44:00.000Z')
      const storedInterim = {
        findings: Array.from({ length: 64 }, (_, index) => ({ finding_kind: index < 17 ? 'fact' : 'limitation', summary: `Befund ${index}` })),
        finding_count_omitted: 559,
        chat_report: { schema: 'sara.evidence-research.final-pack.v2', answer: 'Gespeicherter geprüfter Bericht' },
      }
      const startedAt = new Date('2026-10-27T09:00:00.000Z')
      const completedAt = status === 'running' ? null : updatedAt
      const row = {
        id: 'run-1', tenant_id: 'tenant-1', status,
        started_at: startedAt, completed_at: completedAt,
        interim_result_json: storedInterim,
        status_message: 'Gespeicherter Forschungsstand',
        progress_label: 'Quellen werden geprüft', progress_key: 'running',
        updated_at: updatedAt, coverage_status: 'in_progress',
        coverage_goal: 'exhaustive', coverage_json: {}, result_json: {}, input_json: {},
        workplanner_run_id: 'planner-1', execution_strategy: 'workplanner_v2',
      }
      const queries: Array<{ table: string; where: unknown[][] }> = []
      const db: any = {
        selectFrom(table: string) {
          const query = { table, where: [] as unknown[][] }
          queries.push(query)
          const builder: any = {}
          const join: any = { onRef: () => join }
          for (const key of ['selectAll', 'select', 'orderBy', 'whereRef']) builder[key] = () => builder
          builder.innerJoin = (_table: string, bind: (join: any) => unknown) => {
            bind(join)
            return builder
          }
          builder.where = (...args: unknown[]) => { query.where.push(args); return builder }
          builder.executeTakeFirst = async () => table === 'evidence_research_run' ? row
            : table === 'workplanner_run' ? {
              status: status === 'failed' ? 'running' : 'failed',
              status_message: 'Widersprechender Planner-Stand',
            } : undefined
          builder.execute = async () => []
          return builder
        },
        updateTable: vi.fn(() => { throw new Error('GET must not write') }),
      }
      const store = {
        findingAuditCounts: vi.fn(async () => ({ scope_revision: 0,
          messages_checked: 545, messages_with_indexed_participants: 542,
          messages_without_indexed_participants: 3, result_findings: 78 })),
        deriveCoverage: vi.fn(async () => ({ status: 'in_progress' })),
        projectWorkPlannerRun: vi.fn(() => { throw new Error('GET must not reconcile') }),
      }
      const service = new EvidenceResearchRunService(db, {} as any, {} as any, store as any)
      const result = await service.getRun('tenant-1', 'run-1', { readOnly: true })
      const serialized = serializeEvidenceResearchRun(result)
      expect(serialized).toMatchObject({
        status, status_message: row.status_message, coverage_status: row.coverage_status,
        persisted_state: { status, progress_label: row.progress_label, updated_at: updatedAt.toISOString() },
      })
      if (status === 'running') expect(serialized.status_label).toBe('läuft')
      expect(queries.filter(query => query.table === 'evidence_research_run')).toHaveLength(1)
      expect(queries[0]!.where).toEqual([['tenant_id', '=', 'tenant-1'], ['id', '=', 'run-1']])
      expect(db.updateTable).not.toHaveBeenCalled()
      expect(store.projectWorkPlannerRun).not.toHaveBeenCalled()
      expect(store.findingAuditCounts).toHaveBeenCalledWith('tenant-1', 'run-1', 0)
      expect(serialized.interim_result).toMatchObject({
        coverage_audit: { scope_revision: 0, messages_checked: 545,
          messages_with_indexed_participants: 542, messages_without_indexed_participants: 3 },
        finding_count_omitted: 14,
      })
      expect(result?.started_at).toBe(startedAt)
      expect(result?.completed_at).toBe(completedAt)
      expect(result?.updated_at).toBe(updatedAt)
      expect((result?.interim_result_json as any)?.chat_report).toBe(storedInterim.chat_report)
      expect(row.interim_result_json).toBe(storedInterim)
      expect(row.interim_result_json.finding_count_omitted).toBe(559)
      if (status === 'completed') {
        const currentAudit = { scope_revision: 0, messages_checked: 545,
          messages_with_indexed_participants: 542, messages_without_indexed_participants: 3 }
        row.interim_result_json = { ...storedInterim, coverage_audit: currentAudit,
          finding_count_omitted: 14 } as typeof storedInterim
        store.findingAuditCounts.mockClear()
        await service.getRun('tenant-1', 'run-1', { readOnly: true })
        expect(store.findingAuditCounts).not.toHaveBeenCalled()
        row.interim_result_json = { ...storedInterim, coverage_audit: { ...currentAudit, scope_revision: 1 } } as typeof storedInterim
        await service.getRun('tenant-1', 'run-1', { readOnly: true })
        expect(store.findingAuditCounts).toHaveBeenCalledWith('tenant-1', 'run-1', 0)
        row.interim_result_json = { ...storedInterim, coverage_audit: { ...currentAudit, messages_checked: 1 } } as typeof storedInterim
        await service.getRun('tenant-1', 'run-1', { readOnly: true })
        expect(store.findingAuditCounts).toHaveBeenCalledTimes(2)
        expect(db.updateTable).not.toHaveBeenCalled()
      }
    }
  )
})

describe('persisted source reopen response', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  async function invoke() {
    const routes: Array<{ path: string; handler: RouteHandler }> = []
    const capture = (path: string, _options: unknown, handler: RouteHandler) =>
      routes.push({ path, handler })
    await evidenceResearchRoutes({ get: capture, post: capture } as any)
    const handler = routes.find(
      ({ path }) => path === '/api/evidence-research/runs/:id/sources/:refId'
    )!.handler
    const reply = replyStub()
    await handler(
      {
        ...request({ userId: 'owner' }),
        params: { id: '11111111-1111-4111-8111-111111111111', refId: 'email_message:message' },
        query: { revision: 'pinned-revision' },
      },
      reply
    )
    return reply
  }

  it('labels an exact verified reread without changing the pinned revision or content', async () => {
    vi.spyOn(evidenceResearchRunService, 'reopenPersistedEvidence').mockResolvedValue({
      bytes: new TextEncoder().encode('exact source'),
      revision: 'pinned-revision',
      sourceScope: 'pinned-scope',
      backing: 're-read-verified',
      complete: true,
      limitations: [],
    })
    const reply = await invoke()
    expect(reply.statusCode).toBe(200)
    expect(reply.payload).toMatchObject({
      backing: 're-read-verified',
      revision: 'pinned-revision',
      content_base64: Buffer.from('exact source').toString('base64'),
    })
  })

  it.each([false, true])(
    'keeps the original unavailable and exposes newer readability only when verified: %s',
    async (newerReadable) => {
      vi.spyOn(evidenceResearchRunService, 'reopenPersistedEvidence').mockRejectedValue(
        new EvidenceReopenError('ORIGINAL_UNAVAILABLE', newerReadable)
      )
      const reply = await invoke()
      expect(reply.statusCode).toBe(410)
      expect(reply.payload).toEqual({
        error: {
          code: 'ORIGINAL_UNAVAILABLE',
          ...(newerReadable ? { newer_revision_readable: true } : {}),
        },
      })
    }
  )

  it('preserves the inaccessible-source denial without revealing current readability', async () => {
    vi.spyOn(evidenceResearchRunService, 'reopenPersistedEvidence').mockRejectedValue(
      new EvidenceReopenError('EVIDENCE_NOT_ACCESSIBLE')
    )
    const reply = await invoke()
    expect(reply.statusCode).toBe(403)
    expect(reply.payload).toEqual({ error: { code: 'EVIDENCE_NOT_ACCESSIBLE' } })
  })
})

describe('Evidence Research route authorization', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('bounds long idempotency nonces without truncation or operation collisions', () => {
    const nonce = 'x'.repeat(160)
    const first = evidenceResearchCancelRequestKey('operation-a', nonce, 'req-1')
    expect(first).toBe(evidenceResearchCancelRequestKey('operation-a', nonce, 'req-2'))
    expect(first).not.toBe(evidenceResearchCancelRequestKey('operation-b', nonce, 'req-1'))
    expect(first.length).toBeLessThanOrEqual(200)
    expect(first).toMatch(/^evidence-research-cancel:operation-a:[0-9a-f]{64}$/)
  })

  it('namespaces bounded amend request keys by operation', () => {
    const first = evidenceResearchAmendRequestKey('operation-a', 'client-key')
    expect(first).toBe('evidence-research-amend:operation-a:client-key')
    expect(first).not.toBe(evidenceResearchAmendRequestKey('operation-b', 'client-key'))
    expect(evidenceResearchAmendRequestKey('operation-a', 'x'.repeat(160))).toMatch(
      /^evidence-research-amend:operation-a:[0-9a-f]{64}$/
    )
    expect(evidenceResearchAmendRequestKey('operation-a', 'x'.repeat(160)).length).toBeLessThan(200)
  })

  it('namespaces finish-now keys and exposes the persisted control receipt flat', async () => {
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      tenant_id: 'tenant-1',
      user_id: 'owner',
      execution_strategy: 'workplanner_v2',
      status: 'running',
      sources_json: [],
    }
    expect(evidenceResearchFinishNowRequestKey(run.id, 'key')).toBe(
      `evidence-research-finish-now:${run.id}:key`
    )
    const receipt = {
      commandId: 'command-1',
      kind: 'finish_now' as const,
      state: 'applied' as const,
      expectedVersion: 5,
      acceptedVersion: 6,
      requestKey: evidenceResearchFinishNowRequestKey(run.id, 'key'),
    }
    vi.spyOn(evidenceResearchRunService, 'getRun').mockResolvedValue(run as any)
    const finishNow = vi
      .spyOn(evidenceResearchRunService, 'finishNow')
      .mockResolvedValue({ run: run as any, receipt: receipt as any })
    const handler = await captureControlHandler()
    const reply = replyStub()
    await handler(
      {
        ...request({ userId: 'owner' }),
        params: { id: run.id },
        body: {
          schema: 'sara.research-control.v1',
          requestKey: 'key',
          expectedVersion: 5,
          payload: { kind: 'finish_now' },
        },
      },
      reply
    )
    expect(finishNow).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: run.id,
        actorId: 'owner',
        requestKey: receipt.requestKey,
        expectedVersion: 5,
      })
    )
    expect(finishNow.mock.calls[0]?.[0].authorizeCurrentOwner('owner')).toBe(true)
    expect(reply.payload).toMatchObject({
      id: run.id,
      control_receipt: {
        commandId: 'command-1',
        kind: 'finish_now',
        state: 'applied',
        expectedVersion: 5,
        acceptedVersion: 6,
        requestKey: receipt.requestKey,
      },
    })
    expect(reply.payload).not.toHaveProperty('run')
  })

  it('serializes only the current run’s safe persisted finish receipt fields', () => {
    const runId = '11111111-1111-4111-8111-111111111111'
    const serialized = serializeEvidenceResearchRun({
      id: runId,
      control_receipt: {
        commandId: '22222222-2222-4222-8222-222222222222',
        operationId: runId,
        requestKey: `evidence-research-finish-now:${runId}:key`,
        payloadHash: 'private-hash',
        issued_by: 'private-actor',
        receivedAt: new Date('2026-10-06T22:00:00.000Z'),
        expectedVersion: 4,
        acceptedVersion: 5,
        kind: 'finish_now',
        state: 'applied',
      },
    })

    expect(serialized.control_receipt).toEqual({
      commandId: '22222222-2222-4222-8222-222222222222',
      kind: 'finish_now',
      state: 'applied',
      expectedVersion: 4,
      acceptedVersion: 5,
      requestKey: `evidence-research-finish-now:${runId}:key`,
    })
    expect(serialized.control_receipt).not.toHaveProperty('operationId')
    expect(serialized.control_receipt).not.toHaveProperty('payloadHash')
    expect(serialized.control_receipt).not.toHaveProperty('issued_by')
    expect(
      serializeEvidenceResearchRun({
        id: runId,
        control_receipt: {
          commandId: '22222222-2222-4222-8222-222222222222',
          operationId: '33333333-3333-4333-8333-333333333333',
          requestKey: 'foreign',
          expectedVersion: 4,
          acceptedVersion: 5,
          kind: 'finish_now',
          state: 'applied',
        },
      }).control_receipt
    ).toBeNull()
  })

  it('reads only a processed applied finish receipt bound to the current tenant, session and run', async () => {
    const runId = '11111111-1111-4111-8111-111111111111'
    const tenantId = 'tenant-1'
    const sessionId = 'session-1'
    const commandId = '22222222-2222-4222-8222-222222222222'
    const now = '2026-10-06T22:00:00.000Z'
    const baseRun = {
      id: runId,
      tenant_id: tenantId,
      user_id: 'owner',
      thread_id: 'thread-1',
      source_message_id: 'message-1',
      chat_turn_id: 'turn-1',
      tool_broker_run_id: 'broker-1',
      workplanner_run_id: 'planner-1',
      execution_strategy: 'workplanner_v2',
      status: 'completed_with_warnings',
      input_json: {},
      sources_json: [],
      coverage_json: {},
      interim_result_json: {},
    }
    const payload = {
      schema: 'sara.command.addressed.v1',
      command_id: commandId,
      target_operation_id: runId,
      request_key: `evidence-research-finish-now:${runId}:key`,
      payload_hash: 'a'.repeat(64),
      expected_version: 4,
      accepted_version: 5,
      kind: 'finish_now',
      state: 'applied',
      issued_by: 'owner',
      command: { kind: 'finish_now' },
      received_at: now,
    }

    async function readReceipt(
      event: {
        tenant_id?: string
        session_id?: string
        event_type?: string
        processed_at?: Date | null
        id?: string
        event_payload?: Record<string, unknown>
      } | null
    ) {
      const queries: Array<{
        table: string
        where: unknown[][]
        orderBy: unknown[][]
      }> = []
      const runReadCounts = new Map<string, number>()
      const db: any = {
        selectFrom(table: string) {
          const query = { table, where: [] as unknown[][], orderBy: [] as unknown[][] }
          queries.push(query)
          const builder: any = {}
          const joinBuilder = {
            onRef() {
              return joinBuilder
            },
          }
          builder.selectAll = () => builder
          builder.select = () => builder
          builder.innerJoin = (_joinedTable: string, join: (value: any) => unknown) => {
            join(joinBuilder)
            return builder
          }
          builder.where = (...args: unknown[]) => {
            query.where.push(args)
            return builder
          }
          builder.whereRef = (...args: unknown[]) => {
            query.where.push(args)
            return builder
          }
          builder.orderBy = (...args: unknown[]) => {
            query.orderBy.push(args)
            return builder
          }
          builder.executeTakeFirst = async () => {
            if (table === 'evidence_research_run') {
              const readCount = (runReadCounts.get(table) ?? 0) + 1
              runReadCounts.set(table, readCount)
              return readCount === 1 ? baseRun : baseRun
            }
            if (table === 'workplanner_run') {
              return {
                status: 'completed_with_warnings',
                status_message: null,
                coverage_json: {},
                partial_result_json: null,
                final_result_json: null,
              }
            }
            if (table === 'evidence_research_run as evidence') {
              return {
                control_version: 5,
                session_id: 'session-1',
                broker_id: 'broker-1',
                agent_session_run_id: 'origin-run-1',
              }
            }
            if (table === 'agent_session_pending_event' && event) {
              const whereValue = (column: string) =>
                query.where.find((predicate) => predicate[0] === column)?.[2]
              const sqlParameters = query.where.map((predicate) => predicate[2])
              const matches =
                event.tenant_id === whereValue('tenant_id') &&
                event.session_id === whereValue('session_id') &&
                event.event_type === whereValue('event_type') &&
                Boolean(event.processed_at) &&
                sqlParameters.includes(runId) &&
                sqlParameters.includes('sara.command.addressed.v1') &&
                sqlParameters.includes('finish_now') &&
                sqlParameters.includes('applied') &&
                event.event_payload?.target_operation_id === runId &&
                event.event_payload?.schema === 'sara.command.addressed.v1' &&
                event.event_payload?.kind === 'finish_now' &&
                event.event_payload?.state === 'applied'
              return matches ? { id: event.id, event_payload: event.event_payload } : undefined
            }
            return undefined
          }
          builder.execute = async () => []
          return builder
        },
      }
      const service = new EvidenceResearchRunService(
        db,
        {} as any,
        {} as any,
        { projectWorkPlannerRun: vi.fn(async () => undefined) } as any
      )
      const result = await service.getRun(tenantId, runId)
      return { result, queries }
    }

    const valid = await readReceipt({
      tenant_id: tenantId,
      session_id: sessionId,
      event_type: 'command.addressed',
      processed_at: new Date(now),
      id: commandId,
      event_payload: payload,
    })
    expect(
      valid.result && 'control_receipt' in valid.result ? valid.result.control_receipt : undefined
    ).toMatchObject({
      commandId,
      operationId: runId,
      requestKey: payload.request_key,
      expectedVersion: 4,
      acceptedVersion: 5,
      kind: 'finish_now',
      state: 'applied',
    })
    const receiptQuery = valid.queries.find(
      (query) => query.table === 'agent_session_pending_event'
    )
    expect(receiptQuery?.where.map((predicate) => predicate[2])).toEqual(
      expect.arrayContaining([
        tenantId,
        sessionId,
        'command.addressed',
        runId,
        'sara.command.addressed.v1',
        'finish_now',
        'applied',
      ])
    )
    expect(receiptQuery?.where).toContainEqual(['processed_at', 'is not', null])
    expect(receiptQuery?.orderBy).toEqual([['created_at', 'desc']])

    const foreignOperation = await readReceipt({
      tenant_id: tenantId,
      session_id: sessionId,
      event_type: 'command.addressed',
      processed_at: new Date(now),
      id: commandId,
      event_payload: { ...payload, target_operation_id: 'foreign-run' },
    })
    expect(
      foreignOperation.result && 'control_receipt' in foreignOperation.result
        ? foreignOperation.result.control_receipt
        : undefined
    ).toBeNull()

    const foreignSession = await readReceipt({
      tenant_id: tenantId,
      session_id: 'foreign-session',
      event_type: 'command.addressed',
      processed_at: new Date(now),
      id: commandId,
      event_payload: payload,
    })
    expect(
      foreignSession.result && 'control_receipt' in foreignSession.result
        ? foreignSession.result.control_receipt
        : undefined
    ).toBeNull()

    const malformed = await readReceipt({
      tenant_id: tenantId,
      session_id: sessionId,
      event_type: 'command.addressed',
      processed_at: new Date(now),
      id: commandId,
      event_payload: { ...payload, expected_version: '4' },
    })
    expect(
      malformed.result && 'control_receipt' in malformed.result
        ? malformed.result.control_receipt
        : undefined
    ).toBeNull()
  })

  it('namespaces provide-input keys and preserves the next canonical request in the flat response', async () => {
    const runId = '11111111-1111-4111-8111-111111111111'
    const requestId = '22222222-2222-4222-8222-222222222222'
    const nextRequestId = '33333333-3333-4333-8333-333333333333'
    const inputRequestKey = evidenceResearchProvideInputRequestKey(runId, 'client-key')
    expect(inputRequestKey).toBe(`evidence-research-provide-input:${runId}:client-key`)
    expect(evidenceResearchProvideInputRequestKey(runId, 'x'.repeat(160))).toMatch(
      /^evidence-research-provide-input:11111111-1111-4111-8111-111111111111:[0-9a-f]{64}$/
    )

    const run = {
      id: runId,
      tenant_id: 'tenant-1',
      user_id: 'owner',
      execution_strategy: 'workplanner_v2',
      status: 'waiting_for_user',
      control_version: 8,
      input_request: {
        request_id: nextRequestId,
        question: 'Please clarify the current research request.',
        node_id: 'node-2',
        lease_generation: 4,
        scope_revision: 0,
      },
      sources_json: [],
    }
    const receipt = {
      commandId: 'command-input-1',
      kind: 'provide_input' as const,
      state: 'applied' as const,
      expectedVersion: 7,
      acceptedVersion: 8,
      requestKey: inputRequestKey,
    }
    vi.spyOn(evidenceResearchRunService, 'getRun').mockResolvedValue(run as any)
    const provideInput = vi
      .spyOn(evidenceResearchRunService, 'provideInput')
      .mockResolvedValue({ run: run as any, receipt: receipt as any })
    const handler = await captureControlHandler()
    const reply = replyStub()
    await handler(
      {
        ...request({ userId: 'owner' }),
        params: { id: runId },
        body: {
          schema: 'sara.research-control.v1',
          requestKey: 'client-key',
          expectedVersion: 7,
          payload: {
            kind: 'provide_input',
            inputRequestId: requestId,
            text: 'The date range is January through March.',
          },
        },
      },
      reply
    )
    expect(provideInput).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId,
        actorId: 'owner',
        requestKey: inputRequestKey,
        expectedVersion: 7,
        inputRequestId: requestId,
        text: 'The date range is January through March.',
      })
    )
    expect(reply.payload).toMatchObject({
      id: runId,
      control_version: 8,
      input_request: { request_id: nextRequestId, node_id: 'node-2' },
      control_receipt: {
        commandId: 'command-input-1',
        kind: 'provide_input',
        state: 'applied',
        expectedVersion: 7,
        acceptedVersion: 8,
        requestKey: inputRequestKey,
      },
    })
    expect(reply.payload).not.toHaveProperty('run')
  })

  it('allows the run owner and denies a different ordinary workspace member', () => {
    expect(evidenceResearchRunAccessGranted(request({ userId: 'owner' }), 'owner')).toBe(true)
    expect(evidenceResearchRunAccessGranted(request({ userId: 'member' }), 'owner')).toBe(false)
  })

  it('allows the established workspace AI runtime administrator override', () => {
    expect(
      evidenceResearchRunAccessGranted(request({ userId: 'admin', tenantRole: 'admin' }), 'owner')
    ).toBe(true)
  })

  it('binds the registered coverage handler to the authenticated actor and maps revocation to 403', async () => {
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      tenant_id: 'tenant-1',
      user_id: 'owner',
      execution_strategy: 'workplanner_v2',
      status: 'running',
      sources_json: [],
    }
    vi.spyOn(evidenceResearchRunService, 'getRun').mockResolvedValue(run as any)

    const changeCoverageGoal = vi
      .spyOn(evidenceResearchRunService, 'changeCoverageGoal')
      .mockImplementation(async () => run as any)

    const handler = await captureCoverageHandler()
    const reply = replyStub()
    await handler(
      {
        ...request({ userId: 'owner' }),
        params: { id: run.id },
        body: { coverage_goal: 'sufficient' },
      },
      reply
    )

    const ownerCheck = changeCoverageGoal.mock.calls[0]?.[0].authorizeCurrentOwner
    expect(ownerCheck).toBeTypeOf('function')
    expect(ownerCheck?.('owner')).toBe(true)
    expect(ownerCheck?.('replacement-owner')).toBe(false)

    await handler(
      {
        ...request({ userId: 'manager', tenantRole: 'admin' }),
        params: { id: run.id },
        body: { coverage_goal: 'sufficient' },
      },
      replyStub()
    )
    const managerCheck = changeCoverageGoal.mock.calls.at(-1)?.[0].authorizeCurrentOwner
    expect(managerCheck).toBeTypeOf('function')
    expect(managerCheck?.('owner')).toBe(true)

    changeCoverageGoal.mockImplementation(async (input) => {
      if (!(await input.authorizeCurrentOwner?.('replacement-owner'))) {
        throw new Error('EVIDENCE_RESEARCH_COVERAGE_ACCESS_REVOKED')
      }
      return run as any
    })
    const deniedReply = replyStub()
    await handler(
      {
        ...request({ userId: 'owner' }),
        params: { id: run.id },
        body: { coverage_goal: 'sufficient' },
      },
      deniedReply
    )
    expect(deniedReply.statusCode).toBe(403)
    expect(deniedReply.payload).toMatchObject({
      error: { code: 'EVIDENCE_RESEARCH_ACCESS_DENIED' },
    })
  })

  it('binds the amend envelope to the server tenant and authenticated owner callback', async () => {
    const run = {
      id: '11111111-1111-4111-8111-111111111111',
      tenant_id: 'tenant-1',
      user_id: 'owner',
      execution_strategy: 'workplanner_v2',
      status: 'running',
      sources_json: [],
    }
    vi.spyOn(evidenceResearchRunService, 'getRun').mockResolvedValue(run as any)
    const amendScope = vi
      .spyOn(evidenceResearchRunService, 'amendScope')
      .mockImplementation(async () => run as any)
    const handler = await captureControlHandler()
    const body = {
      schema: 'sara.research-control.v1',
      requestKey: 'client-key',
      expectedVersion: 5,
      payload: {
        kind: 'amend',
        scope: { date_range: { from: '2026-01-01' } },
        explanation: 'Keep the research within the approved date range.',
      },
    }

    await handler(
      {
        ...request({ userId: 'owner' }),
        params: { id: run.id },
        body,
      },
      replyStub()
    )

    expect(amendScope).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: run.id,
        actorId: 'owner',
        requestKey: evidenceResearchAmendRequestKey(run.id, 'client-key'),
        expectedVersion: 5,
        scope: body.payload.scope,
        explanation: body.payload.explanation,
      })
    )
    const ownerCheck = amendScope.mock.calls[0]?.[0].authorizeCurrentOwner
    expect(ownerCheck).toBeTypeOf('function')
    expect(ownerCheck?.('owner')).toBe(true)
    expect(ownerCheck?.('replacement-owner')).toBe(false)

    await expect(
      handler(
        {
          ...request({ userId: 'owner' }),
          params: { id: run.id },
          body: { ...body, tenant_id: 'tenant-2' },
        },
        replyStub()
      )
    ).rejects.toThrow()
    expect(amendScope).toHaveBeenCalledTimes(1)

    amendScope.mockImplementation(async (input) => {
      if (!(await input.authorizeCurrentOwner('replacement-owner'))) {
        throw new Error('EVIDENCE_RESEARCH_AMEND_CONTROL_NOT_AUTHORIZED')
      }
      return run as any
    })
    const deniedReply = replyStub()
    await handler(
      {
        ...request({ userId: 'owner' }),
        params: { id: run.id },
        body,
      },
      deniedReply
    )
    expect(deniedReply.statusCode).toBe(403)
    expect(deniedReply.payload).toMatchObject({
      error: { code: 'EVIDENCE_RESEARCH_ACCESS_DENIED' },
    })
  })

  it('requires an explicit selected tenant even for a platform administrator', () => {
    const platform = {
      ...request({
        userId: 'platform',
        tenantId: null,
        platformAdmin: true,
      }),
      tenantId: null,
    }
    expect(evidenceResearchRunAccessGranted(platform, 'owner')).toBe(false)
  })

  it('preserves provider unknown-versus-zero and partial-cost truth in the run projection', () => {
    const serialized = serializeEvidenceResearchRun(
      {
        id: 'run-1',
        tenant_id: 'tenant-1',
        status: 'running',
        sources_json: [],
      },
      [],
      {
        schema: 'sara.provider-attempt-chain-rollup.v1',
        chain: {
          evidence_research_run_id: 'run-1',
          thread_id: 'thread-1',
          message_id: 'message-1',
          chat_turn_id: null,
          tool_broker_run_id: null,
          workplanner_run_id: null,
          workplanner_node_ids: [],
          agent_session_run_ids: [],
        },
        provenance: [],
        attempts: [],
        totals: {
          attempt_count: 1,
          terminal_known_count: 0,
          usage_known_count: 0,
          usage_unknown_count: 1,
          usage_state: 'unknown',
          tokens: {
            input_tokens: {
              known_value: 0,
              complete_value: null,
              known_attempt_count: 0,
              unknown_attempt_count: 1,
            },
            cached_input_tokens: {
              known_value: 0,
              complete_value: null,
              known_attempt_count: 0,
              unknown_attempt_count: 1,
            },
            cache_write_input_tokens: {
              known_value: 0,
              complete_value: null,
              known_attempt_count: 0,
              unknown_attempt_count: 1,
            },
            output_tokens: {
              known_value: 0,
              complete_value: null,
              known_attempt_count: 0,
              unknown_attempt_count: 1,
            },
            reasoning_tokens: {
              known_value: 0,
              complete_value: null,
              known_attempt_count: 0,
              unknown_attempt_count: 1,
            },
            total_tokens: {
              known_value: 0,
              complete_value: null,
              known_attempt_count: 0,
              unknown_attempt_count: 1,
            },
          },
          costs: [
            {
              currency: 'USD',
              known_amount_micros: '1200',
              known_attempt_count: 1,
              unknown_attempt_count: 1,
            },
          ],
        },
        counter_comparison: {
          status: 'unknown',
          provider_input_tokens_known: 0,
          provider_output_tokens_known: 0,
          provider_counter_coverage_complete: false,
          agent_prompt_tokens: null,
          agent_completion_tokens: null,
          diagnostic_code: null,
        },
      }
    )

    expect(serialized.provider_usage).toMatchObject({
      totals: {
        usage_state: 'unknown',
        tokens: {
          input_tokens: { known_value: 0, complete_value: null },
        },
        costs: [
          {
            known_amount_micros: '1200',
            known_attempt_count: 1,
            unknown_attempt_count: 1,
          },
        ],
      },
    })
  })

  it('preserves legacy labels while exposing enumerable display keys and parameters', () => {
    const serialized = serializeEvidenceResearchRun(
      {
        id: 'run-1',
        tenant_id: 'tenant-1',
        status: 'running',
        progress_key: 'running',
        progress_label: 'Research is running',
        progress_label_key: 'status.running',
        progress_label_params: {},
        sources_json: [],
      },
      [
        {
          id: 'event-1',
          run_id: 'run-1',
          event_type: 'progress',
          progress_key: 'workplanner.collecting',
          label: 'Collecting evidence',
          label_key: 'chat.research.progress.workPlannerStatus',
          label_params: { status: 'collecting' },
          status: 'running',
          detail: null,
          payload_json: {},
          created_at: new Date('2026-08-09T12:00:00.000Z'),
        },
      ]
    )

    expect(serialized).toMatchObject({
      progress_label: 'Research is running',
      progress_label_key: 'status.running',
      progress_label_params: {},
      events: [
        {
          label: 'Collecting evidence',
          label_key: 'chat.research.progress.workPlannerStatus',
          label_params: { status: 'collecting' },
        },
      ],
    })
    expect(Object.keys(serialized)).toContain('progress_label_key')
    expect(Object.keys(serialized.events![0]!)).toContain('label_key')
  })

  it('exposes the current control OCC version and scope revision on the canonical run read', () => {
    expect(
      serializeEvidenceResearchRun({
        id: 'run-1',
        tenant_id: 'tenant-1',
        status: 'running',
        control_version: 14,
        input_json: { _scope_revision: 2 },
      })
    ).toMatchObject({ control_version: 14, scope_revision: 2 })
    expect(
      serializeEvidenceResearchRun({
        id: 'run-legacy',
        tenant_id: 'tenant-1',
        status: 'running',
        input_json: {},
      })
    ).toMatchObject({ control_version: null, scope_revision: 0 })
  })
})


describe('readable Workplanner research events', () => {
  it.each(['workplanner.node.skipped_dependency_failed', 'workplanner.run.failed', 'workplanner.node.failed', 'workplanner.continuations.due'])(
    'never exposes the diagnostic key %s as the visible event label', (key) => {
      const display = evidenceResearchEventDisplay(key, key.replaceAll('.', ' '), true)
      expect(display.label).toBeTruthy()
      expect(display.label).not.toContain('workplanner')
      expect(display.label).not.toContain('skipped_dependency_failed')
      expect(display.label_key).toBe('chat.research.progress.detail')
      expect(display.label_params).toEqual({ progressKey: display.label })
    })
})
