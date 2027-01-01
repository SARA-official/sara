import { partitionChildren, partitionNodeKey } from './EvidenceResearchNodePlans'
import { describe, expect, it, vi } from 'vitest'
import {
  EmailRetrievalWorkPlannerNodeExecutor,
  type WorkPlannerNodeExecutionContext,
  type WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'
import {
  createWorkPlannerNodeWatchdog,
  WorkPlannerError,
  WorkPlannerService,
  buildWorkPlannerPartialResult,
  retrievalCoverageGapCodes,
  collectDeclaredDependencyOutputs,
  createDefaultWorkPlannerNodeExecutors,
  dispatchWorkPlannerNodeExecution,
  dueEvidenceResearchReportNode,
  raceWithAbortSignal,
  readWorkPlannerContinuation,
  resolveWorkPlannerNodeExecutor,
  resolveDependencyBlockedNodeKeys,
  resolveDependencyReopenedNodeKeys,
  resolveWorkPlannerExpiredNodeRecovery,
  resolveWorkPlannerDeadline,
  validateWorkPlannerPlan,
  shouldRetryNodeFailure,
  workPlannerNodeFailure,
} from './WorkPlannerService'
import { MailboxOwnerScopeError } from '../services/MailIdentityService'
import {
  WORKPLANNER_CONTINUATION_VERSION,
  WORKPLANNER_PLAN_VERSION,
  type WorkPlannerNodePlanV1,
  type WorkPlannerNodeContinuation,
  type WorkPlannerNodeExecutionResult,
  type WorkPlannerPlan,
} from './types'

function plan(nodes: WorkPlannerNodePlanV1[]): WorkPlannerPlan {
  return {
    version: WORKPLANNER_PLAN_VERSION,
    capability_id: 'test.capability',
    capability_version: 'v1',
    budget_profile: 'balanced',
    nodes,
  }
}

function context(
  continuation: WorkPlannerNodeContinuation | null = null
): WorkPlannerNodeExecutionContext {
  return {
    tenantId: 'tenant',
    runId: 'run',
    nodeId: 'node',
    nodeKey: 'retrieve',
    nodeType: 'prepared_lookup',
    input: {},
    dependencyOutputs: {},
    continuation,
    signal: new AbortController().signal,
    isCancellationRequested: async () => false,
  }
}

function updateDb(returned: unknown) {
  const state: { set: Record<string, unknown> | null; where: unknown[][] } = {
    set: null,
    where: [],
  }
  const builder: any = {
    set(value: Record<string, unknown>) {
      state.set = value
      return this
    },
    where(...args: unknown[]) {
      state.where.push(args)
      return this
    },
    returning() {
      return this
    },
    returningAll() {
      return this
    },
    async executeTakeFirst() {
      return returned
    },
  }
  return { db: { updateTable: () => builder } as any, state }
}

describe('WorkPlanner plan validation', () => {
  it('accepts an acyclic metadata-safe plan', () => {
    expect(
      validateWorkPlannerPlan(
        plan([
          {
            node_key: 'retrieve',
            node_type: 'email_retrieval',
            input: { query_terms: ['Heinz Schnorr'] },
          },
          {
            node_key: 'pack',
            node_type: 'final_pack',
            depends_on: ['retrieve'],
            input: { result_mode: 'summary' },
          },
        ])
      )
    ).toMatchObject({ nodes: [{ node_key: 'retrieve' }, { node_key: 'pack' }] })
  })

  it('accepts a 3-hour research node timeout and rejects anything longer', () => {
    expect(() => validateWorkPlannerPlan(plan([{
      node_key: 'research', node_type: 'prepared_lookup', input: {}, timeout_ms: 10_800_000,
    }]))).not.toThrow()
    expect(() => validateWorkPlannerPlan(plan([{
      node_key: 'research', node_type: 'prepared_lookup', input: {}, timeout_ms: 10_800_001,
    }]))).toThrow(/invalid timeout/i)
  })

  it('retries a retryable reduction delivery-unknown until max_attempts is spent', () => {
    const node = {
      node_type: 'dossier_reduction',
      input_json: { operation: 'evidence_research.dossier_reduction_chunk' },
      max_attempts: 3,
    } as any
    const failure = { code: 'PROVIDER_DELIVERY_UNKNOWN', retryable: true }
    expect(shouldRetryNodeFailure({ ...node, attempt: 1 }, failure)).toBe(true)
    expect(shouldRetryNodeFailure({ ...node, attempt: 3 }, failure)).toBe(false)
  })

  it('rejects cycles and unsafe persisted fields', () => {
    expect(() =>
      validateWorkPlannerPlan(
        plan([
          { node_key: 'a', node_type: 'prepared_lookup', depends_on: ['b'], input: {} },
          { node_key: 'b', node_type: 'prepared_lookup', depends_on: ['a'], input: {} },
        ])
      )
    ).toThrow(WorkPlannerError)
    expect(() =>
      validateWorkPlannerPlan(
        plan([
          {
            node_key: 'unsafe',
            node_type: 'prepared_lookup',
            input: { raw_body: 'must never enter planner persistence' },
          },
        ])
      )
    ).toThrow(/forbidden persisted field/i)
  })

  it('allows explicit boolean source-policy observations without allowing source content', () => {
    expect(() =>
      validateWorkPlannerPlan(
        plan([
          {
            node_key: 'policy',
            node_type: 'prepared_lookup',
            input: { raw_bodies_included: false, file_bytes_accessed: false },
          },
        ])
      )
    ).not.toThrow()
  })

  it('derives a deadline from metadata before falling back to the budget profile', () => {
    const createdAt = new Date('2026-07-10T10:00:00.000Z')
    expect(
      resolveWorkPlannerDeadline(
        { budget_profile: 'balanced', metadata: { run_timeout_ms: 5_000 } },
        createdAt
      ).toISOString()
    ).toBe('2026-07-10T10:00:05.000Z')
    expect(
      resolveWorkPlannerDeadline(
        {
          budget_profile: 'fast',
          metadata: { deadline_at: '2026-07-10T10:01:00.000Z' },
        },
        createdAt
      ).toISOString()
    ).toBe('2026-07-10T10:01:00.000Z')
  })
})

describe('WorkPlanner specialized dispatch recovery', () => {
  it('does not spend research execution attempts on repeated expired worker leases', () => {
    for (const status of ['running', 'dispatched'] as const) {
      for (const attempt of [1, 3]) {
        expect(resolveWorkPlannerExpiredNodeRecovery({
          capabilityId: 'workspace.evidence-research', status, attempt, maxAttempts: attempt,
        })).toEqual({ retryable: true, refundAttempt: true, attemptConsumed: false })
      }
    }
    // The evaluation lease path has a stricter legacy allowance; lease loss is
    // still not proof of an executor failure in a durable research operation.
    expect(resolveWorkPlannerExpiredNodeRecovery({ capabilityId: 'workspace.evidence-research',
      status: 'running', attempt: 2, maxAttempts: 1,
    })).toEqual({ retryable: true, refundAttempt: true, attemptConsumed: false })
    expect(resolveWorkPlannerExpiredNodeRecovery({ capabilityId: 'other.capability',
      status: 'running', attempt: 3, maxAttempts: 3,
    })).toEqual({ retryable: false, refundAttempt: false, attemptConsumed: true })
  })

  it('requeues an exhausted research lease through tenant and generation fences without resetting progress', async () => {
    const nodes = [
      { id: 'research-node', run_id: 'research-run', node_key: 'partition', status: 'running',
        attempt: 3, max_attempts: 3, lease_generation: 7,
        metrics_json: { retained: true, liveness: { last_activity_at: '2026-10-22T16:00:00Z', current_stage: 'partition' } } },
      { id: 'other-node', run_id: 'other-run', node_key: 'lookup', status: 'running',
        attempt: 3, max_attempts: 3, lease_generation: 8 },
    ]
    const writes: Array<{ table: string; set?: Record<string, any>; where: unknown[][] }> = []
    const selections: Array<{ table: string; where: unknown[][] }> = []
    const chain = (row: unknown, rows: unknown[], record: { set?: Record<string, any>; where: unknown[][] }): any => {
      const proxy: any = new Proxy({}, { get(_target, key) {
        if (key === 'then') return undefined
        if (key === 'execute') return async () => rows
        if (key === 'executeTakeFirst') return async () => row
        return (...args: unknown[]) => {
          if (key === 'where') record.where.push(args)
          if (key === 'set') record.set = args[0] as Record<string, any>
          return proxy
        }
      } })
      return proxy
    }
    const fake: any = {
      selectFrom(table: string) {
        const record = { table, where: [] as unknown[][] }; selections.push(record)
        const proxy: any = new Proxy({}, { get(_target, key) {
          if (key === 'then') return undefined
          if (key === 'execute') return async () => nodes
          if (key === 'executeTakeFirst') return async () => ({ capability_id:
            record.where.some(args => args[0] === 'id' && args[2] === 'research-run')
              ? 'workspace.evidence-research' : 'other.capability' })
          return (...args: unknown[]) => { if (key === 'where') record.where.push(args); return proxy }
        } })
        return proxy
      },
      updateTable(table: string) {
        const record = { table, where: [] as unknown[][] }; writes.push(record)
        return chain({ id: 'updated' }, [], record)
      },
      insertInto() { return chain({ id: 'event' }, [], { where: [] }) },
    }
    await expect(new WorkPlannerService(fake, []).recoverExpiredLeases({ tenantId: 'tenant-A',
      workerId: 'new-worker', limit: 2 })).resolves.toEqual({ recovered_node_count: 2 })
    expect(writes[0]?.set).toMatchObject({ status: 'retry_scheduled', lease_owner: null,
      lease_until: null, finished_at: null })
    expect(writes[0]?.set?.attempt.toOperationNode().sqlFragments.join('')).toBe('GREATEST(attempt - 1, 0)')
    expect(writes[0]?.where).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant-A'], ['id', '=', 'research-node'], ['lease_generation', '=', 7],
      ['status', 'in', ['running', 'dispatched']], ['lease_until', '<', expect.any(Date)],
    ]))
    const metrics = JSON.parse(writes[0]?.set?.metrics_json.toOperationNode().parameters[0].value)
    expect(metrics).toMatchObject({ retained: true, liveness: { current_stage: 'partition',
      last_activity_at: '2026-10-22T16:00:00Z', reset_authorized_at: expect.any(String) } })
    for (const field of ['checkpoint_json', 'output_json', 'progress_fingerprint',
      'consecutive_no_progress_slices', 'max_attempts']) expect(writes[0]?.set).not.toHaveProperty(field)
    expect(writes[1]?.set).toMatchObject({ status: 'failed', attempt: 3 })
    expect(selections.filter(row => row.table === 'workplanner_run').every(row =>
      row.where.some(args => args[0] === 'tenant_id' && args[2] === 'tenant-A'))).toBe(true)
  })

  it('refunds a transport-owned dispatched attempt after a worker restart', () => {
    expect(
      resolveWorkPlannerExpiredNodeRecovery({
        status: 'dispatched',
        attempt: 1,
        maxAttempts: 1,
      })
    ).toEqual({
      retryable: true,
      refundAttempt: true,
      attemptConsumed: false,
    })
    expect(
      resolveWorkPlannerExpiredNodeRecovery({
        status: 'running',
        attempt: 1,
        maxAttempts: 1,
      })
    ).toEqual({
      retryable: false,
      refundAttempt: false,
      attemptConsumed: true,
    })
  })
})

