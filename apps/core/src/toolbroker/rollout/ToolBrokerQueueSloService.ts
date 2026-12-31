import { Queue } from 'bullmq'

import { getBullMQRedisConnection } from '../../config/redis'
import {
  LEGACY_INTERACTIVE_QUEUE_NAMES,
  resolveCapturedInteractiveObserverQueueNames,
  resolveInteractiveObserverQueueNames,
} from '../../queues/runtimeQueueNames'

export const TOOL_BROKER_QUEUE_SLO_EVIDENCE_SCHEMA =
  'sara.toolbroker.queue-slo-evidence.v1' as const

export interface ToolBrokerQueueSample {
  sampled_at: string
  queue: string
  waiting: number
  active: number
  delayed: number
  failed: number
  oldest_waiting_age_ms: number | null
}

export interface ToolBrokerQueueSloThreshold {
  queue: string
  maximum_oldest_waiting_age_ms: number
  maximum_waiting: number
  maximum_failed_delta: number
}

export interface ToolBrokerQueueSloGate {
  queue: string
  passed: boolean
  observed_maximum_waiting: number
  observed_maximum_oldest_waiting_age_ms: number
  observed_failed_delta: number
  thresholds: Omit<ToolBrokerQueueSloThreshold, 'queue'>
  failures: string[]
}

export interface ToolBrokerQueueSloEvidence {
  schema: typeof TOOL_BROKER_QUEUE_SLO_EVIDENCE_SCHEMA
  sample_count: number
  sampled_queue_count: number
  gates: ToolBrokerQueueSloGate[]
  passed: boolean
}

interface QueueJobMetadata {
  timestamp?: number
}

export interface ToolBrokerObservedQueue {
  name: string
  getJobCounts(...types: string[]): Promise<Record<string, number>>
  getJobs(types: string[], start?: number, end?: number, asc?: boolean): Promise<QueueJobMetadata[]>
  close?(): Promise<void>
}

export const DEFAULT_TOOL_BROKER_QUEUE_SLO_THRESHOLDS: ToolBrokerQueueSloThreshold[] = [
  {
    queue: LEGACY_INTERACTIVE_QUEUE_NAMES.ai_employee,
    maximum_oldest_waiting_age_ms: 30_000,
    maximum_waiting: 100,
    maximum_failed_delta: 0,
  },
  {
    queue: 'queue.evidence_research',
    maximum_oldest_waiting_age_ms: 120_000,
    maximum_waiting: 50,
    maximum_failed_delta: 0,
  },
  {
    queue: LEGACY_INTERACTIVE_QUEUE_NAMES.workplanner_coordinator,
    maximum_oldest_waiting_age_ms: 120_000,
    maximum_waiting: 50,
    maximum_failed_delta: 0,
  },
]

const AI_EMPLOYEE_QUEUE_THRESHOLDS = {
  maximum_oldest_waiting_age_ms: 30_000,
  maximum_waiting: 100,
  maximum_failed_delta: 0,
}

const WORKPLANNER_QUEUE_THRESHOLDS = {
  maximum_oldest_waiting_age_ms: 120_000,
  maximum_waiting: 50,
  maximum_failed_delta: 0,
}

export function getToolBrokerQueueSloThresholds(input?: {
  aiEmployeeQueues?: string[]
  workplannerQueues?: string[]
}): ToolBrokerQueueSloThreshold[] {
  const aiEmployeeQueues =
    input?.aiEmployeeQueues ?? resolveCapturedInteractiveObserverQueueNames('ai_employee')
  const workplannerQueues =
    input?.workplannerQueues ??
    resolveCapturedInteractiveObserverQueueNames('workplanner_coordinator')

  return [
    ...Array.from(new Set(aiEmployeeQueues), (queue) => ({
      queue,
      ...AI_EMPLOYEE_QUEUE_THRESHOLDS,
    })),
    {
      queue: 'queue.evidence_research',
      maximum_oldest_waiting_age_ms: 120_000,
      maximum_waiting: 50,
      maximum_failed_delta: 0,
    },
    ...Array.from(new Set(workplannerQueues), (queue) => ({
      queue,
      ...WORKPLANNER_QUEUE_THRESHOLDS,
    })),
  ]
}

export function getToolBrokerObserverQueueNames(input: {
  runtimeEnvironment: 'production' | 'dev'
  productionWorkerCutoverEnabled: boolean
  legacyGlobalCompatibilityEnabled: boolean
}): string[] {
  return [
    ...new Set([
      ...resolveInteractiveObserverQueueNames({ ...input, kind: 'ai_employee' }),
      'queue.evidence_research',
      ...resolveInteractiveObserverQueueNames({
        ...input,
        kind: 'workplanner_coordinator',
      }),
    ]),
  ]
}

function createDefaultObservedQueues(): ToolBrokerObservedQueue[] {
  const connection = getBullMQRedisConnection()
  const names = [
    ...resolveCapturedInteractiveObserverQueueNames('ai_employee'),
    'queue.evidence_research',
    ...resolveCapturedInteractiveObserverQueueNames('workplanner_coordinator'),
  ]
  return [...new Set(names)].map((name) => {
    const queue = new Queue(name, { connection })
    return {
      name,
      getJobCounts: (...types) =>
        queue.getJobCounts(...(types as unknown as Parameters<typeof queue.getJobCounts>)),
      getJobs: async (types, start, end, asc) =>
        (
          await queue.getJobs(
            types as unknown as Parameters<typeof queue.getJobs>[0],
            start,
            end,
            asc
          )
        ).map((job) => ({
          timestamp: job.timestamp,
        })),
      close: () => queue.close(),
    }
  })
}

