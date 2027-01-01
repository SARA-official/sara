import { beforeEach, describe, expect, it, vi } from 'vitest'

const queueAdd = vi.hoisted(() => vi.fn())
const requestQueueIntent = vi.hoisted(() =>
  vi.fn(async (input: any) => {
    queueAdd(input)
    return { intent_id: '41', continuation_sequence: 41, delivered: true }
  })
)
const persistQueueIntent = vi.hoisted(() =>
  vi.fn(async () => ({ intent_id: '42', continuation_sequence: 42, delivered: false }))
)
const deliverQueueIntent = vi.hoisted(() =>
  vi.fn(async () => ({ intent_id: '42', continuation_sequence: 42, delivered: true }))
)

vi.mock('../queues', () => ({
  getWorkPlannerQueue: vi.fn(() => ({ name: 'workplanner' })),
}))

vi.mock('../workplanner/WorkPlannerQueueOutboxService', () => ({
  WorkPlannerQueueOutboxService: class {
    request = requestQueueIntent
    persistRequestInTransaction = persistQueueIntent
    deliverIntent = deliverQueueIntent
  },
}))

import {
  applyEvidenceResearchScopePatch,
  EvidenceResearchRunService,
  normalizeEvidenceExportSources,
  resolveEvidenceResearchOriginalCeiling,
} from './EvidenceResearchRunService'
import { evidenceResearchRequestFingerprint } from '../workplanner/EvidenceResearchPlanBuilder'

interface CapturedUpdate {
  table: string
  patch: Record<string, unknown>
  where: unknown[][]
}

function selectBuilder(result: () => Record<string, unknown> | undefined) {
  const builder: any = {
    selectAll: () => builder,
    where: () => builder,
    executeTakeFirst: async () => result(),
  }
  return builder
}

function updateBuilder(table: string, updates: CapturedUpdate[]) {
  const state: CapturedUpdate = { table, patch: {}, where: [] }
  const builder: any = {
    set: (patch: Record<string, unknown>) => {
      state.patch = patch
      return builder
    },
    where: (...clause: unknown[]) => {
      state.where.push(clause)
      return builder
    },
    execute: async () => {
      updates.push(state)
      return []
    },
  }
  return builder
}