describe('WorkPlanner partial results', () => {
  it('propagates a failed dependency through every queued descendant', () => {
    const blocked = resolveDependencyBlockedNodeKeys([
      {
        node_key: 'source',
        status: 'failed',
        required: true,
        depends_on_json: [],
        error_json: { code: 'SOURCE_FAILED' },
      },
      {
        node_key: 'intermediate',
        status: 'queued',
        required: true,
        depends_on_json: ['source'],
        error_json: null,
      },
      {
        node_key: 'final-pack',
        status: 'waiting_for_background',
        required: true,
        depends_on_json: ['intermediate'],
        error_json: null,
      },
      {
        node_key: 'independent',
        status: 'queued',
        required: true,
        depends_on_json: [],
        error_json: null,
      },
    ] as any)

    expect([...blocked]).toEqual(['intermediate', 'final-pack'])
  })

  it('does not let an optional failure poison required reduction and delivery nodes', () => {
    const nodes = [
      {
        node_key: 'optional-preparation',
        status: 'failed',
        required: false,
        depends_on_json: [],
        error_json: { code: 'ASSET_PREPARATION_FAILED' },
      },
      {
        node_key: 'dossier',
        status: 'skipped',
        required: true,
        depends_on_json: ['optional-preparation'],
        error_json: { code: 'DEPENDENCY_FAILED' },
      },
      {
        node_key: 'delivery',
        status: 'skipped',
        required: true,
        depends_on_json: ['dossier'],
        error_json: { code: 'DEPENDENCY_FAILED' },
      },
    ] as any

    expect([...resolveDependencyBlockedNodeKeys(nodes)]).toEqual([])
    expect([...resolveDependencyReopenedNodeKeys(nodes)]).toEqual(['dossier', 'delivery'])
  })

  it('keeps descendants of a required failure blocked', () => {
    const nodes = [
      {
        node_key: 'required-source',
        status: 'failed',
        required: true,
        depends_on_json: [],
        error_json: { code: 'SOURCE_FAILED' },
      },
      {
        node_key: 'optional-enrichment',
        status: 'skipped',
        required: false,
        depends_on_json: ['required-source'],
        error_json: { code: 'DEPENDENCY_FAILED' },
      },
      {
        node_key: 'delivery',
        status: 'skipped',
        required: true,
        depends_on_json: ['optional-enrichment'],
        error_json: { code: 'DEPENDENCY_FAILED' },
      },
    ] as any

    expect([...resolveDependencyBlockedNodeKeys(nodes)]).toEqual([
      'optional-enrichment',
      'delivery',
    ])
    expect([...resolveDependencyReopenedNodeKeys(nodes)]).toEqual([])
  })

  it('keeps optional failures as explicit coverage gaps', () => {
    const result = buildWorkPlannerPartialResult(
      [
        {
          node_key: 'retrieve',
          status: 'completed',
          required: true,
          output_json: { candidate_refs: ['email_message:1'] },
          error_json: null,
        },
        {
          node_key: 'optional-provider',
          status: 'failed',
          required: false,
          output_json: null,
          error_json: { code: 'PROVIDER_TIMEOUT' },
        },
        {
          node_key: 'dependent-pack',
          status: 'skipped',
          required: true,
          output_json: null,
          error_json: { code: 'DEPENDENCY_FAILED' },
        },
      ] as any,
      'partial'
    )
    expect(result.usable_evidence).toEqual([{ node_key: 'retrieve', refs: ['email_message:1'] }])
    expect(result.failed_nodes).toEqual([
      { node_key: 'optional-provider', required: false, error_code: 'PROVIDER_TIMEOUT' },
    ])
    expect(result.coverage_gaps).toContain('Node optional-provider failed.')
    expect(result.coverage_gaps).toContain(
      'Node dependent-pack was skipped because a dependency did not complete.'
    )
  })

  it('excludes retired Evidence Research child generations from terminal results', () => {
    const result = buildWorkPlannerPartialResult(
      [
        {
          node_key: 'request_normalization',
          parent_node_id: null,
          input_json: { scope_revision: 1 },
          status: 'completed',
          required: true,
          output_json: null,
          error_json: null,
        },
        {
          node_key: 'candidate_discovery_old',
          parent_node_id: 'root-node',
          input_json: { scope_revision: 0 },
          status: 'failed',
          required: true,
          output_json: { candidate_refs: ['email_message:old'] },
          error_json: { code: 'OLD_SCOPE_FAILED' },
        },
        {
          node_key: 'candidate_discovery_r1',
          parent_node_id: 'root-node',
          input_json: { scope_revision: 1 },
          status: 'completed',
          required: false,
          output_json: { candidate_refs: ['email_message:current'] },
          error_json: null,
        },
      ] as any,
      'completed'
    )

    expect(result.completed_nodes).toEqual(['request_normalization', 'candidate_discovery_r1'])
    expect(result.failed_nodes).toEqual([])
    expect(result.usable_evidence).toEqual([
      { node_key: 'request_normalization', refs: [] },
      { node_key: 'candidate_discovery_r1', refs: ['email_message:current'] },
    ])
    expect(result.coverage_gaps).toEqual([])
  })

  it("carries a retrieval node's branch-level coverage gaps into the run as stable codes", () => {
    const result = buildWorkPlannerPartialResult(
      [
        {
          node_key: 'retrieve',
          status: 'completed',
          required: true,
          error_json: null,
          // The shape `EmailRetrievalWorkPlannerNodeExecutor` persists: `output.coverage` is the
          // gateway's `fusion.coverage`, gap objects included.
          output_json: {
            schema: 'sara.workplanner.email-retrieval-node.v2',
            candidate_refs: ['email_message:1'],
            coverage: {
              requested_branches: ['sparse', 'dense', 'graph', 'atomic'],
              complete_for_request: false,
              gaps: [
                {
                  gap_ref: 'atomic:representation_store_unreadable',
                  branch: 'atomic',
                  code: 'representation_store_unreadable',
                  severity: 'error',
                  message: 'The representation binding table is not readable.',
                  retryable: false,
                  resume_token: null,
                },
                {
                  gap_ref: 'atomic:coverage_unavailable',
                  branch: 'atomic',
                  code: 'coverage_unavailable',
                  severity: 'error',
                  message: 'The atomic retrieval branch has unavailable coverage.',
                  retryable: false,
                  resume_token: null,
                },
                {
                  gap_ref: 'sparse:branch_partial',
                  branch: 'sparse',
                  code: 'branch_partial',
                  severity: 'warning',
                  message: 'The sparse retrieval branch returned partial coverage.',
                  retryable: true,
                  resume_token: 'sparse:after:5',
                },
                {
                  gap_ref: 'fusion:result_budget_exhausted',
                  branch: null,
                  code: 'result_budget_exhausted',
                },
                { code: '' },
                'not a gap',
              ],
            },
          },
        },
        {
          node_key: 'synthesize',
          status: 'completed',
          required: true,
          output_json: { coverage: { gaps: [] } },
          error_json: null,
        },
      ] as any,
      'completed'
    )

    expect(result.coverage_gaps).toEqual([
      'retrieval.atomic.coverage_unavailable',
      'retrieval.atomic.representation_store_unreadable',
      'retrieval.fusion.result_budget_exhausted',
      'retrieval.sparse.branch_partial',
    ])
    expect(retrievalCoverageGapCodes([{ output_json: null }, { output_json: {} }])).toEqual([])
  })

  it('aggregates every supported evidence-ref family without duplicates', () => {
    const result = buildWorkPlannerPartialResult(
      [
        {
          node_key: 'synthesize',
          status: 'completed',
          required: true,
          output_json: {
            candidate_refs: ['candidate:1'],
            source_chain_refs: ['chain:1'],
            evidence_refs: ['evidence:1', 'candidate:1'],
            visual_page_refs: ['page:1'],
            dossier_refs: ['dossier:1'],
            contradiction_refs: ['contradiction:1'],
          },
          error_json: null,
        },
      ] as any,
      'completed'
    )

    expect(result.usable_evidence[0]?.refs).toEqual([
      'candidate:1',
      'chain:1',
      'evidence:1',
      'page:1',
      'dossier:1',
      'contradiction:1',
    ])
  })

  it('loads outputs only from declared completed dependencies', () => {
    expect(
      collectDeclaredDependencyOutputs(['completed-dependency', 'incomplete-dependency'], [
        {
          node_key: 'completed-dependency',
          status: 'completed',
          output_json: { evidence_refs: ['evidence:1'] },
        },
        {
          node_key: 'incomplete-dependency',
          status: 'running',
          output_json: { evidence_refs: ['evidence:2'] },
        },
        {
          node_key: 'undeclared-completed',
          status: 'completed',
          output_json: { evidence_refs: ['evidence:3'] },
        },
      ] as any)
    ).toEqual({ 'completed-dependency': { evidence_refs: ['evidence:1'] } })
  })

  it('marks deadline gaps as unknown partial work rather than a negative result', () => {
    const result = buildWorkPlannerPartialResult(
      [
        {
          node_key: 'completed-source',
          status: 'completed',
          required: true,
          output_json: { evidence_refs: ['evidence:1'] },
          error_json: null,
        },
        {
          node_key: 'slow-source',
          status: 'skipped',
          required: true,
          output_json: null,
          error_json: { code: 'RUN_DEADLINE_EXCEEDED' },
        },
      ] as any,
      'timed_out'
    )

    expect(result.status).toBe('timed_out')
    expect(result.usable_evidence[0]?.refs).toEqual(['evidence:1'])
    expect(result.coverage_gaps).toEqual([
      'Node slow-source did not complete before the run deadline.',
    ])
    expect(JSON.stringify(result)).not.toMatch(/no results|not found/i)
  })
})

describe('WorkPlanner continuation and cancellation runtime', () => {
  const continuation: WorkPlannerNodeContinuation = {
    version: WORKPLANNER_CONTINUATION_VERSION,
    token: 'continuation-1',
    resume_at: '2026-07-10T10:00:00.000Z',
  }

  it('dispatches persisted continuation state through resume without rerunning execute', async () => {
    const executor: WorkPlannerNodeExecutor = {
      supports: () => true,
      execute: vi.fn(
        async (
          _context: WorkPlannerNodeExecutionContext
        ): Promise<WorkPlannerNodeExecutionResult> => ({
          status: 'completed',
          output: { path: 'execute' },
        })
      ),
      resume: vi.fn(
        async (
          _context: WorkPlannerNodeExecutionContext,
          _continuation: WorkPlannerNodeContinuation
        ): Promise<WorkPlannerNodeExecutionResult> => ({
          status: 'completed',
          output: { path: 'resume' },
        })
      ),
    }

    await expect(
      dispatchWorkPlannerNodeExecution(executor, context(continuation))
    ).resolves.toEqual({
      status: 'completed',
      output: { path: 'resume' },
    })
    expect(executor.execute).not.toHaveBeenCalled()
    expect(executor.resume).toHaveBeenCalledWith(expect.any(Object), continuation)
  })

  it('promotes a due waiting node to retry_scheduled only with a valid continuation', async () => {
    const node = {
      id: 'node',
      output_json: { _workplanner_continuation: continuation },
      status: 'waiting_for_background',
    }
    const updates: Record<string, unknown>[] = []
    const selectBuilder: any = {
      selectAll() {
        return this
      },
      where() {
        return this
      },
      async execute() {
        return [node]
      },
    }
    const updateBuilder: any = {
      set(value: Record<string, unknown>) {
        updates.push(value)
        return this
      },
      where() {
        return this
      },
      returning() {
        return this
      },
      async executeTakeFirst() {
        return { id: 'node' }
      },
    }
    const service = new WorkPlannerService(
      {
        selectFrom: () => selectBuilder,
        updateTable: () => updateBuilder,
      } as any,
      []
    )

    await expect((service as any).transitionDueContinuations('tenant', 'run')).resolves.toBe(true)
    expect(readWorkPlannerContinuation(node.output_json)).toEqual(continuation)
    expect(updates).toContainEqual(
      expect.objectContaining({ status: 'retry_scheduled', error_json: null })
    )
  })

  it('rejects an active executor promise when its cooperative signal is aborted', async () => {
    const controller = new AbortController()
    let executorObservedAbort = false
    const executorPromise = new Promise<never>((_resolve, reject) => {
      controller.signal.addEventListener('abort', () => {
        executorObservedAbort = true
        reject(controller.signal.reason)
      })
    })
    const raced = raceWithAbortSignal(executorPromise, controller.signal)
    const reason = new DOMException('Cancellation requested.', 'AbortError')

    controller.abort(reason)

    await expect(raced).rejects.toBe(reason)
    expect(executorObservedAbort).toBe(true)
  })

  it('aborts every active node controller registered for a cancelled run', () => {
    const service = new WorkPlannerService({} as any, [])
    const runtime = service as any
    const first = new AbortController()
    const second = new AbortController()
    runtime.registerNodeController('tenant', 'run', 'first', first)
    runtime.registerNodeController('tenant', 'run', 'second', second)

    const reason = new DOMException('Cancellation requested.', 'AbortError')
    runtime.abortRunNodes('tenant', 'run', reason)

    expect(first.signal.aborted).toBe(true)
    expect(second.signal.aborted).toBe(true)
    expect(first.signal.reason).toBe(reason)
  })

  it('rejects dispatched-node deferral after cancellation wins the run lock', async () => {
    const updateTable = vi.fn()
    const selectBuilder: any = {
      select: () => selectBuilder,
      where: () => selectBuilder,
      forUpdate: () => selectBuilder,
      forNoKeyUpdate: () => selectBuilder,
      executeTakeFirst: async () => ({ status: 'cancel_requested' }),
    }
    const transaction = {
      selectFrom: () => selectBuilder,
      updateTable,
    }
    const service = new WorkPlannerService(
      {
        transaction: () => ({
          execute: (callback: (trx: any) => Promise<unknown>) => callback(transaction),
        }),
      } as any,
      []
    )
    await expect(
      service.deferDispatchedNode({
        tenantId: 'tenant',
        runId: 'run',
        nodeId: 'node',
        leaseOwner: 'worker',
        leaseGeneration: 7,
        checkpoint: { cursor: 'safe' },
        reason: 'yield',
        resumeAt: new Date(),
      })
    ).rejects.toMatchObject({ code: 'NODE_LEASE_LOST' })
    expect(updateTable).not.toHaveBeenCalled()
  })

  it('locks planner then active nodes before applying cancellation fences in one transaction', async () => {
    const lockedTables: string[] = []
    const updatedTables: string[] = []
    const nodeWhere: unknown[][] = []
    const runRow = { id: 'run', tenant_id: 'tenant', status: 'running' }
    const nodeRow = {
      id: 'node-1',
      tenant_id: 'tenant',
      run_id: 'run',
      status: 'running',
      lease_owner: 'worker',
      lease_generation: 1,
    }
    const transaction: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          where: (...clause: unknown[]) => {
            if (table === 'workplanner_node') nodeWhere.push(clause)
            return builder
          },
          selectAll: () => builder,
          select: () => builder,
          orderBy: () => builder,
          forUpdate: () => {
            lockedTables.push(table)
            return builder
          },
          forNoKeyUpdate: () => {
            lockedTables.push(table)
            return builder
          },
          returning: () => builder,
          executeTakeFirst: async () => (table === 'workplanner_run' ? runRow : nodeRow),
          execute: async () => (table === 'workplanner_node' ? [nodeRow] : []),
        }
        return builder
      },
      updateTable: (table: string) => {
        updatedTables.push(table)
        const builder: any = {
          set: () => builder,
          where: (...clause: unknown[]) => {
            if (table === 'workplanner_node') nodeWhere.push(clause)
            return builder
          },
          returning: () => builder,
          executeTakeFirst: async () => ({ id: 'run' }),
          execute: async () => (table === 'workplanner_node' ? [nodeRow] : []),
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
    const service = new WorkPlannerService(
      {
        transaction: () => ({
          execute: (callback: (trx: any) => Promise<unknown>) => callback(transaction),
        }),
      } as any,
      []
    )
    vi.spyOn(service as any, 'finalize').mockResolvedValue({ id: 'run', status: 'cancelled' })

    await service.requestCancellation('tenant', 'run')

    expect(lockedTables).toEqual(['workplanner_run', 'workplanner_node'])
    expect(updatedTables).toEqual(['workplanner_run', 'workplanner_node'])
    expect(nodeWhere).toContainEqual([
      'status',
      'in',
      expect.arrayContaining(['dispatched', 'running', 'waiting_for_user']),
    ])
  })

  it('does not repeat Planner cancellation event writes for an already requested cancellation', async () => {
    const updatedTables: string[] = []
    const insertedTables: string[] = []
    const runRow = { id: 'run', tenant_id: 'tenant', status: 'cancel_requested' }
    const transaction: any = {
      selectFrom: (_table: string) => {
        const builder: any = {
          selectAll: () => builder,
          select: () => builder,
          where: () => builder,
          orderBy: () => builder,
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          executeTakeFirst: async () => runRow,
          execute: async () => [],
        }
        return builder
      },
      updateTable: (_table: string) => {
        updatedTables.push(_table)
        return transactionBuilder
      },
      insertInto: (table: string) => {
        insertedTables.push(table)
        return { values: () => transactionBuilder, execute: async () => [] }
      },
    }
    const transactionBuilder: any = {
      set: () => transactionBuilder,
      where: () => transactionBuilder,
      returning: () => transactionBuilder,
      executeTakeFirst: async () => ({ id: 'run' }),
      execute: async () => [],
    }
    const service = new WorkPlannerService(
      {
        transaction: () => ({
          execute: (callback: (trx: any) => Promise<unknown>) => callback(transaction),
        }),
      } as any,
      []
    )
    const finalize = vi.spyOn(service as any, 'finalize').mockResolvedValue({
      id: 'run',
      status: 'cancelled',
    })

    await service.requestCancellation('tenant', 'run')

    expect(updatedTables).toEqual([])
    expect(insertedTables).toEqual([])
    expect(finalize).toHaveBeenCalledOnce()
  })
})

