/**
 * Unified object enrichment lane.
 *
 * Dispatches prepared metadata jobs. It does not read provider data directly;
 * object_ref/object_enrichment_job are the queue contract.
 */

import { createHeartbeatConfig } from '../config'
import { heartbeatJobOptions, heartbeatLeaseJobId } from '../jobOptions'
import { readPreparedWorkTenantRolloutGate } from '../rollout'
import { getCapturedRuntimeEnvironmentIfPresent } from '../../config/runtimeEnvironment'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { PreparedObjectMetadataService } from '../../services/prepared-metadata'
import type { PreparedWorkEnvelopeV1 } from '../../services/prepared-work/PreparedWorkLedgerService'
import type {
  LaneClaimResult,
  LaneDiscoveryResult,
  LaneDispatchResult,
  LaneItem,
  LaneModule,
  LaneModuleOptions,
  LaneExecutorJobData,
  ObjectEnrichItem,
} from './types'

export class ObjectEnrichLane implements LaneModule {
  readonly lane = 'object.enrich' as const

  async discover(options: LaneModuleOptions): Promise<LaneDiscoveryResult> {
    const config = createHeartbeatConfig(process.env as any)
    if (!config.objectEnrichEnabled) {
      return { items: [], has_more: false }
    }

    const tenantScope = getObjectEnrichTenantScope()
    if (tenantScope?.length === 0) {
      return { items: [], has_more: false }
    }

    const service = new PreparedObjectMetadataService(options.db)
    const sourceCutoffAt = getObjectEnrichSourceCutoff()
    const rows = await service.discoverPendingJobs(options.batch_size + 1, {
      tenantIds: tenantScope,
      ...(sourceCutoffAt ? { sourceCutoffAt } : {}),
    })
    const items: ObjectEnrichItem[] = rows.map((row) => ({
      tenant_id: row.tenant_id,
      id: row.id,
      lane: this.lane,
      object_ref_id: row.object_ref_id,
      object_type: row.object_type,
      object_id: row.object_id,
      job_id: row.id,
      prepared_job_id: row.prepared_job_id,
      prepared_work_envelope: {
        version: row.prepared_work_envelope_version as PreparedWorkEnvelopeV1['version'],
        id: row.prepared_work_id,
        tenantId: row.tenant_id,
        objectRefId: row.prepared_work_object_ref_id,
        parentBrokerRunId: row.prepared_work_parent_broker_run_id,
        sourceJobTable: row.prepared_work_source_job_table,
        sourceJobId: row.prepared_work_source_job_id,
        lane: row.prepared_work_lane,
        laneRegistryVersion: row.prepared_work_lane_registry_version,
        laneRegistryHash: row.prepared_work_lane_registry_hash,
        laneDefinitionVersion: row.prepared_work_lane_definition_version,
        requirementId: row.prepared_work_requirement_id,
        sourceHash: row.prepared_work_source_hash,
        sourceVersion: row.prepared_work_source_version,
        processingRevision: row.prepared_work_processing_revision,
        admissionPolicyRevision: row.prepared_work_admission_policy_revision,
        admissionPolicyHash: row.prepared_work_admission_policy_hash,
        jobVersion: row.prepared_work_job_version,
        idempotencyKey: row.prepared_work_idempotency_key,
        priorityClass: row.prepared_work_priority_class,
        attempt: row.prepared_work_attempt,
        maxAttempts: row.prepared_work_max_attempts,
        leaseGeneration: Number(row.prepared_work_lease_generation),
        traceId: row.prepared_work_trace_id,
      },
    }))

    return {
      items: items.slice(0, options.batch_size),
      has_more: items.length > options.batch_size,
    }
  }

  async claim(item: ObjectEnrichItem, options: LaneModuleOptions): Promise<LaneClaimResult> {
    const service = new PreparedObjectMetadataService(options.db)
    const claim = await service.claimJob({
      jobId: item.job_id,
      workerId: options.worker_id,
      leaseSeconds: options.lease_duration_seconds,
      sourceCutoffAt: getObjectEnrichSourceCutoff(),
    })

    if (claim.claimed) {
      item.prepared_job_id = claim.prepared_job_id ?? item.prepared_job_id
      item.prepared_work_lease_generation = claim.lease_generation ?? null
    }

    return {
      claimed: claim.claimed,
      item,
      lease_until: claim.lease_until,
      reason: claim.reason,
    }
  }

  async dispatch(items: LaneItem[], options: LaneModuleOptions): Promise<LaneDispatchResult> {
    const errors: Array<{ item_id: string; error: string }> = []
    let dispatched = 0

    for (const item of items as ObjectEnrichItem[]) {
      try {
        const jobData: LaneExecutorJobData = {
          tenant_id: item.tenant_id,
          lane: this.lane,
          item_id: item.job_id,
          item_type: 'object_enrichment_job',
          worker_id: options.worker_id,
          claimed_at: new Date().toISOString(),
          lease_until: new Date(Date.now() + options.lease_duration_seconds * 1000).toISOString(),
          object_ref_id: item.object_ref_id,
          object_type: item.object_type,
          object_id: item.object_id,
          prepared_job_id: item.prepared_job_id,
          prepared_work_envelope: item.prepared_work_envelope ?? null,
          prepared_work_lease_generation: item.prepared_work_lease_generation ?? null,
        }

        await options.queue.add(
          `${this.lane}:${item.job_id}`,
          jobData,
          heartbeatJobOptions({
            jobId: heartbeatLeaseJobId({
              lane: this.lane,
              itemId: item.job_id,
              leaseGeneration: item.prepared_work_lease_generation,
            }),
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

    return {
      lane: this.lane,
      discovered: items.length,
      claimed: items.length,
      dispatched,
      errors,
    }
  }
}

/**
 * Demo's root-managed source cutoff for this lane; undefined in App/Dev, where nothing is fenced.
 * On Demo a missing cutoff throws instead of opening the backlog (same as `prepared.advance`).
 */
export function getObjectEnrichSourceCutoff(
  input: {
    runtimeEnvironment?: 'production' | 'dev' | 'demo' | null
    cutoff?: string
  } = {}
): Date | undefined {
  const runtimeEnvironment =
    input.runtimeEnvironment === undefined
      ? getCapturedRuntimeEnvironmentIfPresent()
      : input.runtimeEnvironment
  if (runtimeEnvironment !== 'demo') return undefined
  return resolveBackgroundProcessingCutoff({
    cutoff: 'cutoff' in input ? input.cutoff : process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC,
    required: true,
  })
}

export function getObjectEnrichTenantScope(
  envSource?: Partial<
    Pick<
      NodeJS.ProcessEnv,
      'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST' | 'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS'
    >
  >
): string[] | null {
  const source = envSource ?? process.env
  const gate = readPreparedWorkTenantRolloutGate({
    HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: source.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST,
    HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: source.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS,
  })
  if (gate.defaultDenied) return []
  return gate.tenantAllowlist.size > 0 ? Array.from(gate.tenantAllowlist) : null
}

let objectEnrichLaneInstance: ObjectEnrichLane | null = null

export function getObjectEnrichLane(): ObjectEnrichLane {
  if (!objectEnrichLaneInstance) {
    objectEnrichLaneInstance = new ObjectEnrichLane()
  }
  return objectEnrichLaneInstance
}
