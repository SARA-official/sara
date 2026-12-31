import { Job } from 'bullmq'
import { env } from '../config/env'
import { getBullMQRedisConnection } from '../config/redis'
import { getDatabase } from '../config/database'
import { getCapturedRuntimeEnvironment, type RuntimeEnvironment } from '../config/runtimeEnvironment'
import { createHeartbeatConfig, isHeartbeatLaneEnabled } from '../heartbeat/config'
import { createPreparedAdvanceRefill } from '../heartbeat/preparedAdvanceRefill'
import { HEARTBEAT_LANE_QUEUES, HEARTBEAT_TICK_QUEUE } from '../heartbeat/types'
import {
  getHeartbeatPreparedAdvanceQueue,
  getHeartbeatPreparedAdvanceWikiQueue,
  type RuntimeQueueJobProvenance,
} from '../queues'
import {
  getCommunicationRebuildQueueName,
  getRuntimeHeartbeatQueueName,
  getRuntimeInteractiveQueueName,
  getRuntimeQueueName,
  resolvePreparedAdvanceQueuePlan,
} from '../queues/runtimeQueueNames'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  incrementOutcomeCounter,
  runWithExpectedOutcomes,
  type ExpectedOutcomeResult,
} from './expectedOutcomes'
import { runAfterBackgroundProcessingCutoff } from './processingCutoff'
import {
  assertInteractiveJobOwnership,
  type ValidatedWorkerJobProvenance,
  type WorkerRuntimeOwnership,
} from './WorkerRuntimeOwnership'
import type { WorkerQueueKey } from './queueSelection'


type TenantScopedJobData = {
  tenant_id?: string | null
  user_id?: string | null
  requested_by_user_id?: string | null
}

export function getBackgroundProcessingCutoff(): string | undefined {
  return env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
}

export function runPlatformWorkerContext<TResult>(fn: () => Promise<TResult>): Promise<TResult> {
  return runWithDatabaseTenantContext(
    {
      tenantId: null,
      userId: null,
      tenantRole: 'platform_worker',
      isPlatformAdmin: true,
    },
    fn
  )
}

const WORKER_QUEUE_DEFINITIONS = {
  ingest: 'queue.ingest',
  planner: 'queue.planner',
  writer: 'queue.writer',
  learner: 'queue.learner',
  agentic: 'queue.agentic',
  workflow: 'queue.workflow.run',
  workplanner: 'runtime-owned',
  evidence_research: 'queue.evidence_research',
  ai_employee: 'runtime-owned',
  ai_employee_chat: 'runtime-owned',
  ai_employee_proactive: 'runtime-owned',
  communication_rebuild: 'runtime-owned',
  heartbeat_tick: HEARTBEAT_TICK_QUEUE,
  connector: HEARTBEAT_LANE_QUEUES.CONNECTOR,
  spam: HEARTBEAT_LANE_QUEUES.SPAM,
  gate: HEARTBEAT_LANE_QUEUES.GATE,
  enrich: HEARTBEAT_LANE_QUEUES.ENRICH,
  feed: HEARTBEAT_LANE_QUEUES.FEED,
  asset_extract: HEARTBEAT_LANE_QUEUES.ASSET_EXTRACT,
  activity_aggregate: HEARTBEAT_LANE_QUEUES.ACTIVITY_AGGREGATE,
  object_enrich: HEARTBEAT_LANE_QUEUES.OBJECT_ENRICH,
  prepared_advance: HEARTBEAT_LANE_QUEUES.PREPARED_ADVANCE,
  memory_firewall: HEARTBEAT_LANE_QUEUES.MEMORY_FIREWALL,
  artifact_render: HEARTBEAT_LANE_QUEUES.ARTIFACT_RENDER,
} as const