describe('WorkPlanner executor resolution', () => {
  it('wires every overlapping production operation to exactly one default executor', () => {
    const executors = createDefaultWorkPlannerNodeExecutors({} as any)
    const operations = [
      ['email_retrieval', {}],
      [
        'email_retrieval',
        { operation: 'toolbroker_brief_source_read', source_kind: 'email_retrieval' },
      ],
      [
        'provider_live_read',
        { operation: 'toolbroker_brief_source_read', source_kind: 'semantic_connector_read' },
      ],
      ['final_pack', { operation: 'evidence_dossier_persist' }],
      ['final_pack', { operation: 'toolbroker_brief_final_pack' }],
      ['provider_live_read', { operation: 'youtube.import' }],
      ['answer_synthesis', { operation: 'youtube.analyze' }],
      ['final_pack', { operation: 'youtube.publish' }],
      ['extraction_job_start', { operation: 'ensure_asset_text' }],
      ['extraction_job_wait', { operation: 'wait_for_asset_text' }],
    ] as const

    for (const [nodeType, input] of operations) {
      expect(resolveWorkPlannerNodeExecutor(executors, nodeType, input)).not.toBeNull()
    }
  })

  it('selects by node type and operation rather than registration order', () => {
    const generic: WorkPlannerNodeExecutor = {
      supports: (nodeType, input) =>
        nodeType === 'final_pack' && input.operation === 'generic_final_pack',
      execute: vi.fn(),
    }
    const brief: WorkPlannerNodeExecutor = {
      supports: (nodeType, input) =>
        nodeType === 'final_pack' && input.operation === 'toolbroker_brief_final_pack',
      execute: vi.fn(),
    }

    expect(
      resolveWorkPlannerNodeExecutor([generic, brief], 'final_pack', {
        operation: 'toolbroker_brief_final_pack',
      })
    ).toBe(brief)
  })

  it('fails closed when executor ownership overlaps', () => {
    const first: WorkPlannerNodeExecutor = { supports: () => true, execute: vi.fn() }
    const second: WorkPlannerNodeExecutor = { supports: () => true, execute: vi.fn() }

    expect(() =>
      resolveWorkPlannerNodeExecutor([first, second], 'final_pack', {
        operation: 'toolbroker_brief_final_pack',
      })
    ).toThrowError(expect.objectContaining({ code: 'NODE_EXECUTOR_AMBIGUOUS' }))
  })

  it('returns null when no executor owns the exact operation', () => {
    const executor: WorkPlannerNodeExecutor = {
      supports: (_nodeType, input) => input.operation === 'known_operation',
      execute: vi.fn(),
    }
    expect(
      resolveWorkPlannerNodeExecutor([executor], 'final_pack', { operation: 'unknown_operation' })
    ).toBeNull()
  })
})

describe('WorkPlanner maintenance node projections', () => {
  it.each([
    ['reopenNodesIncorrectlySkippedByOptionalDependencies', ['optional-pack'], 'queued'],
    ['skipNodesBlockedByFailedDependencies', ['blocked', 'downstream'], 'skipped'],
  ] as const)('preserves optional failures and required failure chains in %s', async (method, expected, status) => {
    const rows: any[] = [
      { id: 'done', node_key: 'done', status: 'completed', required: true, depends_on_json: [] },
      { id: 'optional', node_key: 'optional', status: 'failed', required: false, depends_on_json: [] },
      { id: 'optional-pack', node_key: 'optional-pack', status: 'skipped', required: true,
        depends_on_json: ['optional', 'done'], error_json: { code: 'DEPENDENCY_FAILED' } },
      { id: 'required', node_key: 'required', status: 'failed', required: true, depends_on_json: [] },
      { id: 'blocked', node_key: 'blocked', status: 'queued', required: false, depends_on_json: ['required'] },
      { id: 'downstream', node_key: 'downstream', status: 'queued', required: true, depends_on_json: ['blocked'] },
      { id: 'running', node_key: 'running', status: 'running', required: true, depends_on_json: ['required'] },
      { id: 'cancelled', node_key: 'cancelled', status: 'cancelled', required: true, depends_on_json: ['required'] },
    ].map(row => ({ tenant_id: 'tenant', run_id: 'run', output_json: { evidence_refs: ['evidence:retained'] },
      input_json: { scope_revision: 1 }, checkpoint_json: { large: 'not consumed' }, ...row }))
    let columns: readonly string[] = [], predicates: any[][] = [], readRows: any[] = []
    const selected: any = {
      select: (value: readonly string[]) => { columns = value; return selected },
      where: (...args: any[]) => { predicates.push(args); return selected },
      execute: async () => {
        readRows = rows.filter(row => predicates.every(([key, op, value]) =>
          op === 'in' ? value.includes(row[key]) : row[key] === value))
          .map(row => Object.fromEntries(columns.map(key => [key, row[key]])))
        return readRows
      },
    }
    const writes: Array<{ id: string; status: string }> = []
    const updateTable = () => {
      let changes: any, filters: any[][] = []
      const update: any = {
        set: (value: any) => { changes = value; return update },
        where: (...args: any[]) => { if (typeof args[0] === 'string') filters.push(args); return update },
        returning: () => update,
        executeTakeFirst: async () => {
          const row = rows.find(candidate => filters.every(([key, op, value]) =>
            op === 'in' ? value.includes(candidate[key]) : candidate[key] === value))
          if (!row) return undefined
          writes.push({ id: row.id, status: changes.status })
          return { id: row.id }
        },
      }
      return update
    }
    const service: any = new WorkPlannerService({ selectFrom: () => selected, updateTable } as any, [])
    service.appendEvent = vi.fn()

    await service[method]('tenant', 'run')

    expect(writes).toEqual(expected.map(id => ({ id, status })))
    expect(predicates).toContainEqual(['tenant_id', '=', 'tenant'])
    expect(predicates).toContainEqual(['run_id', '=', 'run'])
    expect(readRows.map(row => row.node_key)).not.toContain('done')
    expect(readRows.map(row => row.node_key)).not.toContain('running')
    expect(readRows.map(row => row.node_key)).not.toContain('cancelled')
    expect(readRows.every(row => !('output_json' in row) && !('input_json' in row))).toBe(true)
  })

  it('finalizes every state in the current scope with unchanged evidence and gaps', async () => {
    const rows: any[] = [
      { node_key: 'request_normalization', parent_node_id: null, input_json: { scope_revision: 1 },
        status: 'completed', required: true, output_json: null, error_json: null },
      { node_key: 'retired', parent_node_id: 'root', input_json: { scope_revision: 0 },
        status: 'failed', required: true, output_json: null, error_json: { code: 'OLD_SCOPE_FAILED' } },
      { node_key: 'source', parent_node_id: 'root', input_json: { scope_revision: 1 },
        status: 'completed', required: true, output_json: { evidence_refs: ['evidence:current'] }, error_json: null },
      { node_key: 'optional', parent_node_id: 'root', input_json: { scope_revision: 1 },
        status: 'failed', required: false, output_json: null, error_json: { code: 'UNAVAILABLE' } },
      { node_key: 'background', parent_node_id: 'root', input_json: { scope_revision: 1 },
        status: 'waiting_for_background', required: true, output_json: null, error_json: null },
    ].map(row => ({ metrics_json: { large: 'not consumed' }, checkpoint_json: { cursor: 'not consumed' }, ...row }))
    const run: any = { status: 'running', metrics_json: {}, lease_owner: 'worker', lease_until: new Date() }
    let writes: any, columns: readonly string[] = [], predicates: unknown[][] = []
    const selection = (table: string) => {
      const builder: any = {
        selectAll: () => builder,
        select: (value: readonly string[]) => { columns = value; return builder },
        where: (...args: unknown[]) => { if (table === 'workplanner_node') predicates.push(args); return builder },
        orderBy: () => builder, forUpdate: () => builder, forNoKeyUpdate: () => builder,
        executeTakeFirst: async () => run,
        execute: async () => rows.map(row => Object.fromEntries(columns.map(key => [key, row[key]]))),
      }
      return builder
    }
    const update: any = { set: (value: any) => { writes = value; return update },
      where: () => update, returningAll: () => update, executeTakeFirst: async () => ({ id: 'run' }) }
    const transaction = { selectFrom: selection, updateTable: () => update }
    const service: any = new WorkPlannerService({ transaction: () => ({ execute: (work: any) => work(transaction) }) } as any, [])
    service.isRunDeadlineExceeded = vi.fn(() => false)
    service.reopenNodesIncorrectlySkippedByOptionalDependencies = vi.fn()
    service.skipNodesBlockedByFailedDependencies = vi.fn()
    service.getStatus = vi.fn(async () => ({ id: 'run' }))

    await service.finalize('tenant', 'run')

    expect(writes.status).toBe('waiting_for_background')
    expect(JSON.parse(writes.partial_result_json.toOperationNode().parameters[0].value)).toEqual(
      buildWorkPlannerPartialResult(rows, 'waiting_for_background'))
    expect(columns).not.toContain('metrics_json')
    expect(columns).not.toContain('checkpoint_json')
    expect(predicates).toEqual([['tenant_id', '=', 'tenant'], ['run_id', '=', 'run']])
  })
})