describe('Evidence Research scope amendments', () => {
  const request = {
    question: 'Find the project correspondence',
    source_account_ids: ['account-a', 'account-b'],
    account_emails: ['owner@example.test'],
    must_all_terms: ['contract'],
    should_any_terms: ['project', 'delivery'],
    exclude_terms: [],
    selected_candidate_refs: ['email_message:message-a', 'email_message:message-b'],
    selected_message_ids: ['message-a'],
    date_range: { from: '2025-01-01', to: '2025-12-31' },
    direction: 'all' as const,
    include_document_text: true,
    queue_extraction_if_missing: true,
  }

  it('accepts only a provable narrowing of the original normalized request', () => {
    const narrowed = applyEvidenceResearchScopePatch({
      original: request,
      current: request,
      patch: {
        source_account_ids: ['account-a'],
        selected_message_ids: ['message-a'],
        date_range: { from: '2025-06-01' },
        direction: 'inbound',
        must_all_terms: ['contract', 'invoice'],
        exclude_terms: ['draft'],
        include_document_text: false,
        queue_extraction_if_missing: false,
      },
    })

    expect(narrowed.source_account_ids).toEqual(['account-a'])
    expect(narrowed.selected_message_ids).toEqual(['message-a'])
    expect(narrowed.date_range).toEqual({ from: '2025-06-01', to: '2025-12-31' })
    expect(narrowed.must_all_terms).toEqual(['contract', 'invoice'])
    expect(narrowed.exclude_terms).toEqual(['draft'])
    expect(narrowed.direction).toBe('inbound')
    expect(narrowed.include_document_text).toBe(false)
    expect(narrowed.queue_extraction_if_missing).toBe(false)
  })

  it('uses the locked original planner request as ceiling and verifies both creation fingerprints', () => {
    const originalRequest = {
      question: 'Find immutable original correspondence',
      source_account_ids: ['account-a'],
      must_all_terms: ['signed contract'],
    }
    const fingerprint = evidenceResearchRequestFingerprint({
      request: originalRequest,
      mode: 'standard',
      coverageGoal: 'sufficient',
    })
    const plannerPlan = {
      nodes: [
        {
          node_key: 'request_normalization',
          input: {
            operation: 'evidence_research.request_normalization',
            research_run_id: 'evidence-run-1',
            coverage_goal: 'sufficient',
            request: originalRequest,
          },
        },
      ],
    }

    expect(
      resolveEvidenceResearchOriginalCeiling({
        plannerPlan,
        runId: 'evidence-run-1',
        mode: 'standard',
        projectionCreationFingerprint: fingerprint,
        brokerCreationFingerprint: fingerprint,
      })
    ).toMatchObject({
      question: originalRequest.question,
      source_account_ids: ['account-a'],
      must_all_terms: ['signed contract'],
    })
    expect(() =>
      resolveEvidenceResearchOriginalCeiling({
        plannerPlan,
        runId: 'evidence-run-1',
        mode: 'standard',
        projectionCreationFingerprint: fingerprint,
        brokerCreationFingerprint: 'tampered',
      })
    ).toThrow('EVIDENCE_RESEARCH_AMEND_ORIGINAL_CEILING_MISMATCH')
  })

  it.each([
    ['removing a required term', { must_all_terms: [] }],
    ['widening the date range', { date_range: { from: '2024-12-31' } }],
    ['adding an account outside the current ceiling', { source_account_ids: ['account-c'] }],
    ['changing identity anchor emails', { account_emails: ['other@example.test'] }],
    [
      'adding a message through normalized OR references',
      { selected_candidate_refs: ['email_message:message-c'] },
    ],
    ['adding an unsupported scope key', { arbitrary_scope: true }],
  ])('refuses %s as requiring a new canonical request', (_label, patch) => {
    expect(() =>
      applyEvidenceResearchScopePatch({
        original: request,
        current: request,
        patch,
      })
    ).toThrow('EVIDENCE_RESEARCH_AMEND_SCOPE_REQUIRES_NEW_REQUEST')
  })

  it.each([
    ['unknown direction', { direction: 'sideways' }],
    ['non-boolean document flag', { include_document_text: 'false' }],
    ['non-string selected id', { selected_message_ids: [42] }],
    ['malformed date bound', { date_range: { from: { year: 2025 } } }],
    ['reversed date bounds', { date_range: { from: '2025-12-01', to: '2025-01-01' } }],
  ])('rejects malformed %s before producing a normalized scope', (_label, patch) => {
    expect(() =>
      applyEvidenceResearchScopePatch({
        original: request,
        current: request,
        patch,
      })
    ).toThrow('EVIDENCE_RESEARCH_AMEND_SCOPE_INVALID')
  })
})

