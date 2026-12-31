import type { Job } from 'bullmq'
import { getDatabase } from '../../config/database'
import type { LaneExecutorJobData, LaneExecutorResult } from '../lanes/types'
import { MemoryFirewallService } from '../../services/memory/MemoryFirewallService'
import { createMemoryFirewallAtomicUnitShadowHook } from '../../services/memory/MemoryFirewallAtomicUnitShadowRuntime'
import { ToolBrokerRolloutService } from '../../toolbroker/rollout/ToolBrokerRolloutService'

export async function executeMemoryFirewall(
  job: Job<LaneExecutorJobData>
): Promise<LaneExecutorResult> {
  const generation = job.data.lease_generation
  if (!Number.isInteger(generation) || Number(generation) < 1) {
    return {
      success: false,
      item_id: job.data.item_id,
      error: 'Missing Memory Firewall lease generation.',
    }
  }
  try {
    const db = getDatabase()
    const rollout = new ToolBrokerRolloutService(db as any)
    await new MemoryFirewallService(db, {
      atomicUnitShadow: createMemoryFirewallAtomicUnitShadowHook(db),
    }).executeClaimedJob({
      tenantId: job.data.tenant_id,
      jobId: job.data.item_id,
      workerId: job.data.worker_id,
      leaseGeneration: Number(generation),
      beforeExecution: async () => {
        try {
          await rollout.assertExecutionAllowed(job.data.tenant_id, 'memory.firewall', '1.0.0')
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          throw new Error(`POLICY_BLOCKED: ${message}`)
        }
      },
    })
    return { success: true, item_id: job.data.item_id }
  } catch (error) {
    return {
      success: false,
      item_id: job.data.item_id,
      error: error instanceof Error ? error.message : String(error),
    }
  }
}
