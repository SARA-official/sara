import { randomUUID } from 'node:crypto'

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import { createTestDb } from '../tests/heartbeat/test-fixtures'
import type {
  WorkPlannerNodeExecutionContext,
  WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'
import { WorkPlannerService } from './WorkPlannerService'
import { inspectWorkPlannerRuntimeHealthForInvocation } from './WorkPlannerRecovery'
import { WORKPLANNER_PLAN_VERSION, type WorkPlannerNodePlanV1, type WorkPlannerPlan } from './types'
import { WORKPLANNER_PLAN_VERSION_V2 } from './types'

const db = createTestDb()
const tenantId = randomUUID()

function plan(
  nodes: WorkPlannerNodePlanV1[],
  capabilityId = 'integration.workplanner.recovery'
): WorkPlannerPlan {
  return {
    version: WORKPLANNER_PLAN_VERSION,
    capability_id: capabilityId,
    capability_version: '1.0.0',
    budget_profile: 'balanced',
    metadata: { run_timeout_ms: 60_000 },
    nodes,
  }
}

function executor(
  execute: (context: WorkPlannerNodeExecutionContext) => Promise<{
    status: 'completed'
    output: Record<string, unknown>
  }>
): WorkPlannerNodeExecutor {
  return {
    supports: (nodeType) => nodeType === 'prepared_lookup',
    execute,
  }
}

async function expireRunLease(runId: string): Promise<void> {
  await db
    .updateTable('workplanner_run')
    .set({ lease_until: new Date(Date.now() - 60_000) })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', runId)
    .execute()
}

describe('WorkPlanner durable recovery lifecycle', () => {
  beforeAll(async () => {
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `workplanner-recovery-${tenantId.slice(0, 8)}` })
      .execute()
  })

  afterAll(async () => {
    try {
      await db.deleteFrom('tenant').where('id', '=', tenantId).execute()

      const [runs, nodes, events] = await Promise.all([
        db.selectFrom('workplanner_run').select('id').where('tenant_id', '=', tenantId).execute(),
        db.selectFrom('workplanner_node').select('id').where('tenant_id', '=', tenantId).execute(),
        db.selectFrom('workplanner_event').select('id').where('tenant_id', '=', tenantId).execute(),
      ])

      expect({ runs, nodes, events }).toEqual({ runs: [], nodes: [], events: [] })
    } finally {
      await db.destroy()
    }
  })

  it('resumes with a new service instance without repeating a completed node', async () => {
    const firstInstanceCalls: string[] = []
    const secondInstanceCalls: string[] = []
    const firstService = new WorkPlannerService(db as any, [
      executor(async (context) => {
        firstInstanceCalls.push(context.nodeKey)
        return {
          status: 'completed',
          output: { evidence_refs: [`fixture:${context.nodeKey}`] },
        }
      }),
    ])
    const run = await firstService.createRun({
      tenantId,
      idempotencyKey: `restart:${randomUUID()}`,
      plan: plan([
        {
          node_key: 'discover',
          node_type: 'prepared_lookup',
          input: { fixture: 'discover' },
          max_attempts: 3,
        },
        {
          node_key: 'synthesize',
          node_type: 'prepared_lookup',
          depends_on: ['discover'],
          input: { fixture: 'synthesize' },
          max_attempts: 3,
        },
      ]),
    })

    const firstPass = await firstService.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'worker-before-restart',
      maxParallelism: 1,
      maxNodesPerInvocation: 1,
      leaseMs: 5_000,
    })
    expect(firstPass.run.status).toBe('running')
    expect(firstInstanceCalls).toEqual(['discover'])

    await expireRunLease(run.id)
    const restartedService = new WorkPlannerService(db as any, [
      executor(async (context) => {
        secondInstanceCalls.push(context.nodeKey)
        expect(context.dependencyOutputs.discover).toEqual({
          evidence_refs: ['fixture:discover'],
        })
        return {
          status: 'completed',
          output: { evidence_refs: [`fixture:${context.nodeKey}`] },
        }
      }),
    ])
    const resumed = await restartedService.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'worker-after-restart',
      maxParallelism: 1,
      maxNodesPerInvocation: 4,
      leaseMs: 5_000,
    })

    expect(resumed.run.status).toBe('completed')
    expect(secondInstanceCalls).toEqual(['synthesize'])
    expect(resumed.run.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ node_key: 'discover', status: 'completed', attempt: 1 }),
        expect.objectContaining({ node_key: 'synthesize', status: 'completed', attempt: 1 }),
      ])
    )
    expect(
      resumed.run.events?.filter(
        (event) =>
          event.event_type === 'workplanner.node.completed' && event.detail.node_key === 'discover'
      )
    ).toHaveLength(1)
  })

  it('dispatches a v0 database node and completes it through the canonical executor', async () => {
    const execute = vi.fn(async (context: WorkPlannerNodeExecutionContext) => ({
      status: 'completed' as const,
      output: { evidence_refs: [`fixture:${context.nodeKey}:specialized`] },
    }))
    const dispatch = vi.fn(async () => ({
      dispatch_id: `pool:${randomUUID()}`,
      dispatched_at: new Date().toISOString(),
    }))
    const service = new WorkPlannerService(db as any, [executor(execute)], { dispatch })
    const run = await service.createRun({
      tenantId,
      requestedBy: null,
      idempotencyKey: `specialized:${randomUUID()}`,
      ingressEnvironment: 'dev',
      ingressReleaseSha: 'a'.repeat(40),
      plan: {
        version: WORKPLANNER_PLAN_VERSION_V2,
        capability_id: 'integration.workplanner.specialized',
        capability_version: '1.0.0',
        budget_profile: 'background_exhaustive',
        operation_deadline_at: null,
        nodes: [
          {
            node_key: 'database-node',
            node_type: 'prepared_lookup',
            execution_pool: 'database',
            input: { fixture: 'specialized' },
            max_attempts: 2,
          },
        ],
      },
    })

    const first = await service.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'coordinator-worker',
      maxParallelism: 1,
      maxNodesPerInvocation: 1,
      leaseMs: 60_000,
      sliceMs: 60_000,
    })
    expect(first.run.nodes).toContainEqual(
      expect.objectContaining({ node_key: 'database-node', status: 'dispatched', attempt: 1 })
    )
    expect(dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: tenantId,
        run_id: run.id,
        execution_pool: 'database',
        ingress_release_sha: 'a'.repeat(40),
      })
    )

    const dispatched = await db
      .selectFrom('workplanner_node')
      .select(['id', 'lease_owner', 'lease_generation'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.id)
      .where('node_key', '=', 'database-node')
      .executeTakeFirstOrThrow()
    await expect(
      service.executeDispatchedNode({
        tenantId,
        runId: run.id,
        nodeId: dispatched.id,
        leaseOwner: dispatched.lease_owner!,
        leaseGeneration: dispatched.lease_generation,
        sliceDeadlineAt: new Date(Date.now() + 60_000),
        signal: new AbortController().signal,
        workerEnvironment: 'production',
        workerReleaseSha: 'b'.repeat(40),
        ingressReleaseSha: 'a'.repeat(40),
      })
    ).rejects.toMatchObject({ code: 'NODE_LEASE_LOST' })
    expect(execute).not.toHaveBeenCalled()

    const result = await service.executeDispatchedNode({
      tenantId,
      runId: run.id,
      nodeId: dispatched.id,
      leaseOwner: dispatched.lease_owner!,
      leaseGeneration: dispatched.lease_generation,
      sliceDeadlineAt: new Date(Date.now() + 60_000),
      signal: new AbortController().signal,
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
      ingressReleaseSha: 'a'.repeat(40),
    })
    await service.completeDispatchedNodeExecution({
      tenantId,
      runId: run.id,
      nodeId: dispatched.id,
      leaseOwner: dispatched.lease_owner!,
      leaseGeneration: dispatched.lease_generation,
      result,
    })

    await expect(service.getStatus(tenantId, run.id)).resolves.toMatchObject({
      nodes: [
        expect.objectContaining({
          node_key: 'database-node',
          status: 'completed',
          attempt: 1,
        }),
      ],
    })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('generation-fences a specialized failure into the durable node ledger', async () => {
    const dispatch = vi.fn(async () => ({
      dispatch_id: `pool:${randomUUID()}`,
      dispatched_at: new Date().toISOString(),
    }))
    const finalExecutor = executor(async (context) => ({
      status: 'completed',
      output: { evidence_refs: [`fixture:${context.nodeKey}:after-optional-failure`] },
    }))
    const service = new WorkPlannerService(db as any, [finalExecutor], { dispatch })
    const run = await service.createRun({
      tenantId,
      requestedBy: null,
      idempotencyKey: `specialized-failure:${randomUUID()}`,
      ingressEnvironment: 'dev',
      ingressReleaseSha: 'a'.repeat(40),
      plan: {
        version: WORKPLANNER_PLAN_VERSION_V2,
        capability_id: 'integration.workplanner.specialized-failure',
        capability_version: '1.0.0',
        budget_profile: 'background_exhaustive',
        operation_deadline_at: null,
        nodes: [
          {
            node_key: 'optional-preparation',
            node_type: 'extraction_job_wait',
            execution_pool: 'preparation',
            input: {
              operation: 'wait_for_asset_text',
              assets: [
                {
                  asset_id: randomUUID(),
                  asset_version_id: randomUUID(),
                  filename: 'unsupported.vcf',
                },
              ],
            },
            required: false,
            max_attempts: 1,
          },
          {
            node_key: 'final-after-optional',
            node_type: 'prepared_lookup',
            execution_pool: 'coordinator',
            depends_on: ['optional-preparation'],
            input: { fixture: 'final-after-optional' },
            required: true,
            max_attempts: 1,
          },
        ],
      },
    })

    const first = await service.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'coordinator-worker',
      maxParallelism: 1,
      maxNodesPerInvocation: 1,
      leaseMs: 60_000,
      sliceMs: 60_000,
    })
    const dispatched = first.run.nodes?.find((node) => node.node_key === 'optional-preparation')
    expect(dispatched).toMatchObject({ status: 'dispatched', attempt: 1, max_attempts: 1 })
    const durableLease = await db
      .selectFrom('workplanner_node')
      .select(['lease_owner', 'lease_generation'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.id)
      .where('id', '=', dispatched!.id)
      .executeTakeFirstOrThrow()

    const failed = await service.failDispatchedNodeExecution({
      tenantId,
      runId: run.id,
      nodeId: dispatched!.id,
      leaseOwner: durableLease.lease_owner!,
      leaseGeneration: durableLease.lease_generation,
      error: new Error('Text preparation failed for unsupported.vcf.'),
      durationMs: 17,
      ingressReleaseSha: 'a'.repeat(40),
      workerEnvironment: 'dev',
      workerReleaseSha: 'b'.repeat(40),
    })
    expect(failed).toMatchObject({
      status: 'failed',
      attempt: 1,
      error: {
        code: 'NODE_EXECUTION_FAILED',
        retryable: true,
      },
    })
    await expect(
      service.failDispatchedNodeExecution({
        tenantId,
        runId: run.id,
        nodeId: dispatched!.id,
        leaseOwner: durableLease.lease_owner!,
        leaseGeneration: durableLease.lease_generation,
        error: new Error('duplicate delivery'),
        ingressReleaseSha: 'a'.repeat(40),
        workerEnvironment: 'dev',
        workerReleaseSha: 'b'.repeat(40),
      })
    ).rejects.toMatchObject({ code: 'NODE_LEASE_LOST' })

    await db
      .updateTable('workplanner_node')
      .set({
        status: 'skipped',
        error_json: {
          code: 'DEPENDENCY_FAILED',
          message: 'Legacy optional dependency poisoning.',
          retryable: false,
        },
        finished_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.id)
      .where('node_key', '=', 'final-after-optional')
      .execute()

    const resumed = await service.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'coordinator-worker',
      maxParallelism: 1,
      maxNodesPerInvocation: 2,
      leaseMs: 60_000,
      sliceMs: 60_000,
    })
    expect(resumed.run.status).toBe('partial')
    expect(resumed.run.nodes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          node_key: 'optional-preparation',
          status: 'failed',
          attempt: 1,
        }),
        expect.objectContaining({
          node_key: 'final-after-optional',
          status: 'completed',
          attempt: 1,
        }),
      ])
    )
    await expect(service.getStatus(tenantId, run.id)).resolves.toMatchObject({
      last_worker_environment: 'dev',
      last_worker_release_sha: 'b'.repeat(40),
      events: expect.arrayContaining([
        expect.objectContaining({
          event_type: 'workplanner.node.dispatched_failed',
          status: 'failed',
        }),
        expect.objectContaining({
          event_type: 'workplanner.node.dependency_reopened',
          status: 'queued',
        }),
      ]),
    })
  })

  it('recovers an expired lease and completes it through a new service instance', async () => {
    const execute = vi.fn(async (context: WorkPlannerNodeExecutionContext) => ({
      status: 'completed' as const,
      output: { evidence_refs: [`fixture:${context.nodeKey}:recovered`] },
    }))
    const creator = new WorkPlannerService(db as any, [executor(execute)])
    const run = await creator.createRun({
      tenantId,
      idempotencyKey: `expired-lease:${randomUUID()}`,
      plan: plan(
        [
          {
            node_key: 'recoverable',
            node_type: 'prepared_lookup',
            input: { fixture: 'expired-lease' },
            max_attempts: 3,
          },
        ],
        'integration.workplanner.expired-lease'
      ),
    })
    const node = await db
      .selectFrom('workplanner_node')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.id)
      .where('node_key', '=', 'recoverable')
      .executeTakeFirstOrThrow()
    const expiredAt = new Date(Date.now() - 60_000)

    await db
      .updateTable('workplanner_run')
      .set({
        status: 'running',
        lease_owner: 'dead-worker',
        lease_until: expiredAt,
        lease_generation: 1,
        started_at: expiredAt,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', run.id)
      .execute()
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'running',
        attempt: 1,
        lease_owner: 'dead-worker',
        lease_until: expiredAt,
        lease_generation: 1,
        started_at: expiredAt,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', node.id)
      .execute()

    const restartedService = new WorkPlannerService(db as any, [executor(execute)])
    await expect(
      restartedService.recoverExpiredLeases({
        tenantId,
        workerId: 'recovery-worker',
        limit: 10,
      })
    ).resolves.toEqual({ recovered_node_count: 1 })
    await expect(
      db
        .selectFrom('workplanner_node')
        .select(['status', 'lease_owner', 'lease_until', 'attempt', 'error_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', node.id)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({
      status: 'retry_scheduled',
      lease_owner: null,
      lease_until: null,
      attempt: 1,
      error_json: expect.objectContaining({ code: 'LEASE_EXPIRED_RETRY', retryable: true }),
    })

    const recovered = await restartedService.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'recovery-worker',
      maxParallelism: 1,
      maxNodesPerInvocation: 2,
      leaseMs: 5_000,
    })

    expect(recovered.run.status).toBe('completed')
    expect(recovered.run.nodes).toContainEqual(
      expect.objectContaining({ node_key: 'recoverable', status: 'completed', attempt: 2 })
    )
    expect(execute).toHaveBeenCalledTimes(1)
    expect(
      recovered.run.events?.filter(
        (event) => event.event_type === 'workplanner.node.lease_recovered'
      )
    ).toHaveLength(1)
  })

  it('refunds a transport-owned attempt when an expired dispatched lease is recovered', async () => {
    const execute = vi.fn(async (context: WorkPlannerNodeExecutionContext) => ({
      status: 'completed' as const,
      output: { evidence_refs: [`fixture:${context.nodeKey}:redispatched`] },
    }))
    const creator = new WorkPlannerService(db as any, [executor(execute)])
    const run = await creator.createRun({
      tenantId,
      idempotencyKey: `expired-dispatch:${randomUUID()}`,
      plan: plan(
        [
          {
            node_key: 'redispatchable',
            node_type: 'prepared_lookup',
            input: { fixture: 'expired-dispatch' },
            max_attempts: 1,
          },
        ],
        'integration.workplanner.expired-dispatch'
      ),
    })
    const node = await db
      .selectFrom('workplanner_node')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.id)
      .where('node_key', '=', 'redispatchable')
      .executeTakeFirstOrThrow()
    const expiredAt = new Date(Date.now() - 60_000)
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'dispatched',
        attempt: 1,
        lease_owner: 'dead-coordinator',
        lease_until: expiredAt,
        lease_generation: 1,
        dispatched_at: expiredAt,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', node.id)
      .execute()

    const restartedService = new WorkPlannerService(db as any, [executor(execute)])
    await expect(
      restartedService.recoverExpiredLeases({
        tenantId,
        workerId: 'recovery-worker',
        limit: 10,
      })
    ).resolves.toEqual({ recovered_node_count: 1 })
    await expect(
      db
        .selectFrom('workplanner_node')
        .select(['status', 'attempt', 'lease_owner', 'dispatched_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', node.id)
        .executeTakeFirstOrThrow()
    ).resolves.toMatchObject({
      status: 'retry_scheduled',
      attempt: 0,
      lease_owner: null,
      dispatched_at: null,
    })

    const recovered = await restartedService.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'recovery-worker',
      maxParallelism: 1,
      maxNodesPerInvocation: 2,
      leaseMs: 5_000,
    })
    expect(recovered.run.status).toBe('completed')
    expect(recovered.run.nodes).toContainEqual(
      expect.objectContaining({
        node_key: 'redispatchable',
        status: 'completed',
        attempt: 1,
      })
    )
  })

  it('keeps cancellation terminal when a different service instance receives late output', async () => {
    let markStarted!: () => void
    let releaseOutput!: () => void
    const started = new Promise<void>((resolve) => {
      markStarted = resolve
    })
    const release = new Promise<void>((resolve) => {
      releaseOutput = resolve
    })
    const execute = vi.fn(async (context: WorkPlannerNodeExecutionContext) => {
      markStarted()
      await release
      return {
        status: 'completed' as const,
        output: { evidence_refs: [`fixture:${context.nodeKey}:late`] },
      }
    })
    const runningService = new WorkPlannerService(db as any, [executor(execute)])
    const run = await runningService.createRun({
      tenantId,
      idempotencyKey: `cancel-late-output:${randomUUID()}`,
      plan: plan(
        [
          {
            node_key: 'slow-provider',
            node_type: 'prepared_lookup',
            input: { fixture: 'late-output' },
            timeout_ms: 10_000,
          },
        ],
        'integration.workplanner.cancel-late-output'
      ),
    })
    const processing = runningService.processQueuedRun({
      tenantId,
      runId: run.id,
      workerId: 'running-worker',
      maxParallelism: 1,
      maxNodesPerInvocation: 1,
      leaseMs: 5_000,
    })

    await started
    const cancellationService = new WorkPlannerService(db as any, [executor(execute)])
    const firstCancellation = await cancellationService.requestCancellation(tenantId, run.id)
    const repeatedCancellation = await cancellationService.requestCancellation(tenantId, run.id)
    expect(firstCancellation.status).toBe('cancelled')
    expect(repeatedCancellation.status).toBe('cancelled')

    releaseOutput()
    const completedProcessing = await processing
    const persistedNode = await db
      .selectFrom('workplanner_node')
      .select(['status', 'output_json', 'lease_owner', 'lease_until'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.id)
      .where('node_key', '=', 'slow-provider')
      .executeTakeFirstOrThrow()
    const terminal = await cancellationService.getStatus(tenantId, run.id)

    expect(completedProcessing.run.status).toBe('cancelled')
    expect(terminal.status).toBe('cancelled')
    expect(persistedNode).toMatchObject({
      status: 'cancelled',
      output_json: null,
      lease_owner: null,
      lease_until: null,
    })
    expect(execute).toHaveBeenCalledTimes(1)
    expect(
      terminal.events?.filter((event) => event.event_type === 'workplanner.cancel.requested')
    ).toHaveLength(1)
    expect(
      terminal.events?.filter((event) => event.event_type === 'workplanner.run.cancelled')
    ).toHaveLength(1)
    expect(
      terminal.events?.filter((event) => event.event_type === 'workplanner.node.completed')
    ).toHaveLength(0)
  })

  it('detects stale semantic progress independently from an active worker lease', async () => {
    const service = new WorkPlannerService(db as any, [
      executor(async () => ({ status: 'completed', output: {} })),
    ])
    const run = await service.createRun({
      tenantId,
      idempotencyKey: `semantic-stall:${randomUUID()}`,
      plan: plan(
        [
          {
            node_key: 'stalled',
            node_type: 'prepared_lookup',
            input: { fixture: 'semantic-stall' },
          },
        ],
        'integration.workplanner.semantic-stall'
      ),
    })
    const now = new Date()
    const old = new Date(now.getTime() - 10 * 60_000)
    await db
      .updateTable('workplanner_run')
      .set({
        status: 'running',
        updated_at: now,
        started_at: old,
        semantic_progress_at: old,
        lease_owner: 'live-worker',
        lease_until: new Date(now.getTime() + 60_000),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', run.id)
      .execute()

    const first = await inspectWorkPlannerRuntimeHealthForInvocation(service, db as any, {
      tenantId,
      now,
    })
    const repeated = await inspectWorkPlannerRuntimeHealthForInvocation(service, db as any, {
      tenantId,
      now,
    })
    expect(first.semantic_stall_count).toBeGreaterThanOrEqual(1)
    expect(repeated.semantic_stall_count).toBeGreaterThanOrEqual(1)
    const events = await db
      .selectFrom('workplanner_event')
      .select(['category', 'event_type', 'safe_detail_json'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', run.id)
      .where('event_type', '=', 'workplanner.semantic_progress.stale')
      .execute()
    expect(events).toEqual([
      expect.objectContaining({
        category: 'diagnostic',
        safe_detail_json: expect.objectContaining({
          technical_liveness: 'live',
          semantic_progress: 'stale',
        }),
      }),
    ])
  })

  describe('WorkPlanner dynamic expansion identity', () => {
    async function leasedParent(capability: string) {
      const dispatch = vi.fn(async () => ({
        dispatch_id: `pool:${randomUUID()}`,
        dispatched_at: new Date().toISOString(),
      }))
      const service = new WorkPlannerService(
        db as any,
        [executor(async () => ({ status: 'completed', output: {} }))],
        { dispatch }
      )
      const run = await service.createRun({
        tenantId,
        requestedBy: null,
        idempotencyKey: `${capability}:${randomUUID()}`,
        // Specialized-pool dispatch refuses without exact ingress provenance, and
        // an expansion needs its parent holding a live lease.
        ingressEnvironment: 'dev',
        ingressReleaseSha: 'a'.repeat(40),
        plan: {
          version: WORKPLANNER_PLAN_VERSION_V2,
          capability_id: capability,
          capability_version: '1.0.0',
          budget_profile: 'balanced',
          operation_deadline_at: null,
          nodes: ['governor', 'governor_sibling'].map((nodeKey) => ({
            node_key: nodeKey,
            node_type: 'prepared_lookup' as const,
            execution_pool: 'database' as const,
            input: { fixture: 'expansion-identity' },
            max_attempts: 3,
          })),
        },
      })
      await service.processQueuedRun({
        tenantId,
        runId: run.id,
        workerId: 'coordinator-worker',
        maxParallelism: 2,
        maxNodesPerInvocation: 2,
        leaseMs: 60_000,
        sliceMs: 60_000,
      })
      async function lease(nodeKey: string) {
        const node = await db
          .selectFrom('workplanner_node')
          .select(['id', 'lease_owner', 'lease_generation'])
          .where('tenant_id', '=', tenantId)
          .where('run_id', '=', run.id)
          .where('node_key', '=', nodeKey)
          .executeTakeFirstOrThrow()
        return {
          tenantId,
          runId: run.id,
          parentNodeId: node.id,
          parentLeaseOwner: node.lease_owner!,
          parentLeaseGeneration: node.lease_generation,
        }
      }
      return {
        service,
        run,
        parent: await lease('governor'),
        sibling: await lease('governor_sibling'),
      }
    }

    function child(sourceAccountIds: string[]) {
      return {
        expansion_key: 'candidate/partition-a',
        node_key: 'candidate_discovery_partition_a',
        node_type: 'prepared_lookup' as const,
        execution_pool: 'database' as const,
        input: {
          operation: 'evidence_research.candidate_discovery',
          request: { source_account_ids: sourceAccountIds },
        },
        required: false,
        priority: 800,
        max_attempts: 3,
      }
    }

    // The Evidence Research source_partition governor re-proposes its whole child
    // set on every poll cycle, and parts of a child spec are re-derived from live
    // data each cycle: request.source_account_ids comes from
    // loadMailSourceIdentities, ordered by `is_primary desc, updated_at desc` over
    // rows email sync rewrites every few seconds, so two equally primary mailboxes
    // swap places mid-run. Byte-equal inputs were never something a caller could
    // promise.
    it('treats a re-proposal of the same declared identity as idempotent when live-derived input drifts', async () => {
      const {
        service,
        run,
        parent: expansion,
      } = await leasedParent('integration.workplanner.expansion-drift')

      const first = await service.expandNodeChildren({
        ...expansion,
        children: [child(['mailbox-a', 'mailbox-b'])],
      })
      expect(first.inserted_node_count).toBe(1)

      const second = await service.expandNodeChildren({
        ...expansion,
        children: [child(['mailbox-b', 'mailbox-a'])],
      })
      expect(second.inserted_node_count).toBe(0)
      expect(second.nodes).toEqual([
        expect.objectContaining({ node_key: 'candidate_discovery_partition_a' }),
      ])

      const stored = await db
        .selectFrom('workplanner_node')
        .select(['input_json'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', run.id)
        .where('node_key', '=', 'candidate_discovery_partition_a')
        .executeTakeFirstOrThrow()
      expect((stored.input_json as any).request.source_account_ids).toEqual([
        'mailbox-a',
        'mailbox-b',
      ])

      const events = await db
        .selectFrom('workplanner_event')
        .select(['safe_detail_json'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', run.id)
        .where('event_type', '=', 'workplanner.node.children_expanded')
        .execute()
      expect(events.map((event) => event.safe_detail_json)).toContainEqual(
        expect.objectContaining({
          inserted_node_count: 0,
          reused_node_count: 1,
          divergent_node_keys: ['candidate_discovery_partition_a'],
        })
      )
    })

    it('still refuses a node key a different expansion key of the same parent claims', async () => {
      const { service, parent: expansion } = await leasedParent(
        'integration.workplanner.expansion-alias'
      )

      await service.expandNodeChildren({ ...expansion, children: [child(['mailbox-a'])] })
      await expect(
        service.expandNodeChildren({
          ...expansion,
          children: [{ ...child(['mailbox-a']), expansion_key: 'candidate/partition-b' }],
        })
      ).rejects.toThrow(/Dynamic expansion identity collision/)
    })

    it('still refuses a node key another parent already owns', async () => {
      const { service, parent, sibling } = await leasedParent(
        'integration.workplanner.expansion-crossparent'
      )

      await service.expandNodeChildren({ ...parent, children: [child(['mailbox-a'])] })
      await expect(
        service.expandNodeChildren({ ...sibling, children: [child(['mailbox-a'])] })
      ).rejects.toThrow(/Dynamic expansion identity collision/)
    })
  })
})