describe('WorkPlanner maintenance run projection', () => {
  it('keeps tenant/run fences and legacy deadlines with four small projections', async () => {
    const selected: unknown[][] = [], predicates: unknown[][] = []
    const full: any = { status: 'running', plan_version: 'sara.workplanner.plan.v1',
      operation_deadline_at: null, metrics_json: {}, plan_json: { metadata: { run_timeout_ms: 5_000 } },
      budget_profile: 'balanced', created_at: new Date('2026-10-23T08:00:00Z'), coverage_json: { large: true } }
    const narrow = (row: any) => ({ status: row.status, operation_deadline_at: row.operation_deadline_at,
      plan_version: row.plan_version, legacy_deadline: {
        metrics_json: row.metrics_json, plan_json: row.plan_json,
        budget_profile: row.budget_profile, created_at: row.created_at.toISOString(),
      } })
    let projection: unknown[] | null = null
    const builder: any = {
      select: (columns: unknown[]) => { selected.push(columns); projection = columns; return builder },
      selectAll: () => { selected.push(['*']); projection = null; return builder },
      where: (...args: unknown[]) => { predicates.push(args); return builder },
      executeTakeFirst: async () => projection ? narrow(full) : full,
    }
    const service: any = new WorkPlannerService({ selectFrom: () => builder } as any, [])
    const maintenance = await service.getRunMaintenanceRow('tenant', 'run')
    expect(selected[0]).toHaveLength(4)
    expect(selected[0].slice(0, 3)).toEqual(['status', 'operation_deadline_at', 'plan_version'])
    const legacyProjection = (selected[0][3] as any).toOperationNode()
    expect(legacyProjection.alias.name).toBe('legacy_deadline')
    const expression = legacyProjection.node.sqlFragments.join('?')
    expect(expression).toContain('operation_deadline_at IS NULL')
    expect(expression).toContain('plan_version IS DISTINCT FROM')
    expect(expression).toContain("metrics_json->'deadline_at'")
    expect(expression).toContain("plan_json->'metadata'->'run_timeout_ms'")
    expect(Object.keys(maintenance).sort()).toEqual(
      ['status', 'operation_deadline_at', 'plan_version', 'legacy_deadline'].sort())
    expect(maintenance).not.toHaveProperty('coverage_json')
    expect(predicates).toEqual([['tenant_id', '=', 'tenant'], ['id', '=', 'run']])
    expect(service.deadlineForRun(maintenance).toISOString()).toBe('2026-10-23T08:00:05.000Z')
    const legacyCases = [
      [{ ...full, metrics_json: { deadline_at: '2026-10-23T08:01:00Z' } }, '2026-10-23T08:01:00.000Z'],
      [{ ...full, operation_deadline_at: new Date('2026-10-23T08:02:00Z') }, '2026-10-23T08:02:00.000Z'],
      [{ ...full, plan_json: { metadata: {} } }, '2026-10-23T08:02:00.000Z'],
      [{ ...full, metrics_json: { deadline_at: 12345 } }, '2026-10-23T08:00:05.000Z'],
      [{ ...full, metrics_json: { deadline_at: 'invalid' },
        plan_json: { metadata: { deadline_at: '2026-10-23T08:03:00Z' } } }, '2026-10-23T08:03:00.000Z'],
    ] as const
    for (const [row, expected] of legacyCases) {
      expect(service.deadlineForRun(row).toISOString()).toBe(expected)
      expect(service.deadlineForRun(narrow(row)).toISOString()).toBe(expected)
    }
    expect(service.deadlineForRun({ ...maintenance, plan_version: 'sara.workplanner.plan.v2',
      legacy_deadline: null })).toBeNull()
    expect(service.isRunDeadlineExceeded(maintenance, new Date('2026-10-23T08:00:04Z'))).toBe(false)
    expect(service.isRunDeadlineExceeded(maintenance, new Date('2026-10-23T08:00:05Z'))).toBe(true)
    expect(await service.getRunRow('tenant', 'run')).toBe(full)
    expect(selected[1]).toEqual(['*'])
  })

  it.each([
    ['cancel_requested', true], ['cancelled', true], ['running', false],
    ['completed', false], ['partial', false], ['failed', false], ['timed_out', false],
    [undefined, false],
  ])('reads only the scoped status for cancellation (%s)', async (status, expected) => {
    const selected: unknown[] = [], predicates: unknown[][] = []
    const builder: any = {
      select: (columns: unknown) => { selected.push(columns); return builder },
      selectAll: () => { throw new Error('Cancellation must not load the run payload') },
      where: (...args: unknown[]) => { predicates.push(args); return builder },
      executeTakeFirst: async () => status ? { status } : undefined,
    }
    const service: any = new WorkPlannerService({ selectFrom: () => builder } as any, [])
    expect(await service.isCancellationRequested('tenant', 'run')).toBe(expected)
    expect(selected).toEqual(['status'])
    expect(predicates).toEqual([['tenant_id', '=', 'tenant'], ['id', '=', 'run']])
  })
})

describe('WorkPlanner lease and late-output fences', () => {
  const claimedNode = {
    id: 'node',
    node_key: 'source',
    lease_owner: 'worker-1',
    lease_generation: '7',
    run_after: new Date(),
  } as any

  it('extends an active lease only through the owner and generation fence', async () => {
    const { db, state } = updateDb({ id: 'node' })
    const service = new WorkPlannerService(db, [])

    await expect(
      (service as any).extendClaimedNodeLease('tenant', claimedNode, 'worker-1', 60_000)
    ).resolves.toBe(true)
    expect(state.set?.lease_until).toBeInstanceOf(Date)
    expect(state.where).toContainEqual(['lease_owner', '=', 'worker-1'])
    expect(state.where).toContainEqual(['lease_generation', '=', '7'])
  })

  it('rejects late output after the claimed generation is no longer current', async () => {
    const { db, state } = updateDb(undefined)
    const service = new WorkPlannerService(db, [])
    const appendEvent = vi.spyOn(service as any, 'appendEvent')

    await (service as any).completeClaimedNode(
      'tenant',
      'run',
      claimedNode,
      { status: 'completed', output: { evidence_refs: ['evidence:late'] } },
      50
    )

    expect(state.where).toContainEqual(['status', '=', 'running'])
    expect(state.where).toContainEqual(['lease_generation', '=', '7'])
    expect(appendEvent).not.toHaveBeenCalled()
  })

  it('releases the settled invocation lease only through its scope and generation fences', async () => {
    const predicates: unknown[][] = []
    const execute = vi.fn(async () => [])
    const query: any = {
      set: vi.fn(() => query),
      where: (...args: unknown[]) => { predicates.push(args); return query },
      execute,
    }
    const service: any = new WorkPlannerService({ updateTable: () => query } as any, [])
    await service.releaseSettledRunLease('tenant', 'run', 'worker-1', '7')
    expect(query.set).toHaveBeenCalledWith({ lease_owner: null, lease_until: null })
    expect(predicates).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant'], ['id', '=', 'run'],
      ['lease_owner', '=', 'worker-1'], ['lease_generation', '=', '7'],
      ['status', 'in', ['running', 'waiting_for_background']],
    ]))
    const activeFence: any = predicates.find(args => args.length === 1)?.[0]
    const raw = activeFence.toOperationNode()
    expect(raw.sqlFragments.join('')).toMatch(/NOT EXISTS[\s\S]*workplanner_node[\s\S]*tenant_id =[\s\S]*run_id =[\s\S]*status IN \('running', 'dispatched'\)/)
    expect(raw.parameters.map((value: any) => value.value)).toEqual(['tenant', 'run'])
    expect(execute).toHaveBeenCalledOnce()
  })

  it('refills the evaluation slot before slow preparation settles and releases the lease only after both settle', async () => {
    const service: any = new WorkPlannerService({} as any, [])
    service.getRunRow = vi.fn(async () => ({ status: 'running', requested_by: 'actor' }))
    service.isRunDeadlineExceeded = vi.fn(() => false)
    service.acquireRunLease = vi.fn(async () => ({ id: 'run', lease_generation: '8' }))
    service.reopenNodesIncorrectlySkippedByOptionalDependencies = vi.fn(async () => {})
    service.isCancellationRequested = vi.fn(async () => false)
    service.transitionDueContinuations = vi.fn(async () => false)
    service.claimReadyNodes = vi.fn()
      .mockResolvedValueOnce([{ id: 'evaluation' }, { id: 'preparation' }])
      .mockResolvedValueOnce([{ id: 'next-evaluation' }])
    let settlePreparation!: () => void
    const preparation = new Promise<void>(resolve => { settlePreparation = resolve })
    let successorStarted!: () => void
    const started = new Promise<void>(resolve => { successorStarted = resolve })
    let active = 0
    let peakActive = 0
    service.executeClaimedNode = vi.fn(async (_input: unknown, node: { id: string }) => {
      active++
      peakActive = Math.max(peakActive, active)
      if (node.id === 'preparation') await preparation
      if (node.id === 'next-evaluation') successorStarted()
      active--
    })
    service.finalize = vi.fn(async () => ({ id: 'run', status: 'waiting_for_background',
      nodes: [{ status: 'waiting_for_background' }] }))
    service.releaseSettledRunLease = vi.fn(async () => {})
    const invocation = service.processQueuedRun({ tenantId: 'tenant', runId: 'run', workerId: 'worker-1',
      maxParallelism: 2, maxNodesPerInvocation: 3 })
    await started
    expect(service.claimReadyNodes).toHaveBeenNthCalledWith(1, expect.objectContaining({ limit: 2, parallelOnly: false }))
    expect(service.claimReadyNodes).toHaveBeenNthCalledWith(2, expect.objectContaining({ limit: 1, parallelOnly: true }))
    expect(service.finalize).not.toHaveBeenCalled()
    expect(service.releaseSettledRunLease).not.toHaveBeenCalled()
    settlePreparation()
    await expect(invocation).resolves.toMatchObject({ shouldContinue: true, retryAfterMs: 5_000 })
    expect(service.executeClaimedNode).toHaveBeenCalledTimes(3)
    expect(peakActive).toBeLessThanOrEqual(2)
    expect(service.releaseSettledRunLease).toHaveBeenCalledOnce()
    expect(service.releaseSettledRunLease).toHaveBeenCalledWith('tenant', 'run', 'worker-1', '8')
  })

  it('retains a failed node error and drains its active sibling before rejecting the invocation', async () => {
    const service: any = new WorkPlannerService({} as any, [])
    service.getRunRow = vi.fn(async () => ({ status: 'running' }))
    service.isRunDeadlineExceeded = vi.fn(() => false)
    service.acquireRunLease = vi.fn(async () => ({ id: 'run', lease_generation: '8' }))
    service.reopenNodesIncorrectlySkippedByOptionalDependencies = vi.fn(async () => {})
    service.isCancellationRequested = vi.fn(async () => false)
    service.transitionDueContinuations = vi.fn(async () => false)
    service.claimReadyNodes = vi.fn(async () => [{ id: 'failed' }, { id: 'slow' }])
    let settle!: () => void
    const slow = new Promise<void>(resolve => { settle = resolve })
    const failure = new Error('persist failed')
    service.executeClaimedNode = vi.fn(async (_input: unknown, node: { id: string }) => {
      if (node.id === 'failed') throw failure
      await slow
    })
    service.finalize = vi.fn()
    service.releaseSettledRunLease = vi.fn()
    let rejected = false
    const invocation = service.processQueuedRun({ tenantId: 'tenant', runId: 'run', workerId: 'worker',
      maxNodesPerInvocation: 2 }).catch((error: unknown) => { rejected = true; return error })
    await vi.waitFor(() => expect(service.executeClaimedNode).toHaveBeenCalledTimes(2))
    expect(rejected).toBe(false)
    settle()
    expect(await invocation).toBe(failure)
    expect(service.finalize).not.toHaveBeenCalled()
    expect(service.releaseSettledRunLease).not.toHaveBeenCalled()
  })
})