function percentile95(values: number[]): number {
  if (values.length === 0) return 0
  const sorted = [...values].sort((left, right) => left - right)
  return sorted[Math.max(0, Math.ceil(sorted.length * 0.95) - 1)] ?? 0
}

export function evaluateToolBrokerQueueSlo(input: {
  samples: ToolBrokerQueueSample[]
  thresholds?: ToolBrokerQueueSloThreshold[]
}): ToolBrokerQueueSloEvidence {
  const thresholds = input.thresholds ?? getToolBrokerQueueSloThresholds()
  const gates = thresholds.map((threshold): ToolBrokerQueueSloGate => {
    const samples = input.samples.filter((sample) => sample.queue === threshold.queue)
    const maximumWaiting = Math.max(0, ...samples.map((sample) => sample.waiting))
    const maximumOldestWaitingAgeMs = Math.max(
      0,
      ...samples.map((sample) => sample.oldest_waiting_age_ms ?? 0)
    )
    const failedCounts = samples.map((sample) => sample.failed)
    const failedDelta =
      failedCounts.length > 0 ? Math.max(0, Math.max(...failedCounts) - (failedCounts[0] ?? 0)) : 0
    const failures: string[] = []
    if (samples.length < 2) failures.push('insufficient_queue_samples')
    if (maximumWaiting > threshold.maximum_waiting) failures.push('waiting_depth_exceeded')
    if (maximumOldestWaitingAgeMs > threshold.maximum_oldest_waiting_age_ms) {
      failures.push('oldest_waiting_age_exceeded')
    }
    if (failedDelta > threshold.maximum_failed_delta) failures.push('failed_delta_exceeded')
    return {
      queue: threshold.queue,
      passed: failures.length === 0,
      observed_maximum_waiting: maximumWaiting,
      observed_maximum_oldest_waiting_age_ms: maximumOldestWaitingAgeMs,
      observed_failed_delta: failedDelta,
      thresholds: {
        maximum_oldest_waiting_age_ms: threshold.maximum_oldest_waiting_age_ms,
        maximum_waiting: threshold.maximum_waiting,
        maximum_failed_delta: threshold.maximum_failed_delta,
      },
      failures,
    }
  })
  return {
    schema: TOOL_BROKER_QUEUE_SLO_EVIDENCE_SCHEMA,
    sample_count: input.samples.length,
    sampled_queue_count: new Set(input.samples.map((sample) => sample.queue)).size,
    gates,
    passed: gates.length > 0 && gates.every((gate) => gate.passed),
  }
}

export class ToolBrokerQueueSloService {
  constructor(
    private readonly queues: ToolBrokerObservedQueue[] = createDefaultObservedQueues(),
    private readonly now: () => number = Date.now
  ) {}

  async sample(): Promise<ToolBrokerQueueSample[]> {
    const sampledAt = this.now()
    return Promise.all(
      this.queues.map(async (queue) => {
        const counts = await queue.getJobCounts('waiting', 'active', 'delayed', 'failed')
        const oldest = await queue.getJobs(['waiting'], 0, 0, true)
        return {
          sampled_at: new Date(sampledAt).toISOString(),
          queue: queue.name,
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          delayed: counts.delayed ?? 0,
          failed: counts.failed ?? 0,
          oldest_waiting_age_ms: oldest[0]?.timestamp
            ? Math.max(0, sampledAt - oldest[0].timestamp)
            : null,
        }
      })
    )
  }

  async close(): Promise<void> {
    const queues = [...new Set(this.queues)].filter(
      (queue): queue is ToolBrokerObservedQueue & { close(): Promise<void> } =>
        typeof queue.close === 'function'
    )
    const results = await Promise.allSettled(queues.map((queue) => queue.close()))
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Failed to close Tool Broker queue observers.')
    }
  }

  async observeWhile<T>(
    operation: () => Promise<T>,
    options?: {
      sampleIntervalMs?: number
      maximumSamples?: number
      thresholds?: ToolBrokerQueueSloThreshold[]
    }
  ): Promise<{
    result: T
    samples: ToolBrokerQueueSample[]
    evidence: ToolBrokerQueueSloEvidence
  }> {
    const intervalMs = Math.max(100, Math.min(options?.sampleIntervalMs ?? 500, 10_000))
    const maximumSamples = Math.max(2, Math.min(options?.maximumSamples ?? 240, 2_000))
    const samples: ToolBrokerQueueSample[] = []
    const capture = async () => {
      if (samples.length >= maximumSamples * Math.max(1, this.queues.length)) return
      samples.push(...(await this.sample()))
    }
    await capture()
    let sampleChain = Promise.resolve()
    const timer = setInterval(() => {
      sampleChain = sampleChain.then(capture)
    }, intervalMs)
    let result!: T
    try {
      result = await operation()
    } finally {
      clearInterval(timer)
      await sampleChain
      await capture()
    }
    return {
      result,
      samples,
      evidence: evaluateToolBrokerQueueSlo({ samples, thresholds: options?.thresholds }),
    }
  }
}

export function summarizeQueueLatency(samples: ToolBrokerQueueSample[]): {
  p95_oldest_waiting_age_ms: number
} {
  return {
    p95_oldest_waiting_age_ms: percentile95(
      samples.flatMap((sample) =>
        sample.oldest_waiting_age_ms == null ? [] : [sample.oldest_waiting_age_ms]
      )
    ),
  }
}