export function getWorkerQueueDefinitions(runtimeEnvironment: RuntimeEnvironment) {
  return {
    ...WORKER_QUEUE_DEFINITIONS,
    workflow: getRuntimeQueueName(runtimeEnvironment, 'workflow.run'),
    ai_employee_chat: getRuntimeInteractiveQueueName(runtimeEnvironment, 'ai_employee_chat'),
    ai_employee_proactive: getRuntimeInteractiveQueueName(runtimeEnvironment, 'ai_employee_proactive'),
    evidence_research: getRuntimeQueueName(runtimeEnvironment, 'evidence_research'),
    communication_rebuild: getCommunicationRebuildQueueName(runtimeEnvironment),
    heartbeat_tick: getRuntimeHeartbeatQueueName('tick', runtimeEnvironment),
    connector: getRuntimeHeartbeatQueueName('connector', runtimeEnvironment),
    spam: getRuntimeHeartbeatQueueName('spam', runtimeEnvironment),
    gate: getRuntimeHeartbeatQueueName('gate', runtimeEnvironment),
    enrich: getRuntimeHeartbeatQueueName('enrich', runtimeEnvironment),
    feed: getRuntimeHeartbeatQueueName('feed', runtimeEnvironment),
    asset_extract: getRuntimeHeartbeatQueueName('asset_extract', runtimeEnvironment),
    activity_aggregate: getRuntimeHeartbeatQueueName('activity_aggregate', runtimeEnvironment),
    object_enrich: getRuntimeHeartbeatQueueName('object_enrich', runtimeEnvironment),
    prepared_advance: getRuntimeHeartbeatQueueName('prepared_advance', runtimeEnvironment),
    memory_firewall: getRuntimeHeartbeatQueueName('memory_firewall', runtimeEnvironment),
    artifact_render: getRuntimeHeartbeatQueueName('artifact_render', runtimeEnvironment),
  } satisfies Record<WorkerQueueKey, string>
}

export const preparedAdvanceRefill = createPreparedAdvanceRefill({
  enabled: () => {
    const config = createHeartbeatConfig(process.env as any)
    return config.enabled && isHeartbeatLaneEnabled(config, 'prepared.advance')
  },
  cutoff: getBackgroundProcessingCutoff,
  inputs: () =>
    resolvePreparedAdvanceQueuePlan(
      getCapturedRuntimeEnvironment(),
      env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
    ).inputs.map((input) => ({
      concurrency: input.concurrency,
      queue:
        input.kind === 'wiki'
          ? getHeartbeatPreparedAdvanceWikiQueue()
          : getHeartbeatPreparedAdvanceQueue(),
    })),
  enqueue: async (data) => {
    const { enqueueHeartbeatDispatchTask } = await import('../heartbeat/tickJob')
    return enqueueHeartbeatDispatchTask(data)
  },
  nextRetryAt: () => runPlatformWorkerContext(async () => {
    const { getPreparedAdvanceTenantScope, getPreparedAdvanceSourceCutoff } =
      await import('../heartbeat/lanes/preparedAdvanceLane')
    const runtimeEnvironment = getCapturedRuntimeEnvironment()
    const tenantIds = getPreparedAdvanceTenantScope(undefined, runtimeEnvironment)
    const lanes = createHeartbeatConfig(process.env as any).preparedAdvanceWorkLanes
    if (tenantIds?.length === 0 || lanes.length === 0) return null
    getPreparedAdvanceSourceCutoff({
      runtimeEnvironment,
      cutoff: getBackgroundProcessingCutoff(),
    })
    // This is a metadata wake only. The existing discovery/admission/claim path still proves
    // source cutoff, current requirement, tenant and lease eligibility when the time is due.
    const row = await getDatabase()
      .selectFrom('prepared_job')
      .select('run_after')
      .where('status', '=', 'retry_scheduled')
      .where('run_after', '>', new Date())
      .where('lane', 'in', lanes)
      .$if(tenantIds !== null, (query) => query.where('tenant_id', 'in', tenantIds!))
      .orderBy('run_after', 'asc')
      .limit(1)
      .executeTakeFirst()
    return row?.run_after ?? null
  }),
  onError: (error) => console.error('Failed to wake prepared advance persisted retry:', error),
})