describe('WorkPlanner run deadlines', () => {
  it('transitions an expired active run through the timed-out finalizer', async () => {
    const service = new WorkPlannerService({} as any, [])
    vi.spyOn(service as any, 'getRunRow').mockResolvedValue({
      status: 'running',
      metrics_json: { deadline_at: '2000-01-01T00:00:00.000Z' },
    })
    const timedOutRun = { id: 'run', status: 'timed_out' }
    const timeOutRun = vi.spyOn(service as any, 'timeOutRun').mockResolvedValue(timedOutRun)

    await expect(
      service.processQueuedRun({ tenantId: 'tenant', runId: 'run', workerId: 'worker' })
    ).resolves.toEqual({
      run: timedOutRun,
      shouldContinue: false,
      retryAfterMs: null,
      yielded: false,
    })
    expect(timeOutRun).toHaveBeenCalledWith('tenant', 'run')
  })
})

describe('EmailRetrievalWorkPlannerNodeExecutor', () => {
  it('does not claim the Tool Broker brief email operation', () => {
    const executor = new EmailRetrievalWorkPlannerNodeExecutor({} as any)
    expect(executor.supports('email_retrieval', {})).toBe(true)
    expect(
      executor.supports('email_retrieval', {
        operation: 'toolbroker_brief_source_read',
        source_kind: 'email_retrieval',
      })
    ).toBe(false)
  })

  const context = (requestedBy: string | null) => ({
    tenantId: 'tenant',
    requestedBy,
    runId: 'run',
    nodeId: 'node',
    nodeKey: 'retrieve',
    nodeType: 'email_retrieval' as const,
    input: { query_terms: ['Example Person'], result_limit: 1 },
    dependencyOutputs: {},
    continuation: null,
    signal: new AbortController().signal,
    isCancellationRequested: async () => false,
  })

  it('searches as the user of the run, keeps only opaque refs and says how many mails follow', async () => {
    const user = '11111111-0000-4000-8000-000000000001'
    const questionRanking = vi.fn(async () => ({
      records: [{ ref: 'email_message:1', subject: 'not persisted by executor' }],
      readable: true,
      text_search: { matched_count: 3 },
      limitations: ['One mailbox is switched off.'],
    }))
    const result = await new EmailRetrievalWorkPlannerNodeExecutor({ questionRanking } as any).execute(context(user))
    expect(questionRanking).toHaveBeenCalledWith(expect.objectContaining({ tenantId: 'tenant', userId: user, queryTerms: ['Example Person'] }))
    expect(result.output).toMatchObject({
      candidate_refs: ['email_message:1'],
      coverage: { matched_count: 3, returned_count: 1, complete_for_request: false, gaps: [{ branch: 'email', code: 'more_mails_match' }] },
      limitations: ['One mailbox is switched off.', expect.stringContaining('2 further matching mails')],
    })
    expect(JSON.stringify(result.output)).not.toContain('not persisted by executor')
  })

  it.each([null, '', 'tenant'])('says that the user is missing and searches nothing for %j', async (requestedBy) => {
    const questionRanking = vi.fn()
    const error = await new EmailRetrievalWorkPlannerNodeExecutor({ questionRanking } as any).execute(context(requestedBy)).catch((e: unknown) => e)
    expect(questionRanking).not.toHaveBeenCalled()
    expect(workPlannerNodeFailure(error)).toMatchObject({ code: 'MAILBOX_SCOPE_REFUSED', retryable: false, message: expect.stringContaining('require the acting workspace user') })
  })
})

// ProjectMem #1293: a mail read refused for its mailbox scope fails identically on every attempt.
describe('WorkPlanner node failure classification', () => {
  it('fails a mailbox-scope refusal terminally instead of retrying it', () => {
    expect(workPlannerNodeFailure(new MailboxOwnerScopeError('no requesting user'))).toEqual({
      code: 'MAILBOX_SCOPE_REFUSED',
      message: 'no requesting user',
      retryable: false,
    })
    expect(workPlannerNodeFailure(new Error('transient'))).toMatchObject({
      code: 'NODE_EXECUTION_FAILED',
      retryable: true,
    })
  })
})


describe('research node inactivity contract', () => {
  function watchdog(longRunning = true) {
    const controller = new AbortController()
    const metrics: Record<string, any> = {}
    const persistMetrics = vi.fn(async () => {})
    const timer = createWorkPlannerNodeWatchdog({ controller, longRunning,
      timeoutMs: 15_000, stallWindowMs: 60_000, metrics })
    return { ...timer, controller, metrics, persistMetrics }
  }

  it('keeps genuine work alive for hours beyond the old per-attempt timer', async () => {
    vi.useFakeTimers()
    const w = watchdog()
    try {
      for (let i = 0; i < 121; i++) {
        const work = w.measureStage('checkpoint', () => new Promise((resolve) => setTimeout(resolve, 59_000)))
        await vi.advanceTimersByTimeAsync(59_000)
        await work
      }
      expect(w.controller.signal.aborted).toBe(false)
      expect(w.metrics.liveness.timings_ms.checkpoint).toBe(59_000)
      expect(w.metrics.liveness.stall_window_ms).toBe(60_000)
    } finally { w.stop(); vi.useRealTimers() }
  })

  it('fails a real stall visibly without retry, even while worker maintenance is alive', async () => {
    vi.useFakeTimers()
    const w = watchdog()
    const maintenance = setInterval(() => {}, 1_000)
    try {
      await vi.advanceTimersByTimeAsync(60_000)
      expect(w.controller.signal.reason).toMatchObject({ code: 'NODE_STALLED', retryable: false })
      expect(w.controller.signal.reason.message).toContain('WORKPLANNER_NODE_STALL_TIMEOUT_MS')
      expect(w.controller.signal.reason.message).toContain('last stage: execution')
    } finally { clearInterval(maintenance); w.stop(); vi.useRealTimers() }
  })

  it('preserves ordinary short wall-clock timeouts despite intermediate work', async () => {
    vi.useFakeTimers()
    const w = watchdog(false)
    try {
      await vi.advanceTimersByTimeAsync(10_000)
      await w.measureStage('checkpoint', async () => 'completed')
      await vi.advanceTimersByTimeAsync(5_000)
      expect(w.controller.signal.reason).toMatchObject({ code: 'NODE_TIMEOUT', retryable: true })
      expect(w.persistMetrics).not.toHaveBeenCalled()
    } finally { w.stop(); vi.useRealTimers() }
  })

  it('retains the real stage error and does not renew activity on failure', async () => {
    vi.useFakeTimers()
    const w = watchdog()
    const error = new Error('actual fenced update failure')
    try {
      await vi.advanceTimersByTimeAsync(59_000)
      await expect(w.measureStage('interim_fenced_update', async () => { throw error })).rejects.toBe(error)
      await vi.advanceTimersByTimeAsync(1_000)
      expect(w.controller.signal.reason).toMatchObject({ code: 'NODE_STALLED' })
      expect(w.metrics.liveness.current_stage).toBe('interim_fenced_update')
    } finally { w.stop(); vi.useRealTimers() }
  })

  it('preserves cancellation and rejects late stage completion', async () => {
    const w = watchdog()
    const cancelled = new DOMException('Cancellation requested.', 'AbortError')
    try {
      await expect(w.measureStage('checkpoint', async () => {
        w.controller.abort(cancelled)
        return 'late result'
      })).rejects.toBe(cancelled)
      expect(w.metrics.liveness.current_stage).toBe('checkpoint')
    } finally { w.stop() }
  })
})


it('carries active inactivity across reclaim but excludes a durable background wait', async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-10-21T14:00:00Z'))
  const metrics = { liveness: { last_activity_at: '2026-10-21T13:00:00Z', suspended_at: '2026-10-21T13:00:01Z' } }
  const reclaimedController = new AbortController()
  const reclaimed = createWorkPlannerNodeWatchdog({ controller: reclaimedController, longRunning: true,
    metrics: structuredClone(metrics), stallWindowMs: 60_000 })
  const resumedController = new AbortController()
  const resumed = createWorkPlannerNodeWatchdog({ controller: resumedController, longRunning: true,
    metrics: structuredClone(metrics), stallWindowMs: 60_000, resumeAfterWait: true })
  try {
    await vi.advanceTimersByTimeAsync(0)
    expect(reclaimedController.signal.reason).toMatchObject({ code: 'NODE_STALLED' })
    expect(resumedController.signal.aborted).toBe(false)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(resumedController.signal.reason).toMatchObject({ code: 'NODE_STALLED' })
  } finally { reclaimed.stop(); resumed.stop(); vi.useRealTimers() }
})

it.each(['evidence_research.source_partition', 'ensure_asset_text', 'wait_for_asset_text'])('executes the real long-node coordinator path beyond old timers (%s)', async (operation) => {
  vi.useFakeTimers()
  const checkpoint = vi.fn(async () => ({ progress_fingerprint: 'same', consecutive_no_progress_slices: 0,
    circuit_breaker_open: false, requires_operation_decision: false }))
  let received: WorkPlannerNodeExecutionContext | undefined
  const executor: WorkPlannerNodeExecutor = { supports: () => true, execute: async (context) => {
    received = context
    await new Promise((resolve) => setTimeout(resolve, 20_000))
    await context.checkpointProgress!({ checkpoint: { read_count: 1 }, progressFingerprint: 'same', disposition: 'unchanged' })
    return { status: 'waiting_for_background', output: { all_rows_retained: true }, continuation: {
      version: WORKPLANNER_CONTINUATION_VERSION, token: 'complete-checkpoint', resume_at: new Date().toISOString(),
    } }
  } }
  const query: any = { selectFrom: () => query, select: () => query, where: () => query,
    executeTakeFirst: async () => ({ consecutive_no_progress_slices: 3, checkpoint_json: {} }) }
  const service: any = new WorkPlannerService(query, [executor])
  service.isCancellationRequested = vi.fn(async () => false)
  service.getRunRow = vi.fn(async () => ({ status: 'running', plan_version: 'sara.workplanner.plan.v2',
    operation_deadline_at: null, lease_owner: 'worker', lease_generation: 7, capability_id: 'test' }))
  service.getRunMaintenanceRow = service.getRunRow
  service.loadDependencyOutputs = vi.fn(async () => ({}))
  service.extendClaimedNodeLease = vi.fn(async () => true)
  service.checkpointNodeProgress = checkpoint
  service.completeClaimedNode = vi.fn(async () => {})
  service.failClaimedNode = vi.fn(async () => {})
  service.softYieldClaimedNode = vi.fn(async () => {})
  const node: any = { id: 'node', node_key: 'source_partition', node_type: 'source_partition',
    execution_pool: 'coordinator', input_json: { operation, research_run_id: 'research-run' },
    timeout_ms: 15_000, attempt: 1, lease_owner: 'worker', lease_generation: 2, metrics_json: {} }
  try {
    const execution = service.executeClaimedNode({ tenantId: 'tenant', runId: 'run', workerId: 'worker' },
      node, 5_000, 'actor', null, new Date(Date.now() + 10_000))
    await vi.advanceTimersByTimeAsync(20_000)
    await execution
    expect(received?.signal.aborted).toBe(false)
    expect(checkpoint).toHaveBeenCalledWith(expect.objectContaining({ metrics: expect.objectContaining({ liveness: expect.any(Object) }) }))
    expect(service.completeClaimedNode).toHaveBeenCalledWith('tenant', 'run', node, expect.objectContaining({
      status: 'waiting_for_background',
    }), 20_000)
    expect(service.failClaimedNode).not.toHaveBeenCalled()
    expect(service.softYieldClaimedNode).not.toHaveBeenCalled()
    expect(service.extendClaimedNodeLease).toHaveBeenCalledWith('tenant', node, 'worker', 5_000,
      { runId: 'run', generation: 7 })
  } finally { vi.useRealTimers() }
})


it('awaits the real long-node terminal failure when no genuine activity arrives', async () => {
  vi.useFakeTimers()
  vi.stubEnv('WORKPLANNER_NODE_STALL_TIMEOUT_MS', '60000')
  const executor: WorkPlannerNodeExecutor = { supports: () => true, execute: () => new Promise(() => {}) }
  const service: any = new WorkPlannerService({} as any, [executor])
  service.isCancellationRequested = vi.fn(async () => false)
  service.getRunRow = vi.fn(async () => ({ status: 'running', plan_version: 'sara.workplanner.plan.v2', operation_deadline_at: null, capability_id: 'test', lease_owner: 'worker', lease_generation: 1 }))
  service.getRunMaintenanceRow = service.getRunRow
  service.loadDependencyOutputs = vi.fn(async () => ({}))
  service.extendClaimedNodeLease = vi.fn(async () => true)
  service.completeClaimedNode = vi.fn(async () => {})
  let durableFailure = false
  service.failClaimedNode = vi.fn(async () => { await Promise.resolve(); durableFailure = true })
  const node: any = { id: 'node', node_key: 'source_partition', node_type: 'source_partition',
    execution_pool: 'coordinator', input_json: { operation: 'evidence_research.source_partition' },
    timeout_ms: 15_000, attempt: 1, lease_owner: 'worker', lease_generation: 2, metrics_json: {} }
  try {
    const execution = service.executeClaimedNode({ tenantId: 'tenant', runId: 'run', workerId: 'worker' },
      node, 60_000, 'actor', null, new Date(Date.now() + 10_000))
    await vi.advanceTimersByTimeAsync(60_000)
    await execution
    expect(durableFailure).toBe(true)
    expect(service.failClaimedNode).toHaveBeenCalledWith('tenant', 'run', node,
      expect.objectContaining({ code: 'NODE_STALLED', retryable: false }), 60_000)
    expect(service.completeClaimedNode).not.toHaveBeenCalled()
  } finally { vi.unstubAllEnvs(); vi.useRealTimers() }
})

