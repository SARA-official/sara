import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import {
  WorkPlannerError,
  WorkPlannerService,
  advanceWorkPlannerProgressSlice,
  assertSafeWorkPlannerPersistedValue,
  claimWorkPlannerEvidenceFrontier,
  matchesWorkPlannerExpansionIdentity,
  mergeWorkPlannerBarrierDependencies,
  overlayWorkPlannerExecutionPolicy,
  resolveWorkPlannerOperationDeadline,
  resolveWorkPlannerSliceDeadline,
  terminalWorkPlannerCoverageJson,
  validateWorkPlannerPlan,
  workPlannerDependenciesSatisfied,
} from './WorkPlannerService'
import {
  WORKPLANNER_PLAN_VERSION,
  WORKPLANNER_PLAN_VERSION_V2,
  type WorkPlannerDynamicChildNodePlan,
  type WorkPlannerPlan,
  type WorkPlannerPlanV2,
} from './types'

const migrationSql = readFileSync(
  resolve(
    process.cwd(),
    '../../database/forward/migrations/20260724020000_chat_research_workplanner_v2.sql'
  ),
  'utf8'
)

function v1Plan(): WorkPlannerPlan {
  return {
    version: WORKPLANNER_PLAN_VERSION,
    capability_id: 'test.v1',
    capability_version: '1.0.0',
    budget_profile: 'balanced',
    metadata: { run_timeout_ms: 5_000 },
    nodes: [{ node_key: 'v1', node_type: 'prepared_lookup', input: {} }],
  }
}

function exhaustiveV2Plan(): WorkPlannerPlanV2 {
  return {
    version: WORKPLANNER_PLAN_VERSION_V2,
    capability_id: 'test.v2',
    capability_version: '2.0.0',
    budget_profile: 'background_exhaustive',
    operation_deadline_at: null,
    nodes: [
      {
        node_key: 'normalize',
        node_type: 'request_normalization',
        execution_pool: 'coordinator',
        input: {},
      },
    ],
  }
}

function updateDb(returned: unknown) {
  const sets: Record<string, unknown>[] = []
  const wheres: unknown[][] = []
  const builder: any = {
    set(value: Record<string, unknown>) {
      sets.push(value)
      return this
    },
    where(...args: unknown[]) {
      wheres.push(args)
      return this
    },
    returning() {
      return this
    },
    async executeTakeFirst() {
      return returned
    },
    async execute() {
      return []
    },
  }
  return { db: { updateTable: () => builder } as any, sets, wheres }
}

