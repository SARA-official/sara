import { createHeartbeatConfig } from '../config'
import { heartbeatJobOptions } from '../jobOptions'
import { MemoryFirewallService } from '../../services/memory/MemoryFirewallService'
import type { MemoryFirewallJobScope } from '../../services/memory/MemoryFirewallService'
import { getCapturedRuntimeEnvironment } from '../../config/runtimeEnvironment'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { readHeartbeatTenantRolloutGate, resolveHeartbeatTenantGateForRuntime } from '../rollout'
import type {
  LaneClaimResult,
  LaneDiscoveryResult,
  LaneDispatchResult,
  LaneItem,
  LaneModule,
  LaneModuleOptions,
  LaneExecutorJobData,
  MemoryFirewallItem,
} from './types'

export function shouldRunMemoryFirewallLane(input: { heartbeatEnabled: boolean }): boolean {
  return input.heartbeatEnabled
}

function getMemoryFirewallDemoScope(): MemoryFirewallJobScope {
  const tenantGate = resolveHeartbeatTenantGateForRuntime('demo', readHeartbeatTenantRolloutGate())
  const tenantIds = [...tenantGate.tenantAllowlist]
  if (tenantGate.defaultDenied || tenantIds.length !== 1 || tenantGate.allowAllTenants) {
    return { tenantIds: [] }
  }

  return {
    tenantIds,
    sourceCutoff: resolveBackgroundProcessingCutoff({
      cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
      required: true,
    }),
  }
}

export class MemoryFirewallLane implements LaneModule {
  readonly lane = 'memory.firewall' as const

  async discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult> {
    const config = createHeartbeatConfig(process.env as any)
    if (
      !shouldRunMemoryFirewallLane({
        heartbeatEnabled: config.memoryFirewallEnabled,
      })
    ) {
      return { items: [], has_more: false }
    }
    const runtimeEnvironment = getCapturedRuntimeEnvironment()
    const scope = runtimeEnvironment === 'demo' ? getMemoryFirewallDemoScope() : undefined
    if (scope?.tenantIds?.length === 0) return { items: [], has_more: false }
    const service = new MemoryFirewallService(options.db)
    const rows = scope
      ? await service.discoverJobs(options.batch_size + 1, scope)
      : await service.discoverJobs(options.batch_size + 1)
    const items: MemoryFirewallItem[] = rows.map((row) => ({
      tenant_id: row.tenant_id,
      id: row.id,
      lane: this.lane,
      candidate_kind: row.candidate_kind,
      candidate_id: row.candidate_id,
      action: row.action,
      job_id: row.id,
    }))
    return {
      items: items.slice(0, options.batch_size),
      has_more: items.length > options.batch_size,
    }
  }

  async claim(item: MemoryFirewallItem, options: LaneModuleOptions): Promise<LaneClaimResult> {
    const runtimeEnvironment = getCapturedRuntimeEnvironment()
    const scope = runtimeEnvironment === 'demo' ? getMemoryFirewallDemoScope() : undefined
    if (scope?.tenantIds?.length === 0 || (scope && !scope.tenantIds?.includes(item.tenant_id))) {
      return { claimed: false, item, reason: 'tenant_scope_denied' }
    }

    const claimInput = {
      tenantId: item.tenant_id,
      jobId: item.job_id,
      workerId: options.worker_id,
      leaseSeconds: options.lease_duration_seconds,
      ...(scope?.sourceCutoff ? { sourceCutoff: scope.sourceCutoff } : {}),
    }
    const claimed = await new MemoryFirewallService(options.db).claimJob(claimInput)
    if (claimed) item.lease_generation = Number(claimed.lease_generation)
    return { claimed: Boolean(claimed), item, lease_until: claimed?.lease_until ?? undefined }
  }

  async dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult> {
    const errors: Array<{ item_id: string; error: string }> = []
    let dispatched = 0
    for (const item of items as MemoryFirewallItem[]) {
      try {
        const data: LaneExecutorJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.job_id,
          item_type: 'memory_firewall_job',
          worker_id: options.worker_id,
          claimed_at: new Date().toISOString(),
          lease_until: new Date(Date.now() + options.lease_duration_seconds * 1000).toISOString(),
          candidate_kind: item.candidate_kind,
          candidate_id: item.candidate_id,
          memory_firewall_action: item.action,
          lease_generation: item.lease_generation ?? null,
        }
        await options.queue.add(
          `${this.lane}:${item.job_id}`,
          data,
          heartbeatJobOptions({
            jobId: `${this.lane}-${item.job_id}-${item.lease_generation ?? 0}`,
          })
        )
        dispatched++
      } catch (error) {
        errors.push({
          item_id: item.id,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    return { lane: this.lane, discovered: items.length, claimed: items.length, dispatched, errors }
  }
}

let instance: MemoryFirewallLane | null = null

export function getMemoryFirewallLane(): MemoryFirewallLane {
  if (!instance) instance = new MemoryFirewallLane()
  return instance
}