it('refuses long coordinator run-lease renewal after the exact owning generation is lost', async () => {
  const predicates: unknown[][] = []
  const tables: string[] = []
  const query: any = { updateTable: (table: string) => { tables.push(table); return query },
    set: () => query, where: (...args: unknown[]) => { predicates.push(args); return query },
    returning: () => query, executeTakeFirst: async () => undefined }
  const service: any = new WorkPlannerService(query, [])
  await expect(service.extendClaimedNodeLease('tenant', { id: 'node', lease_generation: 2 }, 'worker', 60_000,
    { runId: 'run', generation: 7 })).resolves.toBe(false)
  expect(tables).toEqual(['workplanner_run'])
  expect(predicates).toEqual(expect.arrayContaining([
    ['tenant_id', '=', 'tenant'], ['id', '=', 'run'], ['lease_owner', '=', 'worker'], ['lease_generation', '=', 7],
  ]))
})


it('keeps unrelated telemetry when a user-requested finish starts a new inactivity baseline', async () => {
  const updates: Record<string, any>[] = []
  const query: any = { updateTable: () => query, set: (values: any) => { updates.push(values); return query },
    where: () => query, returning: () => query, executeTakeFirst: async () => ({ id: 'run' }), execute: async () => [] }
  const service = new WorkPlannerService({} as any, [])
  await service.applyEvidenceResearchFinishNowInTransaction(query, {
    run: { id: 'run', tenant_id: 'tenant', capability_id: 'workspace.evidence-research', status: 'running', metrics_json: {} },
    nodes: [{ id: 'node', node_key: 'source_partition', status: 'running', attempt: 1, max_attempts: 3,
      metrics_json: { provenance: 'existing-worker', liveness: { last_activity_at: '2026-10-21T13:00:00Z' } } }],
  } as any, 'command')
  const persisted = JSON.parse(updates[1].metrics_json.toOperationNode().parameters[0].value)
  expect(persisted.provenance).toBe('existing-worker')
  expect(persisted.liveness.last_activity_at).toBe('2026-10-21T13:00:00Z')
  expect(persisted.liveness.reset_authorized_at).toEqual(expect.any(String))
})


it.each([false, true])('keeps ordinary asset tasks short and classifies stored research assets as long (research: %s)', async (research) => {
  const row = { id: 'node', node_type: 'extraction_job_start', node_key: 'prepare', status: 'dispatched',
    input_json: { operation: 'ensure_asset_text', ...(research ? { research_run_id: 'server-stored-research' } : {}) } }
  const query: any = { selectFrom: () => query, selectAll: () => query, where: () => query,
    executeTakeFirst: async () => row }
  const service = new WorkPlannerService(query, [])
  const node = await service.assertDispatchedNodeLease({ tenantId: 'tenant', runId: 'run', nodeId: 'node',
    leaseOwner: 'worker', leaseGeneration: 1 })
  expect(node.timeout_policy).toBe(research ? 'inactivity' : 'wall_clock')
})

// Exercise the canonical claim boundary, including its persisted dependency view.
describe('WorkPlanner ready-stage fairness', () => {
  const old = new Date('2026-10-21T16:27:08.370Z')
  const recent = new Date('2026-10-21T19:32:24.571Z')
  function node(id: string, stage: string, priority: number, extra: Record<string, unknown> = {}) {
    return { id, node_key: id, tenant_id: 'tenant', run_id: 'run', node_type: stage,
      priority, status: 'queued', parallelizable: true, required: false, attempt: 0,
      max_attempts: 3, depends_on_json: [] as string[], run_after: old, updated_at: recent,
      input_json: { operation: `evidence_research.${stage}` }, ...extra }
  }
  function harness(rows: ReturnType<typeof node>[], scopeRevision = 0) {
    const predicates: unknown[][] = []
    const updates: unknown[][] = []
    const db: any = {
      selectFrom: (table: string) => {
        let eligibleOnly = false
        const query: any = { selectAll: () => query, select: () => query,
          where: (...args: unknown[]) => { predicates.push(args); if (args[0] === 'status') eligibleOnly = true; return query },
          orderBy: () => query,
          executeTakeFirst: async () => table === 'evidence_research_run' ? { workplanner_run_id: 'run', input_json: { _scope_revision: scopeRevision } } : undefined,
          execute: async () => eligibleOnly
            ? rows.filter(row => ['queued', 'retry_scheduled'].includes(row.status) && row.run_after <= new Date())
              .sort((a, b) => b.priority - a.priority)
            : rows }
        return query
      },
      updateTable: () => {
        let id: unknown
        let changes: any
        const query: any = { set: (value: unknown) => { changes = value; return query },
          where: (...args: unknown[]) => { updates.push(args); if (args[0] === 'id') id = args[2]; return query },
          whereRef: (...args: unknown[]) => { updates.push(args); return query },
          returningAll: () => query,
          executeTakeFirst: async () => {
            const row = rows.find(row => row.id === id)
            if (!row || row.attempt >= row.max_attempts || !['queued', 'retry_scheduled'].includes(row.status)) return undefined
            if (changes.depends_on_json) {
              row.depends_on_json = JSON.parse(changes.depends_on_json.toOperationNode().parameters[0].value)
              return row
            }
            row.status = 'running'
            // public.workplanner_node_set_updated_at refreshes this on UPDATE.
            row.updated_at = new Date()
            return row
          } }
        return query
      },
    }
    const service = new WorkPlannerService(db, [])
    vi.spyOn(service as any, 'appendEvent').mockResolvedValue(undefined)
    const claim = (limit = 2, parallelOnly = false) => (service as any).claimReadyNodes({ tenantId: 'tenant', runId: 'run', workerId: 'worker', leaseMs: 60_000, limit, parallelOnly })
    return { claim, predicates, updates }
  }
  function discovery() {
    return [node('source_partition', 'source_partition', 900),
      node('attachment-a', 'attachment_discovery', 700), node('attachment-b', 'attachment_discovery', 700)]
  }
  it('keeps serial nodes out of a slot refilled while another node is active', async () => {
    const rows = [node('serial', 'source_partition', 900, { parallelizable: false }),
      node('parallel', 'evidence_evaluation', 500)]
    expect((await harness(rows).claim(1, true)).map((row: any) => row.id)).toEqual(['parallel'])
    expect(rows.find(row => row.id === 'serial')!.status).toBe('queued')
    expect((await harness(rows).claim(2)).map((row: any) => row.id)).toEqual(['serial'])
  })
  it('admits chronological plans after participants while ordinary plans still depend on documents', () => {
    const partition = { partition_key: 'workspace', source_account_id: null, selected_only: false }
    for (const chronological of [true, false]) {
      const children = partitionChildren(context(), { researchRunId: 'research', scopeRevision: 0,
        coverageGoal: 'exhaustive', request: { question: 'all activity', ...(chronological ? { report_format: 'chronological_activity' as const } : {}) } }, [partition])
      const evaluation = children.find(child => child.node_type === 'evidence_evaluation')!
      expect(evaluation.depends_on).toEqual([partitionNodeKey('participant_verification', 'workspace'),
        ...(chronological ? [] : [partitionNodeKey('document_retrieval', 'workspace')])])
    }
  })
  // Persisted bf21bec1 partition/dependencies from the safe 2026-10-21 19:30 capture.
  const legacyPartition = 'mailbox:95db3cea-2570-4f68-9b31-664201260a23'
  function legacyEvaluation(extra: Record<string, unknown> = {}) {
    const partition = legacyPartition
    return node('legacy', 'evidence_evaluation', 500, {
      node_key: partitionNodeKey('evidence_evaluation', partition),
      started_at: null, lease_generation: 0, updated_at: old,
      depends_on_json: [partitionNodeKey('participant_verification', partition), partitionNodeKey('document_retrieval', partition)],
      input_json: { schema: 'sara.evidence-research.plan.v2', research_run_id: 'research',
        operation: 'evidence_research.evidence_evaluation',
        request: { report_format: 'chronological_activity' }, partition: { partition_key: partition } },
      ...extra,
    })
  }
  it.each(['queued', 'retry_scheduled'])('normalizes exact untouched legacy chronological rows before readiness (%s)', async status => {
    const evaluation = legacyEvaluation({ status })
    const participant = node(partitionNodeKey('participant_verification', legacyPartition), 'participant_verification', 700, { status: 'completed' })
    const document = node(partitionNodeKey('document_retrieval', legacyPartition), 'document_retrieval', 600, { status: 'running' })
    const h = harness([participant, document, evaluation])
    expect((await h.claim()).map((row: any) => row.id)).toEqual(['legacy'])
    expect(evaluation.node_key).toBe('evidence_evaluation_bd5ad93cf7aeb107')
    expect(evaluation.depends_on_json).toEqual([participant.node_key])
    expect(h.updates).toContainEqual(['tenant_id', '=', 'tenant'])
    expect(h.updates).toContainEqual(['run_id', '=', 'run'])
    expect(h.updates).toContainEqual(['started_at', 'is', null])
    expect(h.updates).toContainEqual(['lease_generation', '=', 0])
  })
  it.each(['ordinary', 'extra_dependency', 'started', 'attempted', 'completed', 'running', 'superseded'])('does not normalize or admit ineligible legacy rows (%s)', async reason => {
    const evaluation = legacyEvaluation()
    if (reason === 'ordinary') (evaluation.input_json as any).request.report_format = 'summary'
    if (reason === 'extra_dependency') evaluation.depends_on_json.push('another-prerequisite')
    if (reason === 'started') (evaluation as any).started_at = old
    if (reason === 'attempted') evaluation.attempt = 1
    if (reason === 'completed' || reason === 'running') evaluation.status = reason
    const original = [...evaluation.depends_on_json]
    expect(await harness([evaluation], reason === 'superseded' ? 1 : 0).claim()).toEqual([])
    expect(evaluation.depends_on_json).toEqual(original)
  })
  it('serves the concrete queued document and then evaluation alongside continuing discovery', async () => {
    const rows = [...discovery(), node('attachment-done', 'attachment_discovery', 700, { status: 'completed' }),
      node('document', 'document_retrieval', 600, { updated_at: old, depends_on_json: ['attachment-done'] }),
      node('evaluation', 'evidence_evaluation', 500, { updated_at: old, depends_on_json: ['document'] })]
    const h = harness(rows)
    expect((await h.claim()).map((row: any) => row.id)).toEqual(['source_partition', 'document'])
    rows.find(row => row.id === 'document')!.status = 'completed'
    rows[0].status = 'retry_scheduled'
    expect((await h.claim()).map((row: any) => row.id)).toEqual(['source_partition', 'evaluation'])
    expect(rows.map(row => row.priority)).toEqual([900, 700, 700, 700, 600, 500])
    expect(h.predicates).toContainEqual(['tenant_id', '=', 'tenant'])
    expect(h.predicates).toContainEqual(['run_id', '=', 'run'])
    expect(h.updates).toContainEqual(['status', 'in', ['queued', 'retry_scheduled']])
    expect(h.updates).toContainEqual(['attempt', '<', 'max_attempts'])
  })
  it('serves every waiting stage across rounds using durable update timestamps', async () => {
    const rows = [...discovery(), node('document', 'document_retrieval', 600, { updated_at: old }),
      node('evaluation', 'evidence_evaluation', 500, { updated_at: new Date(old.getTime() + 1) })]
    const h = harness(rows)
    vi.useFakeTimers()
    try {
      let clock = recent.getTime() + 1000
      for (const expected of ['document', 'evaluation', 'attachment-a', 'attachment-b', 'document', 'evaluation']) {
        vi.setSystemTime(clock++)
        const selected = await h.claim()
        expect(selected.map((row: any) => row.id)).toEqual(['source_partition', expected])
        // Both selected rows retain the claim UPDATE timestamp when yielding.
        for (const row of selected) row.status = 'retry_scheduled'
      }
    } finally { vi.useRealTimers() }
  })
  it.each([true, false])('preserves required/optional failed prerequisite semantics (required=%s)', async required => {
    const rows = [...discovery(), node('dependency', 'attachment_discovery', 700, { status: 'failed', required }),
      node('document', 'document_retrieval', 600, { updated_at: old, depends_on_json: ['dependency'] })]
    expect((await harness(rows).claim()).map((row: any) => row.id)).toEqual(required
      ? ['source_partition', 'attachment-a'] : ['source_partition', 'document'])
  })
  it('keeps unmet dependencies, future work and completed work out of the fairness slot', async () => {
    const rows = [...discovery(), node('blocked', 'document_retrieval', 600, { updated_at: old, depends_on_json: ['attachment-a'] }),
      node('future', 'evidence_evaluation', 500, { updated_at: old, run_after: new Date(Date.now() + 60_000) }),
      node('done', 'evidence_evaluation', 500, { updated_at: old, status: 'completed' })]
    expect((await harness(rows).claim()).map((row: any) => row.id)).toEqual(['source_partition', 'attachment-a'])
  })
  it('keeps ready serial work exclusive even when lower stages wait', async () => {
    const rows = [...discovery(), node('document', 'document_retrieval', 600, { updated_at: old }),
      node('serial', 'evidence_evaluation', 500, { parallelizable: false })]
    expect((await harness(rows).claim()).map((row: any) => row.id)).toEqual(['serial'])
  })
  it('keeps one-slot priority and fills larger batches in the remaining priority order', async () => {
    const rows = [...discovery(), node('document', 'document_retrieval', 600, { updated_at: old })]
    expect((await harness(rows).claim(1)).map((row: any) => row.id)).toEqual(['source_partition'])
    rows[0].status = 'retry_scheduled'
    expect((await harness(rows).claim(3)).map((row: any) => row.id)).toEqual(['source_partition', 'document', 'attachment-a'])
  })
  it('retains priority behavior outside research and ignores invalid fairness timestamps', async () => {
    const rows = [...discovery(), node('document', 'document_retrieval', 600, { updated_at: 'invalid' }),
      node('evaluation', 'evidence_evaluation', 500, { updated_at: null })]
    expect((await harness(rows).claim()).map((row: any) => row.id)).toEqual(['source_partition', 'attachment-a'])
    for (const row of rows) { row.status = 'queued'; row.updated_at = old; row.input_json = { operation: 'other.operation' } }
    expect((await harness(rows).claim()).map((row: any) => row.id)).toEqual(['source_partition', 'attachment-a'])
  })
})