describe('WorkPlanner v2 deadline and soft-yield contract', () => {
  it('repairs a crash-left replay with missing nodes, plan event, and durable initial intent', async () => {
    const plan = exhaustiveV2Plan()
    const state: Record<string, any[]> = {
      workplanner_run: [
        {
          id: 'run-1',
          tenant_id: 'tenant-1',
          requested_by: 'user-1',
          parent_broker_run_id: 'broker-1',
          idempotency_key: 'same-key',
          capability_id: plan.capability_id,
          capability_version: plan.capability_version,
          plan_version: plan.version,
          plan_json: plan,
          budget_profile: 'background_exhaustive',
          operation_deadline_at: null,
          coverage_json: {
            execution_policy: { effective_coverage_goal: 'exhaustive' },
          },
        },
      ],
      workplanner_node: [],
      workplanner_event: [],
      workplanner_queue_intent: [],
    }
    const matches = (row: any, clauses: unknown[][]) =>
      clauses.every(
        ([column, operator, value]) => operator !== '=' || row[column as string] === value
      )
    // The node reader now uses a transaction-local cursor; retain the same
    // crash-left fixture and return its rows through bounded FETCH statements.
    let cursorRows: any[] = []
    const cursorExecutor = {
      transformQuery: (node: any) => node,
      compileQuery: (node: any) => ({ sql: node.sqlFragments.join(''), parameters: [] }),
      executeQuery: async ({ sql }: { sql: string }) => {
        if (sql.startsWith('declare ')) cursorRows = [...state.workplanner_node]
        return { rows: sql.startsWith('fetch ') ? cursorRows.splice(0, 50) : [] }
      },
    }
    const db: any = {
      getExecutor: () => cursorExecutor,
      transaction: () => ({
        execute: async (callback: (trx: any) => Promise<unknown>) => callback(db),
      }),
      insertInto: (table: string) => {
        let value: any
        const builder: any = {
          values: (input: any) => {
            value = input
            return builder
          },
          onConflict: () => builder,
          returningAll: () => builder,
          executeTakeFirst: async () => {
            if (table === 'workplanner_run') return undefined
            const normalized =
              table === 'workplanner_node'
                ? {
                    ...value,
                    depends_on_json: plan.nodes[0].depends_on ?? [],
                    input_json: plan.nodes[0].input,
                  }
                : value
            const row = { id: `${table}-${state[table].length + 1}`, ...normalized }
            state[table].push(row)
            return row
          },
          execute: async () => {
            const normalized =
              table === 'workplanner_node'
                ? {
                    ...value,
                    depends_on_json: plan.nodes[0].depends_on ?? [],
                    input_json: plan.nodes[0].input,
                  }
                : value
            state[table].push({ id: `${table}-${state[table].length + 1}`, ...normalized })
            return []
          },
        }
        return builder
      },
      selectFrom: (table: string) => {
        const clauses: unknown[][] = []
        const builder: any = {
          toOperationNode: () => ({ kind: 'RawNode', sqlFragments: ['fixture nodes'], parameters: [] }),
          selectAll: () => builder,
          select: () => builder,
          where: (...clause: unknown[]) => {
            clauses.push(clause)
            return builder
          },
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          executeTakeFirst: async () => state[table].find((row) => matches(row, clauses)),
          execute: async () => state[table].filter((row) => matches(row, clauses)),
        }
        return builder
      },
    }
    const service = new WorkPlannerService(db, [])
    vi.spyOn(service, 'getStatus').mockResolvedValue({ id: 'run-1', status: 'queued' } as any)

    await expect(
      service.createRun({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        parentBrokerRunId: 'broker-1',
        idempotencyKey: 'same-key',
        plan,
        initialQueueIntent: {
          queueName: 'queue.dev.workplanner.coordinator',
          userId: 'user-1',
          trigger: 'start',
        },
      })
    ).resolves.toMatchObject({ id: 'run-1' })
    expect(state.workplanner_node).toHaveLength(1)
    expect(state.workplanner_event).toEqual([
      expect.objectContaining({ event_type: 'workplanner.plan.created' }),
    ])
    expect(state.workplanner_queue_intent).toEqual([
      expect.objectContaining({ intent_key: 'initial', status: 'pending_dependency' }),
    ])
  })

  it('rejects an idempotent WorkPlanner replay with a different exact plan', async () => {
    const plan = exhaustiveV2Plan()
    const run = {
      id: 'run-1',
      requested_by: 'user-1',
      parent_broker_run_id: 'broker-1',
      capability_id: plan.capability_id,
      capability_version: plan.capability_version,
      plan_version: plan.version,
      plan_json: { ...plan, metadata: { changed: true } },
    }
    const select: any = {
      selectAll: () => select,
      where: () => select,
      forUpdate: () => select,
      forNoKeyUpdate: () => select,
      executeTakeFirst: async () => run,
    }
    const insert: any = {
      values: () => insert,
      onConflict: () => insert,
      returningAll: () => insert,
      executeTakeFirst: async () => undefined,
    }
    const db: any = {
      transaction: () => ({
        execute: (callback: (trx: any) => Promise<unknown>) => callback(db),
      }),
      insertInto: () => insert,
      selectFrom: () => select,
    }
    await expect(
      new WorkPlannerService(db, []).createRun({
        tenantId: 'tenant-1',
        requestedBy: 'user-1',
        parentBrokerRunId: 'broker-1',
        idempotencyKey: 'same-key',
        plan,
      })
    ).rejects.toMatchObject({ code: 'PLAN_INVALID' })
  })

  it('preserves v1 validation and deadline behavior', () => {
    const plan = validateWorkPlannerPlan(v1Plan())
    expect(plan.version).toBe('sara.workplanner.plan.v1')
    expect(resolveWorkPlannerOperationDeadline(plan, new Date('2026-07-24T10:00:00Z'))).toEqual(
      new Date('2026-07-24T10:00:05Z')
    )
  })

  it('permits every v2 budget profile to omit an artificial operation ceiling', () => {
    for (const budgetProfile of [
      'fast',
      'balanced',
      'deep',
      'forensic',
      'background_exhaustive',
    ] as const) {
      const plan = validateWorkPlannerPlan({
        ...exhaustiveV2Plan(),
        budget_profile: budgetProfile,
      })
      expect(resolveWorkPlannerOperationDeadline(plan)).toBeNull()
    }
  })

  it('defaults the independent worker slice to 300 seconds', () => {
    const now = new Date('2026-07-24T10:00:00Z')
    expect(resolveWorkPlannerSliceDeadline({}, now)).toEqual(new Date('2026-07-24T10:05:00Z'))
    expect(
      resolveWorkPlannerSliceDeadline({ sliceDeadlineAt: '2026-07-24T10:00:30Z' }, now)
    ).toEqual(new Date('2026-07-24T10:00:30Z'))
  })

  it('soft-yields an expired process slice without operation terminalization', async () => {
    const service = new WorkPlannerService({} as any, [])
    vi.spyOn(service as any, 'getRunRow').mockResolvedValue({
      id: 'run',
      status: 'running',
      plan_version: WORKPLANNER_PLAN_VERSION_V2,
      operation_deadline_at: null,
      metrics_json: {},
    })
    vi.spyOn(service as any, 'checkpointRunSliceYield').mockResolvedValue(undefined)
    vi.spyOn(service, 'getStatus').mockResolvedValue({ id: 'run', status: 'running' } as any)
    const timeout = vi.spyOn(service as any, 'timeOutRun')

    await expect(
      service.processQueuedRun({
        tenantId: 'tenant',
        runId: 'run',
        workerId: 'worker',
        sliceDeadlineAt: '2000-01-01T00:00:00Z',
      })
    ).resolves.toMatchObject({
      shouldContinue: true,
      retryAfterMs: 0,
      yielded: true,
      run: { status: 'running' },
    })
    expect(timeout).not.toHaveBeenCalled()
  })

  it('requeues a yielded node through its fence without consuming an attempt', async () => {
    const { db, sets, wheres } = updateDb({ id: 'node' })
    const service = new WorkPlannerService(db, [])
    vi.spyOn(service as any, 'appendEvent').mockResolvedValue(undefined)

    await (service as any).softYieldClaimedNode(
      'tenant',
      'run',
      {
        id: 'node',
        node_key: 'candidate-page',
        lease_owner: 'worker-1',
        lease_generation: '7',
        metrics_json: {},
      },
      new Date('2026-07-24T10:05:00Z'),
      300_000
    )

    expect(sets[0]).toMatchObject({
      status: 'retry_scheduled',
      lease_owner: null,
      lease_until: null,
    })
    expect(sets[0]?.attempt).toBeDefined()
    expect(sets[0]?.attempt).not.toBe(1)
    expect(wheres).toContainEqual(['lease_owner', '=', 'worker-1'])
    expect(wheres).toContainEqual(['lease_generation', '=', '7'])
    expect(sets).not.toEqual(
      expect.arrayContaining([expect.objectContaining({ status: 'timed_out' })])
    )
  })
})