describe('EvidenceResearchRunService WorkPlanner coverage mutation', () => {
  beforeEach(() => {
    queueAdd.mockClear()
    requestQueueIntent.mockClear()
    persistQueueIntent.mockClear()
    deliverQueueIntent.mockClear()
  })

  it.each([null, new Date('2026-10-23T18:00:00.000Z')])(
    'preserves operation deadline %s while changing coverage on the same planner run',
    async (operationDeadline) => {
    const updates: CapturedUpdate[] = []
    const evidenceRow = {
      id: 'evidence-run-1',
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      execution_strategy: 'workplanner_v2',
      workplanner_run_id: 'planner-run-1',
      status: 'running',
      mode: 'exhaustive',
      coverage_goal: 'exhaustive',
      tool_broker_run_id: 'broker-1',
      input_json: { _creation_fingerprint: 'immutable' },
    }
    const plannerRow: Record<string, any> = {
      id: 'planner-run-1',
      tenant_id: 'tenant-1',
      status: 'running',
      parent_broker_run_id: 'broker-1',
      plan_version: 'sara.workplanner.plan.v2',
      operation_deadline_at: operationDeadline,
      plan_json: {
        version: 'sara.workplanner.plan.v2',
        budget_profile: 'background_exhaustive',
        operation_deadline_at: null,
        metadata: { coverage_goal: 'exhaustive' },
      },
      coverage_json: {
        execution_policy: {
          effective_coverage_goal: 'exhaustive',
        },
      },
    }
    const db: any = {
      selectFrom: (table: string) =>
        selectBuilder(() => (table === 'evidence_research_run' ? evidenceRow : plannerRow)),
      updateTable: (table: string) => updateBuilder(table, updates),
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<void>) =>
          callback({
            updateTable: (table: string) => updateBuilder(table, updates),
            selectFrom: (table: string) => {
              if (table === 'evidence_research_run' || table === 'workplanner_run') {
                const row = table === 'evidence_research_run' ? evidenceRow : plannerRow
                const locked: any = {
                  selectAll: () => locked,
                  where: () => locked,
                  forUpdate: () => locked,
                  forNoKeyUpdate: () => locked,
                  executeTakeFirstOrThrow: async () => row,
                }
                return locked
              }
              const builder: any = {
                select: () => builder,
                where: () => builder,
                orderBy: () => builder,
                forUpdate: () => builder,
                forNoKeyUpdate: () => builder,
                execute: async () => [
                  {
                    id: 'node-1',
                    node_type: 'candidate_discovery',
                    node_key: 'candidate-complete',
                  },
                  { id: 'node-2', node_type: 'candidate_discovery', node_key: 'candidate-resume' },
                  {
                    id: 'node-3',
                    node_type: 'dossier_reduction',
                    node_key: 'dossier_reduction',
                    depends_on_json: ['source_partition'],
                  },
                  {
                    id: 'node-4',
                    node_type: 'answer_synthesis',
                    node_key: 'answer_synthesis',
                    status: 'running',
                    lease_generation: 3,
                  },
                  {
                    id: 'node-5',
                    node_type: 'final_pack',
                    node_key: 'final_pack',
                    status: 'running',
                    lease_generation: 5,
                  },
                  {
                    id: 'node-6',
                    node_type: 'chat_delivery',
                    node_key: 'chat_delivery',
                    status: 'running',
                    lease_generation: 2,
                  },
                ],
              }
              return builder
            },
          }),
      }),
    }
    const planner = { createRun: vi.fn() }
    const service = new EvidenceResearchRunService(
      db,
      planner as any,
      {} as any,
      {} as any
    )
    vi.spyOn(service, 'getRun').mockResolvedValue(evidenceRow as any)
    const authorizeCurrentOwner = vi.fn((ownerId: string | null) => ownerId === 'user-1')

    await service.changeCoverageGoal({
      tenantId: 'tenant-1',
      runId: 'evidence-run-1',
      coverageGoal: 'sufficient',
      authorizeCurrentOwner,
    })

    expect(authorizeCurrentOwner).toHaveBeenCalledWith('user-1')
    const sufficientRunUpdate = updates.find(
      (update) => update.table === 'workplanner_run' && update.patch.budget_profile === 'balanced'
    )
    expect(sufficientRunUpdate?.patch.operation_deadline_at).toEqual(operationDeadline)
    const sufficientDownstreamReset = updates.find(
      (update) => update.table === 'workplanner_node' && update.patch.status === 'queued'
    )
    expect(sufficientDownstreamReset?.patch.lease_generation).toBeDefined()
    expect(sufficientDownstreamReset?.where).toContainEqual([
      'node_type',
      'in',
      ['dossier_reduction', 'answer_synthesis', 'final_pack', 'chat_delivery'],
    ])
    expect(planner.createRun).not.toHaveBeenCalled()

    plannerRow.status = 'running'
    plannerRow.coverage_json.execution_policy.effective_coverage_goal = 'sufficient'
    await service.changeCoverageGoal({
      tenantId: 'tenant-1',
      runId: 'evidence-run-1',
      coverageGoal: 'exhaustive',
    })

    expect(
      updates.find(
        (update) =>
          update.table === 'workplanner_run' &&
          update.patch.budget_profile === 'background_exhaustive'
      )?.patch.operation_deadline_at
    ).toEqual(operationDeadline)
    expect(
      updates.find(
        (update) =>
          update.table === 'workplanner_run' &&
          update.patch.status === 'running' &&
          update.patch.completed_at === null
      )
    ).toBeTruthy()
    expect(
      updates.find(
        (update) =>
          update.table === 'workplanner_node' && update.patch.depends_on_json !== undefined
      )
    ).toBeTruthy()
    expect(
      updates.some(
        (update) =>
          Object.prototype.hasOwnProperty.call(update.patch, 'plan_json') ||
          Object.prototype.hasOwnProperty.call(update.patch, 'input_json')
      )
    ).toBe(false)
    expect(
      updates.find(
        (update) => update.table === 'workplanner_node' && update.patch.status === 'retry_scheduled'
      )
    ).toBeTruthy()
    const frontierResume = updates.find(
      (update) => update.table === 'workplanner_node' && update.patch.status === 'retry_scheduled'
    )
    expect(frontierResume?.where.some((clause) => clause[0] === 'status')).toBe(false)
    expect(frontierResume?.patch).toMatchObject({
      consecutive_no_progress_slices: 0,
      progress_fingerprint: null,
      dispatched_at: null,
    })
    expect(frontierResume?.patch.lease_generation).toBeDefined()
    const downstreamReset = updates.find(
      (update) => update.table === 'workplanner_node' && update.patch.status === 'queued'
    )
    expect(downstreamReset?.where.some((clause) => clause[0] === 'status')).toBe(false)
    expect(downstreamReset?.patch.lease_generation).toBeDefined()
    expect(
      updates.find(
        (update) => update.table === 'workplanner_node' && update.patch.status === 'queued'
      )
    ).toBeTruthy()
    expect(planner.createRun).not.toHaveBeenCalled()
    expect(requestQueueIntent).toHaveBeenCalledTimes(2)
    expect(requestQueueIntent).toHaveBeenLastCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'planner-run-1',
        trigger: 'recover',
      })
    )

    plannerRow.status = 'completed'
    plannerRow.coverage_json.execution_policy.effective_coverage_goal = 'exhaustive'
    const updatesBeforeRepeatedFull = updates.length
    await service.changeCoverageGoal({
      tenantId: 'tenant-1',
      runId: 'evidence-run-1',
      coverageGoal: 'exhaustive',
    })
    expect(
      updates
        .slice(updatesBeforeRepeatedFull)
        .some(
          (update) =>
            update.table === 'workplanner_node' &&
            (update.patch.status === 'retry_scheduled' || update.patch.status === 'queued')
        )
    ).toBe(false)
    expect(requestQueueIntent).toHaveBeenCalledTimes(3)

    const updatesBeforeTerminalScopeChange = updates.length
    await expect(
      service.changeCoverageGoal({
        tenantId: 'tenant-1',
        runId: 'evidence-run-1',
        coverageGoal: 'sufficient',
      })
    ).rejects.toThrow('EVIDENCE_RESEARCH_TERMINAL_OPERATION_REQUIRES_SUCCESSOR')
    expect(updates).toHaveLength(updatesBeforeTerminalScopeChange)
    expect(requestQueueIntent).toHaveBeenCalledTimes(3)
  })

  it('replays the immutable Quick creation identity after effective coverage upgraded to Full', async () => {
    const normalizedInput = {
      question: 'Find contract evidence.',
      should_any_terms: ['contract'],
    }
    const requestFingerprint = evidenceResearchRequestFingerprint({
      request: normalizedInput,
      mode: 'quick',
      coverageGoal: 'sufficient',
    })
    const existing = {
      id: 'evidence-run-1',
      user_id: 'user-1',
      thread_id: 'thread-1',
      source_message_id: 'message-1',
      handoff_message_id: 'handoff-1',
      chat_turn_id: 'turn-1',
      tool_broker_run_id: 'broker-1',
      question: 'Find contract evidence.',
      execution_strategy: 'workplanner_v2',
      mode: 'exhaustive',
      coverage_goal: 'exhaustive',
      input_json: {
        ...normalizedInput,
        _creation_fingerprint: requestFingerprint,
      },
    }
    const insert: any = {
      values: () => insert,
      onConflict: () => insert,
      returningAll: () => insert,
      executeTakeFirst: async () => undefined,
    }
    const select: any = {
      selectAll: () => select,
      where: () => select,
      executeTakeFirstOrThrow: async () => existing,
    }
    const service = new EvidenceResearchRunService(
      {
        insertInto: () => insert,
        selectFrom: () => select,
      } as any,
      {} as any,
      {} as any,
      {} as any
    )
    vi.spyOn(service as any, 'ensureHandoffMessage').mockResolvedValue({ id: 'handoff-1' })
    await expect(
      service.ensureWorkPlannerProjection({
        tenantId: 'tenant-1',
        userId: 'user-1',
        threadId: 'thread-1',
        sourceMessageId: 'message-1',
        chatTurnId: 'turn-1',
        question: 'Find contract evidence.',
        mode: 'quick',
        coverageGoal: 'sufficient',
        toolBrokerRunId: 'broker-1',
        idempotencyKey: 'creation-key',
        normalizedInput,
        requestFingerprint,
      })
    ).resolves.toBe(existing)
  })

  it('backfills a historical Quick creation before Full and fails closed on Broker mismatch', async () => {
    const normalizedInput = {
      question: 'Find contract evidence.',
      should_any_terms: ['contract'],
    }
    const creationFingerprint = evidenceResearchRequestFingerprint({
      request: normalizedInput,
      mode: 'quick',
      coverageGoal: 'sufficient',
    })
    const projection = {
      id: 'historical-run',
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      execution_strategy: 'workplanner_v2',
      workplanner_run_id: 'planner-run-1',
      tool_broker_run_id: 'broker-1',
      status: 'running',
      mode: 'quick',
      coverage_goal: 'sufficient',
      input_json: normalizedInput,
    }
    const planner = {
      id: 'planner-run-1',
      parent_broker_run_id: 'broker-1',
      status: 'running',
      plan_version: 'sara.workplanner.plan.v2',
      coverage_json: {
        execution_policy: { effective_coverage_goal: 'sufficient' },
      },
    }
    const buildDb = (
      brokerFingerprint: string,
      updates: CapturedUpdate[],
      lockedProjection = projection
    ) => {
      const db: any = {
        selectFrom: (table: string) =>
          selectBuilder(() => (table === 'evidence_research_run' ? projection : planner)),
        transaction: () => ({
          execute: async (callback: (transaction: any) => Promise<void>) =>
            callback({
              updateTable: (table: string) => updateBuilder(table, updates),
              selectFrom: (table: string) => {
                const plannerNodes =
                  table === 'workplanner_node'
                    ? [
                        {
                          id: 'candidate-node-id',
                          node_type: 'candidate_discovery',
                          node_key: 'candidate-node',
                          depends_on_json: ['source_partition'],
                        },
                        {
                          id: 'dossier-node',
                          node_type: 'dossier_reduction',
                          node_key: 'dossier_reduction',
                          depends_on_json: ['source_partition'],
                        },
                      ]
                    : []
                const selected =
                  table === 'evidence_research_run'
                    ? lockedProjection
                    : table === 'workplanner_run'
                      ? planner
                      : {
                          intent_json: { request_fingerprint: brokerFingerprint },
                        }
                const builder: any = {
                  selectAll: () => builder,
                  select: () => builder,
                  where: () => builder,
                  orderBy: () => builder,
                  forUpdate: () => builder,
                  forNoKeyUpdate: () => builder,
                  execute: async () => plannerNodes,
                  executeTakeFirst: async () => selected,
                  executeTakeFirstOrThrow: async () => selected,
                }
                return builder
              },
            }),
        }),
      }
      return db
    }
    const updates: CapturedUpdate[] = []
    const service = new EvidenceResearchRunService(
      buildDb(creationFingerprint, updates),
      {} as any,
      {} as any,
      {} as any
    )
    vi.spyOn(service, 'getRun').mockResolvedValue(projection as any)
    await service.changeCoverageGoal({
      tenantId: 'tenant-1',
      runId: 'historical-run',
      coverageGoal: 'exhaustive',
    })
    const markerUpdate = updates.find(
      (update) => update.table === 'evidence_research_run' && update.patch.input_json !== undefined
    )
    expect(JSON.stringify((markerUpdate?.patch.input_json as any).toOperationNode())).toContain(
      '_creation_fingerprint'
    )
    expect(requestQueueIntent).toHaveBeenCalled()

    requestQueueIntent.mockClear()
    const deniedUpdates: CapturedUpdate[] = []
    const lockedProjection = { ...projection, user_id: 'replacement-owner' }
    const denied = new EvidenceResearchRunService(
      buildDb(creationFingerprint, deniedUpdates, lockedProjection),
      {} as any,
      {} as any,
      {} as any
    )
    vi.spyOn(denied, 'getRun').mockResolvedValue(projection as any)
    const authorizeRevokedOwner = vi.fn((ownerId: string | null) => ownerId === 'user-1')
    await expect(
      denied.changeCoverageGoal({
        tenantId: 'tenant-1',
        runId: 'historical-run',
        coverageGoal: 'sufficient',
        authorizeCurrentOwner: authorizeRevokedOwner,
      })
    ).rejects.toThrow('EVIDENCE_RESEARCH_COVERAGE_ACCESS_REVOKED')
    expect(authorizeRevokedOwner).toHaveBeenCalledWith('replacement-owner')
    expect(deniedUpdates).toHaveLength(0)
    expect(requestQueueIntent).not.toHaveBeenCalled()

    const mismatchUpdates: CapturedUpdate[] = []
    const mismatch = new EvidenceResearchRunService(
      buildDb('different-fingerprint', mismatchUpdates),
      {} as any,
      {} as any,
      {} as any
    )
    await expect(
      mismatch.changeCoverageGoal({
        tenantId: 'tenant-1',
        runId: 'historical-run',
        coverageGoal: 'sufficient',
      })
    ).rejects.toThrow('EVIDENCE_RESEARCH_HISTORICAL_CREATION_IDENTITY_MISMATCH')
    expect(mismatchUpdates).toHaveLength(0)
    expect(requestQueueIntent).not.toHaveBeenCalled()
  })
})