describe('Evidence Research report milestones', () => {
  it('uses the wall-clock policy rather than renewed inactivity for report snapshot synthesis', async () => {
    const row = { id: 'report', node_type: 'answer_synthesis', node_key: 'research_report_closing_r0',
      status: 'dispatched', timeout_ms: 180_000,
      input_json: { operation: 'evidence_research.report_snapshot', research_run_id: 'research-1' } }
    const query: any = { selectFrom: () => query, selectAll: () => query, where: () => query,
      executeTakeFirst: async () => row }
    const service = new WorkPlannerService(query, [])
    const node = await service.assertDispatchedNodeLease({ tenantId: 'tenant', runId: 'run', nodeId: 'report',
      leaseOwner: 'worker', leaseGeneration: 1 })
    expect(node.timeout_policy).toBe('wall_clock')
  })

  const createdAt = new Date('2026-10-27T05:44:24.000Z')
  const run = { capability_id: 'workspace.evidence-research', status: 'running',
    created_at: createdAt, cancel_requested_at: null } as any
  const baseInput = { schema: 'sara.evidence-research.plan.v2',
    research_run_id: 'research-1', coverage_goal: 'exhaustive',
    request: { question: 'Research question' } }
  const plannedRequest = { question: 'Research question', report_format: 'chronological_activity',
    user_language: 'de', source_account_ids: ['mailbox-1'] }
  const roots = [
    { id: 'normalizer', node_key: 'request_normalization', status: 'completed',
      input_json: baseInput, output_json: { request: plannedRequest } },
    { id: 'partition', node_key: 'source_partition', status: 'completed',
      input_json: baseInput, output_json: { planned_request: plannedRequest } },
    { id: 'pack', node_key: 'final_pack', status: 'queued',
      input_json: baseInput, output_json: null },
  ] as any[]
  const after = (minutes: number) => new Date(createdAt.getTime() + minutes * 60_000)

  it('uses the durable creation time and reserves synthesis/review time before the 15-minute delivery limit', () => {
    expect(dueEvidenceResearchReportNode({ run, nodes: roots, now: after(11.99) })).toBeNull()
    expect(dueEvidenceResearchReportNode({ run, nodes: roots, now: after(12) })).toMatchObject({
      parentNodeId: 'partition', plan: { node_key: 'research_report_interim_r0',
        execution_pool: 'model', required: false, depends_on: [], timeout_ms: 180_000,
        input: { operation: 'evidence_research.report_snapshot', report_kind: 'interim',
          report_revision: 1, report_deadline_at: after(15).toISOString(), request: plannedRequest } },
    })
  })

  it('schedules the closing report directly after 57 minutes without an obsolete interim call', () => {
    expect(dueEvidenceResearchReportNode({ run, nodes: roots, now: after(57) })).toMatchObject({
      plan: { node_key: 'research_report_closing_r0', input: {
        report_kind: 'closing', report_revision: 2, report_deadline_at: after(60).toISOString(),
      } },
    })
    expect(dueEvidenceResearchReportNode({ run, nodes: roots, now: after(180) })?.plan.node_key)
      .toBe('research_report_closing_r0')
  })

  it('does not repeat an admitted milestone, including failed or recovered work', () => {
    for (const status of ['queued', 'running', 'completed', 'failed']) {
      expect(dueEvidenceResearchReportNode({ run,
        nodes: [...roots, { id: 'snapshot', node_key: 'research_report_closing_r0',
          status, input_json: {}, output_json: null }], now: after(180) })).toBeNull()
    }
  })

  it('preserves cancellation, terminal results and non-research capabilities', () => {
    for (const status of ['cancel_requested', 'cancelled', 'partial', 'completed', 'failed', 'timed_out', 'waiting_for_user']) {
      expect(dueEvidenceResearchReportNode({ run: { ...run, status }, nodes: roots, now: after(180) })).toBeNull()
    }
    expect(dueEvidenceResearchReportNode({ run: { ...run, cancel_requested_at: after(1) }, nodes: roots, now: after(180) })).toBeNull()
    expect(dueEvidenceResearchReportNode({ run: { ...run, capability_id: 'other' }, nodes: roots, now: after(180) })).toBeNull()
  })

  it('does not duplicate the naturally finishing final-pack path', () => {
    for (const status of ['running', 'completed']) {
      const nodes = roots.map(node => node.node_key === 'final_pack' ? { ...node, status } : node)
      expect(dueEvidenceResearchReportNode({ run, nodes, now: after(180) })).toBeNull()
    }
  })

  it('binds the current scope and report revision without reusing a prior scope request', () => {
    const nodes = roots.map(node => ({ ...node, input_json: { ...node.input_json, scope_revision: 3 } }))
    expect(dueEvidenceResearchReportNode({ run, nodes, now: after(12) })).toMatchObject({
      parentNodeId: 'partition', plan: { node_key: 'research_report_interim_r3',
        input: { scope_revision: 3, report_revision: 10, request: plannedRequest } },
    })
    nodes[1]!.input_json.scope_revision = 2
    expect(dueEvidenceResearchReportNode({ run, nodes, now: after(12) })).toBeNull()
    expect(dueEvidenceResearchReportNode({ run, nodes: roots.map(node =>
      node.node_key === 'request_normalization' ? { ...node, status: 'running' } : node), now: after(12) })).toBeNull()
  })

  it('inserts only while the exact tenant/run/worker generation lock is owned', async () => {
    const predicates: Record<string, unknown[][]> = { workplanner_run: [], workplanner_node: [] }
    const inserted: Record<string, unknown>[] = []
    const query = (table: string): any => {
      const builder: any = {
        selectAll: () => builder, select: () => builder,
        where: (...args: unknown[]) => { predicates[table]!.push(args); return builder },
        forUpdate: vi.fn(() => builder),
        forNoKeyUpdate: vi.fn(() => builder),
        executeTakeFirst: async () => undefined,
        execute: async () => roots,
      }
      return builder
    }
    const transaction: any = {
      selectFrom: (table: string) => query(table),
      insertInto: () => ({ values: (value: Record<string, unknown>) => { inserted.push(value); return {} } }),
    }
    const db: any = { transaction: () => ({ execute: (work: (tx: any) => unknown) => work(transaction) }) }
    const service: any = new WorkPlannerService(db, [])
    await service.scheduleEvidenceResearchReport({ tenantId: 'tenant-1', runId: 'run-1',
      workerId: 'worker-1', leaseGeneration: '17' })
    expect(predicates.workplanner_run).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant-1'], ['id', '=', 'run-1'],
      ['lease_owner', '=', 'worker-1'], ['lease_generation', '=', '17'],
      ['lease_until', '>', expect.any(Date)],
    ]))
    expect(inserted).toEqual([])
    expect(predicates.workplanner_node).toEqual([])
  })

  it('admits the report through the existing model-node queue without changing the discovery barrier', async () => {
    const values: Record<string, unknown>[] = []
    const predicates: Record<string, unknown[][]> = { workplanner_run: [], workplanner_node: [] }
    const transaction: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          selectAll: () => builder, select: () => builder,
          where: (...args: unknown[]) => { predicates[table]!.push(args); return builder },
          forUpdate: () => builder,
          forNoKeyUpdate: () => builder,
          executeTakeFirst: async () => ({ ...run, created_at: new Date(Date.now() - 61 * 60_000) }),
          execute: async () => roots,
        }
        return builder
      },
      insertInto: (table: string) => {
        expect(table).toBe('workplanner_node')
        const builder: any = {
          values: (value: Record<string, unknown>) => { values.push(value); return builder },
          onConflict: (configure: (conflict: any) => unknown) => {
            const conflict: any = { columns: (keys: string[]) => {
              expect(keys).toEqual(['tenant_id', 'run_id', 'node_key']); return conflict
            }, doNothing: () => conflict }
            configure(conflict)
            return builder
          },
          returning: () => builder,
          executeTakeFirst: async () => ({ id: 'report-node' }),
        }
        return builder
      },
    }
    const db: any = { transaction: () => ({ execute: (work: (tx: any) => unknown) => work(transaction) }) }
    const service: any = new WorkPlannerService(db, [])
    await service.scheduleEvidenceResearchReport({ tenantId: 'tenant-1', runId: 'run-1',
      workerId: 'worker-1', leaseGeneration: '17' })
    expect(values).toHaveLength(1)
    expect(values[0]).toMatchObject({ tenant_id: 'tenant-1', run_id: 'run-1',
      parent_node_id: 'partition', node_key: 'research_report_closing_r0',
      node_type: 'answer_synthesis', execution_pool: 'model', status: 'queued',
      required: false, priority: 950, max_attempts: 1 })
    expect(predicates.workplanner_node).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant-1'], ['run_id', '=', 'run-1'],
    ]))
    expect(transaction.updateTable).toBeUndefined()
  })
})