export function requestPreparedAdvanceRefill(source: 'executor' | 'dispatch'): void {
  // Both methods synchronously capture the wakeup before their first asynchronous operation.
  void runPlatformWorkerContext(() =>
    source === 'executor'
      ? preparedAdvanceRefill.executorSettled()
      : preparedAdvanceRefill.dispatchSettled()
  ).catch((error) => console.error('Failed to request prepared advance capacity refill:', error))
}

export function runWorkerJobWithTenantContext<TData extends TenantScopedJobData, TResult>(
  job: Job<TData>,
  fn: () => Promise<TResult>,
  options: { applyProcessingCutoff?: boolean } = {}
): Promise<TResult | { skipped: true; reason: string; cutoff: string } | ExpectedOutcomeResult> {
  // OBJECT_REF_CONTRACT: jobs without tenant_id run context-free — no app.* GUCs
  // are set, so the object_ref memory-firewall invalidation trigger silently skips
  // its cascades for such sessions. Every lane that writes public.object_ref from a
  // worker must guarantee tenant_id at enqueue time. Guarded by
  // tests/security/object-ref-tenant-context-boundary.spec.ts.
  const runOnce = () => {
    const tenantId = job.data.tenant_id?.trim()
    if (!tenantId) return fn()

    return runWithDatabaseTenantContext(
      {
        tenantId,
        userId: job.data.user_id?.trim() || job.data.requested_by_user_id?.trim() || null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      fn
    )
  }

  // Plan 21.5: expected outcomes (no match, tenant locked) complete the job instead of landing in `failed`;
  // a 40001 serialization conflict is retried here (limit and jitter in expectedOutcomes.ts) before it may fail.
  const runWithTenantContext = () =>
    runWithExpectedOutcomes(runOnce, {
      queueName: job.queueName ?? 'unknown',
      record: (queueName, field) => incrementOutcomeCounter(getBullMQRedisConnection(), queueName, field),
    })

  if (options.applyProcessingCutoff === false) return runWithTenantContext()
  return runAfterBackgroundProcessingCutoff(
    job,
    getBackgroundProcessingCutoff(),
    runWithTenantContext
  )
}

export async function validateInteractiveJobBeforeTenantWork<TData extends RuntimeQueueJobProvenance>(
  job: Pick<Job<TData>, 'data' | 'id' | 'log'>,
  input: {
    queueName: string
    ownership: WorkerRuntimeOwnership
    workerReleaseSha: string
  }
): Promise<ValidatedWorkerJobProvenance> {
  const provenance = assertInteractiveJobOwnership({
    queueName: input.queueName,
    data: job.data,
    ownership: input.ownership,
    workerReleaseSha: input.workerReleaseSha,
  })
  await job.log(
    `runtime_provenance ingress_environment=${provenance.ingressEnvironment ?? 'legacy_unknown'} ingress_release_sha=${provenance.ingressReleaseSha ?? 'legacy_unknown'} worker_environment=${provenance.workerEnvironment} worker_release_sha=${provenance.workerReleaseSha} compatibility_mode=${provenance.compatibilityMode}`
  )
  if (provenance.compatibilityMode === 'legacy_global_app_jobs') {
    console.warn(
      `[worker-runtime] LEGACY_COMPATIBILITY job=${job.id ?? 'unknown'} queue=${input.queueName} ingress_environment=${provenance.ingressEnvironment ?? 'legacy_unknown'} worker_environment=${provenance.workerEnvironment}`
    )
  }
  return provenance
}

export function disabledWorkerResult(workerName: string, reason: string) {
  return {
    success: false,
    disabled: true,
    error: `${workerName} is disabled: ${reason}`,
  }
}