describe('WorkPlanner v2 expansion, dispatch, and progress primitives', () => {
  const child: WorkPlannerDynamicChildNodePlan = {
    node_key: 'mailbox.partition.001',
    expansion_key: 'mailbox:primary:001',
    node_type: 'candidate_discovery',
    execution_pool: 'database',
    depends_on: ['expand-parent'],
    input: { mailbox_ref: 'mailbox:primary', cursor_ref: 'cursor:001' },
  }

  it('keeps the final reduction barrier closed until every expanded or resumed node completes', () => {
    const dependencies = mergeWorkPlannerBarrierDependencies({
      barrierNodeKey: 'dossier_reduction',
      existingDependencies: ['source_partition', 'candidate-complete'],
      childNodeKeys: ['candidate-resumed', 'preparation-ocr'],
    })
    expect(dependencies).toEqual([
      'source_partition',
      'candidate-complete',
      'candidate-resumed',
      'preparation-ocr',
    ])
    expect(
      workPlannerDependenciesSatisfied(
        dependencies,
        new Set(['source_partition', 'candidate-complete'])
      )
    ).toBe(false)
    expect(
      workPlannerDependenciesSatisfied(
        dependencies,
        new Set(['source_partition', 'candidate-complete', 'candidate-resumed', 'preparation-ocr'])
      )
    ).toBe(true)
  })

  it('reads effective execution policy from the target row during terminal coverage update', () => {
    const operation = terminalWorkPlannerCoverageJson({
      completedNodeCount: 8,
      failedNodeCount: 0,
      coverageGaps: [],
    }).toOperationNode()
    const serialized = JSON.stringify(operation)
    expect(serialized).toContain('coverage_json')
    expect(serialized).toContain('execution_policy')
    expect(serialized).toContain('jsonb_build_object')
    expect(serialized.match(/::integer/g)).toHaveLength(2)
  })

  it('overlays effective Full coverage without mutating the persisted Quick node input', () => {
    const persisted = { coverage_goal: 'sufficient', request: { question: 'Evidence?' } }
    expect(
      overlayWorkPlannerExecutionPolicy({
        capabilityId: 'workspace.evidence-research',
        nodeInput: persisted,
        runCoverage: {
          execution_policy: { effective_coverage_goal: 'exhaustive' },
        },
      })
    ).toEqual({ ...persisted, coverage_goal: 'exhaustive' })
    expect(persisted.coverage_goal).toBe('sufficient')
  })

  it('recognizes identical child expansion as an idempotent retry', () => {
    const existing = {
      parent_node_id: 'parent',
      expansion_key: child.expansion_key,
      node_type: child.node_type,
      execution_pool: child.execution_pool,
      required: true,
      priority: 100,
      cost_class: 'low' as const,
      latency_class: 'fast' as const,
      parallelizable: true,
      timeout_ms: 10_000,
      max_attempts: 3,
      depends_on_json: ['expand-parent'],
      input_json: { cursor_ref: 'cursor:001', mailbox_ref: 'mailbox:primary' },
    }
    expect(matchesWorkPlannerExpansionIdentity(existing, 'parent', child)).toBe(true)
    expect(
      matchesWorkPlannerExpansionIdentity(
        { ...existing, input_json: { ...existing.input_json, cursor_ref: 'different' } },
        'parent',
        child
      )
    ).toBe(false)
  })

  it('deduplicates the same source-backed frontier across evaluation pages', () => {
    const frontierChild: WorkPlannerDynamicChildNodePlan = {
      expansion_key: 'frontier/semantic-identity',
      node_key: 'evidence_frontier_semantic_identity',
      node_type: 'source_partition',
      execution_pool: 'coordinator',
      depends_on: ['evidence_evaluation'],
      input: {
        operation: 'evidence_research.frontier_expansion',
        partition: { partition_key: 'mailbox:primary' },
        frontier_terms: [
          {
            value: 'Emil Pölzlhuber',
            kind: 'named_entity',
            reason: 'named_phrase',
            fingerprint: 'term-fingerprint',
            state: 'accepted',
            source_refs: ['email_message:first-page'],
            discovery_node_key: 'evidence_evaluation',
          },
        ],
      },
    }
    const existing = {
      parent_node_id: 'evidence-evaluation-node',
      expansion_key: frontierChild.expansion_key,
      node_type: frontierChild.node_type,
      execution_pool: frontierChild.execution_pool,
      required: true,
      priority: 100,
      cost_class: 'low' as const,
      latency_class: 'fast' as const,
      parallelizable: true,
      timeout_ms: 10_000,
      max_attempts: 3,
      depends_on_json: ['evidence_evaluation'],
      input_json: {
        ...frontierChild.input,
        frontier_terms: [
          {
            ...(frontierChild.input.frontier_terms as Array<Record<string, unknown>>)[0],
            source_refs: ['email_message:later-page'],
            discovery_node_key: 'evidence_evaluation',
          },
        ],
      },
    }

    expect(
      matchesWorkPlannerExpansionIdentity(existing, 'evidence-evaluation-node', frontierChild)
    ).toBe(true)
  })

  it('claims frontier fingerprints once across the whole WorkPlanner run', () => {
    const claimed = new Set(['existing'])
    const child: WorkPlannerDynamicChildNodePlan = {
      expansion_key: 'frontier/requested',
      node_key: 'evidence_frontier_requested',
      node_type: 'source_partition',
      execution_pool: 'coordinator',
      input: {
        operation: 'evidence_research.frontier_expansion',
        frontier_terms: [
          { value: 'Existing', fingerprint: 'existing' },
          { value: 'New lead', fingerprint: 'new-lead' },
        ],
      },
    }

    const canonical = claimWorkPlannerEvidenceFrontier(child, claimed)
    expect(canonical?.input.frontier_terms).toEqual([
      { value: 'New lead', fingerprint: 'new-lead' },
    ])
    expect(canonical?.node_key).not.toBe(child.node_key)
    expect(claimed).toEqual(new Set(['existing', 'new-lead']))
    expect(claimWorkPlannerEvidenceFrontier(child, claimed)).toBeNull()
  })

  it('marks dispatch only through the current owner/generation fence', async () => {
    const stale = updateDb(undefined)
    const staleService = new WorkPlannerService(stale.db, [])
    const staleEvent = vi.spyOn(staleService as any, 'appendEvent')
    await expect(
      staleService.markNodeDispatched({
        tenantId: 'tenant',
        runId: 'run',
        nodeId: 'node',
        workerId: 'worker-1',
        leaseGeneration: '7',
      })
    ).resolves.toBe(false)
    expect(staleEvent).not.toHaveBeenCalled()

    const current = updateDb({ id: 'node', node_key: 'candidate-page' })
    const currentService = new WorkPlannerService(current.db, [])
    vi.spyOn(currentService as any, 'appendEvent').mockResolvedValue(undefined)
    await expect(
      currentService.markNodeDispatched({
        tenantId: 'tenant',
        runId: 'run',
        nodeId: 'node',
        workerId: 'worker-1',
        leaseGeneration: '7',
      })
    ).resolves.toBe(true)
    expect(current.wheres).toContainEqual(['status', '=', 'running'])
    expect(current.wheres).toContainEqual(['lease_owner', '=', 'worker-1'])
    expect(current.wheres).toContainEqual(['lease_generation', '=', '7'])
  })

  it('locks the run before its node when checkpointing progress', async () => {
    let enterRunLock!: () => void
    let releaseRunLock!: () => void
    const runLockEntered = new Promise<void>((resolve) => {
      enterRunLock = resolve
    })
    const runLockAcquired = new Promise<void>((resolve) => {
      releaseRunLock = resolve
    })
    const nodeRead = vi.fn(async () => ({
      id: 'node-1',
      node_key: 'candidate-page',
      progress_fingerprint: null,
      consecutive_no_progress_slices: 0,
    }))
    const db: any = {
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
      }),
      selectFrom: (table: string) => {
        const builder: any = {
          select: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          executeTakeFirst: async () => {
            if (table === 'workplanner_run') {
              enterRunLock()
              await runLockAcquired
              return { id: 'run-1', status: 'running' }
            }
            return nodeRead()
          },
        }
        return builder
      },
      updateTable: () => {
        const builder: any = {
          set: () => builder,
          where: () => builder,
          execute: async () => [],
        }
        return builder
      },
      insertInto: () => {
        const builder: any = {
          values: () => builder,
          execute: async () => [],
        }
        return builder
      },
    }
    const service = new WorkPlannerService(db, [])

    const checkpoint = service.checkpointNodeProgress({
      tenantId: 'tenant-1',
      runId: 'run-1',
      nodeId: 'node-1',
      workerId: 'worker-1',
      leaseGeneration: '7',
      checkpoint: { cursor: 'bounded' },
      progressFingerprint: 'page-1',
      disposition: 'progressed',
    })
    await runLockEntered
    expect(nodeRead).not.toHaveBeenCalled()
    releaseRunLock()

    await expect(checkpoint).resolves.toMatchObject({
      progress_fingerprint: 'page-1',
      consecutive_no_progress_slices: 0,
    })
    expect(nodeRead).toHaveBeenCalledOnce()
  })

  it('opens after three identical slices but ignores waits and backpressure', () => {
    const states = [0, 1, 2].reduce<ReturnType<typeof advanceWorkPlannerProgressSlice>>(
      (previous) =>
        advanceWorkPlannerProgressSlice({
          previousFingerprint: previous.progress_fingerprint,
          previousConsecutiveNoProgressSlices: previous.consecutive_no_progress_slices,
          progressFingerprint: 'same',
          disposition: 'unchanged',
        }),
      {
        progress_fingerprint: 'same',
        consecutive_no_progress_slices: 0,
        circuit_breaker_open: false,
        requires_operation_decision: false,
      }
    )
    expect(states).toMatchObject({
      consecutive_no_progress_slices: 3,
      circuit_breaker_open: true,
      requires_operation_decision: true,
    })
    for (const disposition of ['waiting', 'backpressure'] as const) {
      expect(
        advanceWorkPlannerProgressSlice({
          previousFingerprint: 'same',
          previousConsecutiveNoProgressSlices: 2,
          progressFingerprint: 'same',
          disposition,
        })
      ).toMatchObject({
        consecutive_no_progress_slices: 0,
        circuit_breaker_open: false,
        requires_operation_decision: false,
      })
    }
  })
})