describe('Evidence Research report recovery', () => {
  const baseInput = { schema: 'sara.evidence-research.plan.v2', research_run_id: 'research-1',
    coverage_goal: 'exhaustive', request: { question: 'Research question' } }
  const request = { question: 'Research question', report_format: 'chronological_activity', user_language: 'de' }
  const roots = [
    { id: 'normalize', node_key: 'request_normalization', status: 'completed', required: true,
      input_json: baseInput, output_json: { request }, parent_node_id: null },
    { id: 'partition', node_key: 'source_partition', status: 'completed', required: true,
      input_json: baseInput, output_json: { planned_request: request }, parent_node_id: null },
    { id: 'failed-synthesis', node_key: 'answer_synthesis', status: 'failed', required: true,
      input_json: baseInput, output_json: null, parent_node_id: null },
    { id: 'pack', node_key: 'final_pack', status: 'skipped', required: true,
      input_json: baseInput, output_json: null, parent_node_id: null },
  ] as any[]

  function recoveryFixture(overrides: { run?: any; evidence?: any; nodes?: any[]; finding?: any; inserted?: boolean } = {}) {
    const run = { id: 'run-1', capability_id: 'workspace.evidence-research', status: 'failed',
      created_at: new Date(Date.now() - 61 * 60_000), cancel_requested_at: null,
      operation_deadline_at: null, ...overrides.run }
    const evidence = { id: 'research-1', status: 'failed', input_json: {}, final_message_id: null, ...overrides.evidence }
    const nodes = overrides.nodes ?? roots
    const writes: Array<{ table: string; value: Record<string, unknown> }> = []
    const predicates: Record<string, unknown[][]> = {}
    const transaction: any = {
      selectFrom: (table: string) => {
        const builder: any = {
          select: () => builder, selectAll: () => builder, forUpdate: () => builder, forNoKeyUpdate: () => builder,
          where: (...args: unknown[]) => { (predicates[table] ??= []).push(args); return builder },
          orderBy: () => builder, limit: () => builder,
          executeTakeFirst: async () => table === 'workplanner_run' ? run
            : table === 'evidence_research_run' ? evidence
            : ('finding' in overrides ? overrides.finding : { id: 'finding-1' }),
          execute: async () => nodes,
        }
        return builder
      },
      insertInto: (table: string) => {
        const builder: any = {
          values: (value: Record<string, unknown>) => { writes.push({ table, value }); return builder },
          onConflict: (configure: (conflict: any) => unknown) => {
            const conflict: any = {
              columns: (keys: string[]) => {
                expect(keys).toEqual(['run_id', 'node_key'])
                return conflict
              },
              doNothing: () => conflict,
            }
            configure(conflict); return builder
          },
          returning: () => builder,
          executeTakeFirst: async () => overrides.inserted === false ? undefined : { id: 'closing-node' },
        }
        return builder
      },
      updateTable: (table: string) => {
        const builder: any = {
          set: (value: Record<string, unknown>) => { writes.push({ table, value }); return builder },
          where: (...args: unknown[]) => { (predicates[table] ??= []).push(args); return builder },
          execute: async () => [],
        }
        return builder
      },
    }
    const db: any = { transaction: () => ({ execute: (work: (tx: any) => unknown) => work(transaction) }) }
    const service = new WorkPlannerService(db, [])
    ;(service as any).persistReportRecoveryIntent = vi.fn(async (passedTransaction: unknown, input: unknown) => {
      expect(passedTransaction).toBe(transaction)
      writes.push({ table: 'workplanner_queue_intent', value: input as Record<string, unknown> })
    })
    return { service, writes, predicates }
  }

  it('requeues only the report node and preserved failed run, without reopening completed research', async () => {
    const { service, writes, predicates } = recoveryFixture()
    await expect(service.requestEvidenceResearchReportRecovery('tenant-1', 'run-1')).resolves.toBe(true)
    expect(writes).toHaveLength(3)
    expect(writes[0]).toMatchObject({ table: 'workplanner_node', value: {
      tenant_id: 'tenant-1', run_id: 'run-1', parent_node_id: 'partition',
      node_key: 'research_report_closing_r0', node_type: 'answer_synthesis',
      execution_pool: 'model', status: 'queued', required: false,
    } })
    const reportInput = (writes[0].value.input_json as any).toOperationNode().parameters[0].value
    expect(JSON.parse(reportInput)).toMatchObject({ report_background_continues: false })
    expect(writes[1]).toMatchObject({ table: 'workplanner_queue_intent', value: { tenantId: 'tenant-1', runId: 'run-1', intentKey: 'report-closing/r0' } })
    expect(writes[2]).toMatchObject({ table: 'workplanner_run', value: {
      status: 'queued', completed_at: null, lease_owner: null, lease_until: null,
    } })
    expect(predicates.workplanner_run).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant-1'], ['id', '=', 'run-1'], ['status', '=', 'failed'],
    ]))
    expect(predicates.evidence_research_run).toEqual(expect.arrayContaining([
      ['tenant_id', '=', 'tenant-1'], ['workplanner_run_id', '=', 'run-1'],
      ['execution_strategy', '=', 'workplanner_v2'],
    ]))
    expect(predicates.evidence_research_finding).toBeUndefined()
  })

  it('also recovers a reviewed zero-findings coverage report instead of returning a bare failure', async () => {
    const { service, writes, predicates } = recoveryFixture({ finding: undefined })
    await expect(service.requestEvidenceResearchReportRecovery('tenant-1', 'run-1')).resolves.toBe(true)
    expect(writes[0]).toMatchObject({ table: 'workplanner_node', value: { node_key: 'research_report_closing_r0' } })
    expect(predicates.evidence_research_finding).toBeUndefined()
  })

  it('refuses cancellation, other capabilities, live or completed runs and expired administrative deadlines', async () => {
    for (const run of [
      { status: 'cancelled' }, { status: 'cancel_requested' }, { status: 'running' },
      { status: 'completed' }, { capability_id: 'other' }, { cancel_requested_at: new Date() },
      { operation_deadline_at: new Date(Date.now() - 1) },
    ]) {
      const { service, writes } = recoveryFixture({ run })
      await expect(service.requestEvidenceResearchReportRecovery('tenant-1', 'run-1')).resolves.toBe(false)
      expect(writes).toEqual([])
    }
  })

  it('requires current-scope evidence and all business nodes terminal', async () => {
    for (const overrides of [
      { evidence: { status: 'cancelled' } },
      { evidence: { final_message_id: 'already-delivered' } },
      { evidence: { input_json: { _scope_revision: 1 } } },
      { nodes: [...roots, { id: 'still-working', node_key: 'read-mail', status: 'running',
        input_json: baseInput, output_json: null, parent_node_id: 'partition' }] },
      { nodes: [...roots, { id: 'already-admitted', node_key: 'research_report_closing_r0', status: 'failed',
        input_json: { ...baseInput, operation: 'evidence_research.report_snapshot' }, output_json: null, parent_node_id: 'partition' }] },
    ]) {
      const { service, writes } = recoveryFixture(overrides)
      await expect(service.requestEvidenceResearchReportRecovery('tenant-1', 'run-1')).resolves.toBe(false)
      expect(writes).toEqual([])
    }
  })

  it('does not reopen a failed run when the stable report insertion already conflicted', async () => {
    const { service, writes } = recoveryFixture({ inserted: false })
    await expect(service.requestEvidenceResearchReportRecovery('tenant-1', 'run-1')).resolves.toBe(false)
    expect(writes.map(write => write.table)).toEqual(['workplanner_node'])
  })

  it('keeps the report lease writable despite a prior required failure, then retains the source failure truth', async () => {
    for (const reportStatus of ['queued', 'running', 'waiting_for_background', 'completed']) {
      let update: Record<string, unknown> = {}
      const reportNode = { id: 'closing-node', node_key: 'research_report_closing_r0',
        status: reportStatus, required: false, parent_node_id: 'partition',
        input_json: { ...baseInput, operation: 'evidence_research.report_snapshot' }, output_json: {} }
      const transaction: any = {
        selectFrom: (table: string) => {
          const builder: any = { selectAll: () => builder, select: () => builder,
            where: () => builder, forUpdate: () => builder, forNoKeyUpdate: () => builder, orderBy: () => builder,
            executeTakeFirst: async () => ({ status: 'running', metrics_json: {} }),
            execute: async () => [...roots, reportNode], }
          return builder
        },
        updateTable: () => {
          const builder: any = { set: (value: Record<string, unknown>) => { update = value; return builder },
            where: () => builder, returningAll: () => builder, executeTakeFirst: async () => ({ id: 'run-1' }) }
          return builder
        },
      }
      const db: any = { transaction: () => ({ execute: (work: (tx: any) => unknown) => work(transaction) }) }
      const service: any = new WorkPlannerService(db, [])
      service.isRunDeadlineExceeded = vi.fn(() => false)
      service.reopenNodesIncorrectlySkippedByOptionalDependencies = vi.fn()
      service.skipNodesBlockedByFailedDependencies = vi.fn()
      service.appendEvent = vi.fn()
      service.getStatus = vi.fn(async () => ({ status: update.status }))
      await service.finalize('tenant-1', 'run-1')
      expect(update.status).toBe(reportStatus === 'completed' ? 'failed'
        : reportStatus === 'waiting_for_background' ? 'waiting_for_background' : 'running')
    }
  })
})

describe('Evidence Research date clarification uses the existing bound Ask', () => {
  async function park(overrides: Record<string, unknown> = {}) {
    const node: any = { id: 'date-node', node_key: 'request_normalization',
      node_type: 'request_normalization', status: 'dispatched', lease_owner: 'worker',
      lease_generation: 4, consecutive_no_progress_slices: 0,
      input_json: { operation: 'evidence_research.request_normalization', scope_revision: 0 },
      ...overrides }
    const writes: Array<{ table: string; values: any; where: unknown[][] }> = []
    const transaction: any = {
      selectFrom(table: string) {
        const builder: any = {}
        const join: any = { onRef: () => join }
        for (const method of ['selectAll', 'select', 'where', 'forUpdate', 'forNoKeyUpdate']) builder[method] = () => builder
        builder.innerJoin = (_table: string, bind: (join: any) => unknown) => { bind(join); return builder }
        builder.executeTakeFirst = async () => table === 'tool_broker_run' ? {
          id: 'broker', surface: 'chat', capability_id: 'workspace.evidence-research',
          agent_session_id: 'session', agent_session_run_id: 'origin',
        } : table === 'evidence_research_run' ? {
          id: 'research', thread_id: 'thread', chat_turn_id: 'turn', source_message_id: 'source',
          execution_strategy: 'workplanner_v2', workplanner_run_id: 'run',
          tool_broker_run_id: 'broker', input_json: { _scope_revision: 0 },
        } : { id: 'origin' }
        return builder
      },
      updateTable(table: string) {
        const write = { table, values: undefined as any, where: [] as unknown[][] }; writes.push(write)
        const builder: any = {
          set: (values: any) => { write.values = values; return builder },
          where: (...args: unknown[]) => { write.where.push(args); return builder },
          returningAll: () => builder,
          executeTakeFirst: async () => ({ ...node, status: 'waiting_for_user' }),
          execute: async () => [],
        }
        return builder
      },
      insertInto(table: string) {
        const builder: any = { values: (values: any) => { writes.push({table, values, where: []}); return builder }, execute: async () => [] }
        return builder
      },
    }
    const service: any = new WorkPlannerService({ transaction: () => ({ execute: (fn: any) => fn(transaction) }) } as any, [])
    service.lockEvidenceResearchFinishFenceInTransaction = vi.fn(async () => ({
      run: { capability_id: 'workspace.evidence-research', status: 'running', parent_broker_run_id: 'broker' }, nodes: [node],
    }))
    service.stampOwningBrokerRunProgress = vi.fn(async () => {})
    return { writes, service, invoke: () => service.parkEvidenceResearchNodeForInput({
      tenantId: 'tenant', runId: 'run', nodeId: 'date-node', leaseOwner: 'worker',
      leaseGeneration: 4, expectedNodeStatus: 'dispatched', durationMs: 1,
      result: { status: 'waiting_for_user', output: { checkpoint_reason: 'date_range_invalid',
        clarification_question: 'Welches Jahr meinst du?' }, coverage: { status: 'blocked' } },
    }) }
  }

  it('creates one current-source-bound Ask before discovery without requiring three failed slices', async () => {
    const { agentSessionService } = await import('../services/AgentSessionService')
    const ask = vi.spyOn(agentSessionService, 'createWorkPlannerInputAskInTransaction').mockResolvedValue({
      wait: { requestId: 'ask' }, openedWaitEvent: null,
    } as never)
    try {
      const test = await park()
      await expect(test.invoke()).resolves.toMatchObject({ status: 'waiting_for_user' })
      expect(ask).toHaveBeenCalledTimes(1)
      expect(ask).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: 'tenant', sessionId: 'session', agentSessionRunId: 'origin',
        threadId: 'thread', researchRunId: 'research', workPlannerRunId: 'run',
        brokerRunId: 'broker', nodeId: 'date-node', leaseGeneration: 4, scopeRevision: 0,
        question: 'Welches Jahr meinst du?',
      }), expect.anything())
      const nodeWrite = test.writes.find(write => write.table === 'workplanner_node')!
      expect(nodeWrite.where).toEqual(expect.arrayContaining([
        ['tenant_id', '=', 'tenant'], ['run_id', '=', 'run'], ['id', '=', 'date-node'],
        ['status', '=', 'dispatched'], ['lease_owner', '=', 'worker'], ['lease_generation', '=', 4],
      ]))
    } finally { ask.mockRestore() }
  })

  it.each([
    { node_type: 'candidate_discovery' },
    { input_json: { operation: 'evidence_research.candidate_discovery' } },
    { lease_owner: 'another-worker' },
    { lease_generation: 5 },
    { status: 'completed' },
  ])('rejects an unrelated node or obsolete lease before opening an Ask: %j', async overrides => {
    const test = await park(overrides)
    await expect(test.invoke()).rejects.toMatchObject({ code: 'NODE_LEASE_LOST' })
    expect(test.writes).toHaveLength(0)
  })
})
