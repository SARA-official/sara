import type { JobsOptions } from 'bullmq'
import { failedJobRetention } from '../queues/failedRetention'

export function heartbeatLeaseJobId(input: {
  lane: string
  itemId: string
  leaseGeneration: number | null | undefined
}): string {
  const generation = input.leaseGeneration
  if (!Number.isSafeInteger(generation) || Number(generation) < 1) {
    throw new Error(`A positive lease generation is required to dispatch ${input.lane}.`)
  }
  return `${input.lane}-${input.itemId}-lease-${generation}`
}

export const HEARTBEAT_JOB_RETENTION = {
  removeOnComplete: {
    age: 7 * 24 * 60 * 60,
    count: 500,
  },
  removeOnFail: failedJobRetention('heartbeat'),
} satisfies Pick<JobsOptions, 'removeOnComplete' | 'removeOnFail'>

export function heartbeatJobOptions(options: JobsOptions = {}): JobsOptions {
  return {
    ...options,
    removeOnComplete: options.removeOnComplete ?? HEARTBEAT_JOB_RETENTION.removeOnComplete,
    removeOnFail: options.removeOnFail ?? HEARTBEAT_JOB_RETENTION.removeOnFail,
  }
}