describe('WorkPlanner v2 terminalization policy fences', () => {
  it('re-reads the Full frontier after waiting for a concurrent coverage upgrade', async () => {
    let enterRunLock!: () => void
    let releaseRunLock!: () => void
    const runLockEntered = new Promise<void>((resolve) => {
      enterRunLock = resolve
    })
    const coverageCommitted = new Promise<void>((resolve) => {
      releaseRunLock = resolve
    })
    const run: Record<string, any> = {
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'running',
      plan_version: WORKPLANNER_PLAN_VERSION_V2,
      operation_deadline_at: new Date('2026-07-24T09:00:00Z'),
      coverage_json: {
        execution_policy: { effective_coverage_goal: 'sufficient' },
      },
      metrics_json: {},
      lease_owner: null,
      lease_until: null,
    }
    const nodes = [
      {
        id: 'node-1',
        tenant_id: 'tenant-1',
        run_id: 'run-1',
        node_key: 'candidate-resumed',
        node_type: 'candidate_discovery',
        status: 'queued',
        required: true,
        depends_on_json: [],
        output_json: {},
        error_json: null,
        created_at: new Date(),
      },
    ]
    const runPatches: Record<string, unknown>[] = []
    const db: any = {
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
      }),
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          orderBy: () => builder,
          executeTakeFirst: async () => {
            if (table !== 'workplanner_run') return undefined
            enterRunLock()
            await coverageCommitted
            return run
          },
          execute: async () => (table === 'workplanner_node' ? nodes : []),
        }
        return builder
      },
      updateTable: (table: string) => {
        let patch: Record<string, unknown> = {}
        const builder: any = {
          set: (value: Record<string, unknown>) => {
            patch = value
            return builder
          },
          where: () => builder,
          returningAll: () => builder,
          executeTakeFirst: async () => {
            if (table === 'workplanner_run') {
              runPatches.push(patch)
              Object.assign(run, patch)
              return run
            }
            return undefined
          },
          execute: async () => [],
        }
        return builder
      },
    }
    const service = new WorkPlannerService(db, [])
    vi.spyOn(service as any, 'appendEvent').mockResolvedValue(undefined)
    vi.spyOn(service, 'getStatus').mockImplementation(async () => ({ ...run }) as any)

    const finalization = (service as any).finalize('tenant-1', 'run-1')
    await runLockEntered
    run.operation_deadline_at = null
    run.coverage_json = {
      execution_policy: { effective_coverage_goal: 'exhaustive' },
    }
    releaseRunLock()

    await expect(finalization).resolves.toMatchObject({ status: 'running' })
    expect(runPatches).toEqual(
      expect.arrayContaining([expect.objectContaining({ status: 'running', completed_at: null })])
    )
    expect(runPatches).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: expect.stringMatching(/completed|partial|timed_out/) }),
      ])
    )
  })

  it('does not time out after a concurrent Full upgrade clears the deadline', async () => {
    let enterRunLock!: () => void
    let releaseRunLock!: () => void
    const runLockEntered = new Promise<void>((resolve) => {
      enterRunLock = resolve
    })
    const coverageCommitted = new Promise<void>((resolve) => {
      releaseRunLock = resolve
    })
    const run: Record<string, any> = {
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'running',
      plan_version: WORKPLANNER_PLAN_VERSION_V2,
      operation_deadline_at: new Date('2020-01-01T00:00:00Z'),
      coverage_json: {
        execution_policy: { effective_coverage_goal: 'sufficient' },
      },
      metrics_json: {},
    }
    const updateTable = vi.fn()
    const db: any = {
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
      }),
      selectFrom: () => {
        const builder: any = {
          selectAll: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          executeTakeFirst: async () => {
            enterRunLock()
            await coverageCommitted
            return run
          },
        }
        return builder
      },
      updateTable,
    }
    const service = new WorkPlannerService(db, [])
    vi.spyOn(service, 'getStatus').mockImplementation(async () => ({ ...run }) as any)

    const timeout = (service as any).timeOutRun('tenant-1', 'run-1')
    await runLockEntered
    run.operation_deadline_at = null
    run.coverage_json = {
      execution_policy: { effective_coverage_goal: 'exhaustive' },
    }
    releaseRunLock()

    await expect(timeout).resolves.toMatchObject({ status: 'running' })
    expect(updateTable).not.toHaveBeenCalled()
  })

  it('keeps live node executions running when timeout persistence rolls back', async () => {
    const run = {
      id: 'run-1',
      tenant_id: 'tenant-1',
      status: 'running',
      plan_version: WORKPLANNER_PLAN_VERSION_V2,
      operation_deadline_at: new Date('2020-01-01T00:00:00Z'),
      coverage_json: {
        execution_policy: { effective_coverage_goal: 'sufficient' },
      },
      metrics_json: {},
    }
    const db: any = {
      transaction: () => ({
        execute: async (callback: (transaction: any) => Promise<unknown>) => callback(db),
      }),
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder,
          where: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          orderBy: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? run : undefined),
          execute: async () => [],
        }
        return builder
      },
      updateTable: (table: string) => {
        const builder: any = {
          set: () => builder,
          where: () => builder,
          returning: () => builder,
          execute: async () => [],
          executeTakeFirst: async () => (table === 'workplanner_run' ? run : undefined),
        }
        return builder
      },
    }
    const service = new WorkPlannerService(db, [])
    const abortRunNodes = vi.spyOn(service as any, 'abortRunNodes')
    vi.spyOn(service as any, 'appendEvent').mockRejectedValue(new Error('event insert failed'))

    await expect((service as any).timeOutRun('tenant-1', 'run-1')).rejects.toThrow(
      'event insert failed'
    )
    expect(abortRunNodes).not.toHaveBeenCalled()
  })
})