describe('EvidenceResearchRunService export source normalization', () => {
  it('excludes prior result artifacts while retaining original evidence sources', () => {
    const original = {
      title: 'Message evidence',
      kind: 'email',
      entity_type: 'email_message',
      entity_id: 'message-1',
      purpose: 'evidence',
    }
    const sources = normalizeEvidenceExportSources([
      {
        title: 'Report note',
        kind: 'report',
        entity_type: 'note',
        entity_id: 'note-1',
        purpose: 'result',
      },
      {
        title: 'Report PDF',
        kind: 'report',
        entity_type: 'asset',
        entity_id: 'asset-1',
        purpose: 'result',
      },
      original,
    ])

    expect(sources).toEqual([original])
  })
})

describe('EvidenceResearchRunService WorkPlanner cancellation fence', () => {
  const evidenceRow = {
    id: 'evidence-run-1',
    tenant_id: 'tenant-1',
    execution_strategy: 'workplanner_v2',
    workplanner_run_id: 'planner-run-1',
    tool_broker_run_id: 'broker-run-1',
    status: 'running',
  }

  const database = {
    selectFrom: () => selectBuilder(() => evidenceRow),
  } as any

  it('does not use the legacy cancel branch for a chat-bound run missing its Broker link', async () => {
    const declaredChatRun = {
      ...evidenceRow,
      tool_broker_run_id: null,
      thread_id: 'thread-1',
      chat_turn_id: 'turn-1',
    }
    const planner = { requestCancellation: vi.fn() }
    const service = new EvidenceResearchRunService(
      { selectFrom: () => selectBuilder(() => declaredChatRun) } as any,
      planner as any,
      {} as any,
      {} as any,
      {} as any
    )

    await expect(
      service.cancel({
        tenantId: 'tenant-1',
        runId: 'evidence-run-1',
        actorId: 'actor-1',
        requestKey: 'evidence-research-cancel:evidence-run-1:req-1',
        authorizeCurrentOwner: () => true,
      })
    ).rejects.toThrow('EVIDENCE_RESEARCH_CANCEL_BINDING_MISMATCH')
    expect(planner.requestCancellation).not.toHaveBeenCalled()
  })

  it('preserves the established non-chat cancellation branch for a task-surface Broker', async () => {
    const order: string[] = []
    const planner = {
      lockCancellationFenceInTransaction: vi.fn(async () => ({
        run: { id: 'planner-run-1', status: 'running' },
        activeNodes: [],
      })),
      requestCancellation: vi.fn(async () => {
        order.push('planner')
        return { coverage: { status: 'partial' } }
      }),
    }
    const brokerRuns = {
      lockCancellationInTransaction: vi.fn(async () => ({
        id: 'broker-run-1',
        surface: 'task',
        status: 'executing',
      })),
      requestCancellation: vi.fn(async () => {
        order.push('broker')
        return { id: 'broker-run-1', status: 'cancel_requested' }
      }),
    }
    const store = {
      projectWorkPlannerRun: vi.fn(async () => order.push('projection')),
    }
    const handoff = {
      deliverForRun: vi.fn(async () => order.push('handoff')),
    }
    const database: any = {
      selectFrom: () => selectBuilder(() => evidenceRow),
      transaction: () => ({ execute: (callback: (trx: unknown) => unknown) => callback({}) }),
    }
    const service = new EvidenceResearchRunService(
      database,
      planner as any,
      brokerRuns as any,
      store as any,
      handoff as any
    )
    const authorizeCurrentOwner = vi.fn(() => true)

    await expect(
      service.cancel({
        tenantId: 'tenant-1',
        runId: 'evidence-run-1',
        actorId: 'actor-1',
        requestKey: 'evidence-research-cancel:evidence-run-1:req-2',
        authorizeCurrentOwner,
      })
    ).resolves.toBe(evidenceRow)
    expect(authorizeCurrentOwner).not.toHaveBeenCalled()
    expect(brokerRuns.requestCancellation).toHaveBeenCalledWith('tenant-1', 'broker-run-1')
    expect(planner.requestCancellation).toHaveBeenCalledWith('tenant-1', 'planner-run-1')
    expect(order).toEqual(['broker', 'planner', 'projection', 'handoff'])
  })

  it('does not mutate planner or projection when Broker terminal delivery wins first', async () => {
    let enterBrokerCas!: () => void
    let releaseBrokerCas!: () => void
    const brokerCasEntered = new Promise<void>((resolve) => {
      enterBrokerCas = resolve
    })
    const terminalDeliveryWon = new Promise<void>((resolve) => {
      releaseBrokerCas = resolve
    })
    const brokerRuns = {
      requestCancellation: vi.fn(async () => {
        enterBrokerCas()
        await terminalDeliveryWon
        return { id: 'broker-run-1', status: 'completed' }
      }),
    }
    const planner = { requestCancellation: vi.fn() }
    const store = { projectWorkPlannerRun: vi.fn() }
    const handoff = { deliverForRun: vi.fn() }
    const service = new EvidenceResearchRunService(
      database,
      planner as any,
      brokerRuns as any,
      store as any,
      handoff as any
    )

    const cancellation = service.cancel({ tenantId: 'tenant-1', runId: 'evidence-run-1' })
    await brokerCasEntered
    expect(planner.requestCancellation).not.toHaveBeenCalled()
    releaseBrokerCas()

    await expect(cancellation).resolves.toBe(evidenceRow)
    expect(planner.requestCancellation).not.toHaveBeenCalled()
    expect(store.projectWorkPlannerRun).not.toHaveBeenCalled()
    expect(handoff.deliverForRun).not.toHaveBeenCalled()
  })

  it('cancels planner and projection only after Broker cancellation wins', async () => {
    const order: string[] = []
    const brokerRuns = {
      requestCancellation: vi.fn(async () => {
        order.push('broker')
        return { id: 'broker-run-1', status: 'cancel_requested' }
      }),
    }
    const planner = {
      requestCancellation: vi.fn(async () => {
        order.push('planner')
        return {
          id: 'planner-run-1',
          status: 'completed',
          status_message: 'Planner completed before cancellation projection.',
          coverage: { status: 'complete' },
        }
      }),
    }
    const store = {
      projectWorkPlannerRun: vi.fn(async (input: any) => {
        order.push('projection')
        return input
      }),
    }
    const handoff = {
      deliverForRun: vi.fn(async () => {
        order.push('handoff')
        return { kind: 'cancelled' }
      }),
    }
    const service = new EvidenceResearchRunService(
      database,
      planner as any,
      brokerRuns as any,
      store as any,
      handoff as any
    )

    await expect(service.cancel({ tenantId: 'tenant-1', runId: 'evidence-run-1' })).resolves.toBe(
      evidenceRow
    )
    expect(order).toEqual(['broker', 'planner', 'projection', 'handoff'])
    expect(store.projectWorkPlannerRun).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        runId: 'evidence-run-1',
        plannerStatus: 'cancelled',
      })
    )
    expect(handoff.deliverForRun).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      runId: 'planner-run-1',
    })
  })
})