describe('WorkPlanner v2 safe persistence and migration contract', () => {
  it('rejects raw/provider payloads while allowing explicit policy observations', () => {
    expect(() =>
      assertSafeWorkPlannerPersistedValue({ nested: { provider_payload: { secret: true } } })
    ).toThrow(WorkPlannerError)
    expect(() =>
      assertSafeWorkPlannerPersistedValue({
        raw_bodies_included: false,
        file_bytes_accessed: false,
        source_refs: ['email_message:1'],
      })
    ).not.toThrow()
  })

  it('adds v2 planner state and idempotent expansion constraints', () => {
    expect(migrationSql).toMatch(/ADD COLUMN operation_deadline_at TIMESTAMPTZ/i)
    expect(migrationSql).toMatch(/ADD COLUMN checkpoint_json JSONB NOT NULL DEFAULT '\{\}'::jsonb/i)
    expect(migrationSql).toMatch(/'dispatched'/i)
    expect(migrationSql).toMatch(
      /UNIQUE INDEX idx_workplanner_node_expansion_identity[\s\S]*parent_node_id[\s\S]*expansion_key/i
    )
    expect(migrationSql).toMatch(
      /FOREIGN KEY \(tenant_id, run_id, parent_node_id\)[\s\S]*workplanner_node/i
    )
  })

  it('adds tenant-safe bounded Evidence Research projection tables and links', () => {
    expect(migrationSql).toMatch(/ADD COLUMN workplanner_run_id UUID/i)
    expect(migrationSql).toMatch(/ADD COLUMN tool_broker_run_id UUID/i)
    expect(migrationSql).toMatch(/ADD COLUMN chat_turn_id UUID/i)
    expect(migrationSql).toMatch(/CREATE TABLE public\.evidence_research_candidate/i)
    expect(migrationSql).toMatch(/CREATE TABLE public\.evidence_research_finding/i)
    expect(migrationSql.match(/FORCE ROW LEVEL SECURITY/gi)?.length).toBeGreaterThanOrEqual(2)
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
    expect(migrationSql).toMatch(/sara_safe_bounded_metadata_json/i)
    expect(migrationSql).not.toMatch(/\braw_body\s+(TEXT|JSONB|BYTEA)/i)
    expect(migrationSql).not.toMatch(/\bprovider_payload\s+(TEXT|JSONB|BYTEA)/i)
  })
})
