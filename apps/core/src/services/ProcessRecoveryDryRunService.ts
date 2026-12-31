import { Queue } from 'bullmq'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import { getBullMQRedisConnection } from '../config/redis'
import type { Database } from '../config/database'
import { databaseService } from './DatabaseService'
import { getHeartbeatLaneContract } from '../heartbeat/laneContracts'
import { pipelineRunHotAndArchiveSql } from '../heartbeat/pipelineRunReadSource'

export type ProcessRecoveryDryRunAction =
  | 'inspect_stale_active_job'
  | 'inspect_stale_email_lane'
  | 'release_expired_lease'
  | 'retry_failed_downstream_job'

export type ProcessRecoveryEmailLeaseRecoveryAction = 'recover_stale_email_processing_leases'
export type ProcessRecoveryEmailLeaseTenantScope =
  | 'single_tenant'
  | 'all_tenants'
  | 'rejected_unbounded'
  | 'rejected_invalid_tenant'

export interface ProcessRecoveryDryRunTarget {
  queue_name?: string
  job_id?: string
  lane_id?: string
  tenant_id?: string | null
  object_id?: string | null
}

export interface ProcessRecoveryDryRunResponse {
  generated_at: string
  action: ProcessRecoveryDryRunAction
  dry_run: true
  would_mutate: false
  approval_required: true
  target: ProcessRecoveryDryRunTarget
  evidence: Record<string, unknown>
  expected_mutation: string | null
  stop_conditions: string[]
  warnings: string[]
}

export interface ProcessRecoveryEmailLeaseRecoveryResponse {
  generated_at: string
  action: ProcessRecoveryEmailLeaseRecoveryAction
  dry_run: boolean
  would_mutate: boolean
  applied: boolean
  approval_required: boolean
  target: ProcessRecoveryDryRunTarget & {
    limit: number
    stale_after_minutes: number
    allow_all_tenants: boolean
    tenant_scope: ProcessRecoveryEmailLeaseTenantScope
  }
  evidence: Record<string, unknown>
  expected_mutation: string | null
  stop_conditions: string[]
  warnings: string[]
}

type LeaseInspectionRow = {
  id: string
  tenant_id: string | null
  status_value: string | null
  lease_owner: string | null
  lease_until: Date | string | null
  last_error_safe: unknown
}

type PipelineFailureRow = {
  id: string
  lane: string
  tenant_id: string
  object_id: string
  object_type: string
  status: string
  attempt: number | null
  last_started_at: Date | string | null
  last_finished_at: Date | string | null
  last_error_code: string | null
  last_error_message: string | null
}

type EmailLaneInspection = {
  laneId: 'email.spam_scan' | 'email.gate' | 'email.enrich' | 'feed.materialize'
  label: string
  statusField: 'spam_state' | 'gate_state' | 'ai_processing_state' | 'feed_state'
  ownerField: 'spam_lease_owner' | 'gate_lease_owner' | 'enrich_lease_owner' | 'feed_lease_owner'
  untilField: 'spam_lease_until' | 'gate_lease_until' | 'enrich_lease_until' | 'feed_lease_until'
  nextRetryField:
    | 'spam_next_retry_at'
    | 'gate_next_retry_at'
    | 'enrich_next_retry_at'
    | 'feed_next_retry_at'
  errorField: 'spam_error' | 'gate_error' | 'ai_error' | 'feed_error'
  resetStatus: 'pending'
}

type EmailLaneStaleSummaryRow = {
  total_processing_count: string | number | bigint | null
  stale_processing_count: string | number | bigint | null
  missing_lease_count: string | number | bigint | null
  expired_lease_count: string | number | bigint | null
  oldest_stale_at: Date | string | null
}

type EmailLaneStaleSampleRow = {
  id: string
  tenant_id: string
  status_value: string | null
  lease_owner: string | null
  lease_until: Date | string | null
  updated_at: Date | string | null
  last_error_safe: unknown
}

type EmailLaneRecoveryRow = EmailLaneStaleSampleRow & {
  recovered_status: string | null
}

const EMAIL_LANE_INSPECTIONS: EmailLaneInspection[] = [
  {
    laneId: 'email.spam_scan',
    label: 'Email spam scan',
    statusField: 'spam_state',
    ownerField: 'spam_lease_owner',
    untilField: 'spam_lease_until',
    nextRetryField: 'spam_next_retry_at',
    errorField: 'spam_error',
    resetStatus: 'pending',
  },
  {
    laneId: 'email.gate',
    label: 'Email gate',
    statusField: 'gate_state',
    ownerField: 'gate_lease_owner',
    untilField: 'gate_lease_until',
    nextRetryField: 'gate_next_retry_at',
    errorField: 'gate_error',
    resetStatus: 'pending',
  },
  {
    laneId: 'email.enrich',
    label: 'Email enrich',
    statusField: 'ai_processing_state',
    ownerField: 'enrich_lease_owner',
    untilField: 'enrich_lease_until',
    nextRetryField: 'enrich_next_retry_at',
    errorField: 'ai_error',
    resetStatus: 'pending',
  },
  {
    laneId: 'feed.materialize',
    label: 'Feed materialize',
    statusField: 'feed_state',
    ownerField: 'feed_lease_owner',
    untilField: 'feed_lease_until',
    nextRetryField: 'feed_next_retry_at',
    errorField: 'feed_error',
    resetStatus: 'pending',
  },
]

function safeMessage(value: unknown, maxLength = 400): string | null {
  if (value == null) return null
  const raw =
    typeof value === 'string'
      ? value
      : value instanceof Error
        ? value.message
        : JSON.stringify(value)
  const normalized = raw.replace(/\s+/g, ' ').trim()
  if (!normalized) return null
  return normalized.length > maxLength ? `${normalized.slice(0, maxLength - 3)}...` : normalized
}

function toIso(value: Date | string | number | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function toNumber(value: string | number | bigint | null | undefined): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0
  if (typeof value === 'bigint') return Number(value)
  if (typeof value === 'string') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : 0
  }
  return 0
}

function clampInt(
  value: number | null | undefined,
  defaultValue: number,
  min: number,
  max: number
): number {
  if (value == null) return defaultValue
  const parsed = Number(value)
  if (!Number.isFinite(parsed)) return defaultValue
  return Math.max(min, Math.min(Math.trunc(parsed), max))
}

function normalizeTenantId(value: string | null | undefined): string | null {
  const normalized = typeof value === 'string' ? value.trim() : ''
  return normalized || null
}

function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function ageMs(value: Date | string | number | null | undefined): number | null {
  const iso = toIso(value)
  if (!iso) return null
  return Math.max(0, Date.now() - new Date(iso).getTime())
}

function baseResponse(
  action: ProcessRecoveryDryRunAction,
  target: ProcessRecoveryDryRunTarget
): ProcessRecoveryDryRunResponse {
  return {
    generated_at: new Date().toISOString(),
    action,
    dry_run: true,
    would_mutate: false,
    approval_required: true,
    target,
    evidence: {},
    expected_mutation: null,
    stop_conditions: [
      'Do not apply recovery if a live worker owns the job or lease.',
      'Do not apply recovery if provider credentials, rate limits, or host pressure are unhealthy.',
      'Do not apply recovery from this endpoint; it is intentionally read-only.',
    ],
    warnings: [],
  }
}

function baseEmailLeaseRecoveryResponse(input: {
  laneId: string
  tenantId?: string | null
  allowAllTenants?: boolean
  tenantScope?: ProcessRecoveryEmailLeaseTenantScope
  limit: number
  staleAfterMinutes: number
  dryRun: boolean
  applied: boolean
}): ProcessRecoveryEmailLeaseRecoveryResponse {
  return {
    generated_at: new Date().toISOString(),
    action: 'recover_stale_email_processing_leases',
    dry_run: input.dryRun,
    would_mutate: false,
    applied: input.applied,
    approval_required: !input.applied,
    target: {
      lane_id: input.laneId,
      tenant_id: input.tenantId ?? null,
      limit: input.limit,
      stale_after_minutes: input.staleAfterMinutes,
      allow_all_tenants: input.allowAllTenants === true,
      tenant_scope:
        input.tenantScope ??
        (input.tenantId
          ? 'single_tenant'
          : input.allowAllTenants
            ? 'all_tenants'
            : 'rejected_unbounded'),
    },
    evidence: {},
    expected_mutation: null,
    stop_conditions: [
      'Do not apply recovery if a live worker owns the lease.',
      'Do not apply recovery if provider credentials, rate limits, or host pressure are unhealthy.',
      'Do not apply recovery without tenant_id or allowAllTenants=true, dryRun=false, and force=true.',
    ],
    warnings: [],
  }
}

function getEmailLaneInspection(laneId: string): EmailLaneInspection | null {
  return EMAIL_LANE_INSPECTIONS.find((lane) => lane.laneId === laneId) ?? null
}

export class ProcessRecoveryDryRunService {
  constructor(private readonly db: Kysely<Database> = databaseService.getDb()) {}

  async inspectStaleActiveJob(input: {
    queueName: string
    jobId?: string
  }): Promise<ProcessRecoveryDryRunResponse> {
    const response = baseResponse('inspect_stale_active_job', {
      queue_name: input.queueName,
      job_id: input.jobId,
    })
    const queue = new Queue(input.queueName, { connection: getBullMQRedisConnection() })

    try {
      const jobs = input.jobId
        ? [await queue.getJob(input.jobId)].filter(Boolean)
        : await queue.getJobs(['active'], 0, 9, true)
      const job = jobs
        .filter((candidate): candidate is NonNullable<typeof candidate> => Boolean(candidate))
        .sort((a, b) => (a.processedOn ?? a.timestamp) - (b.processedOn ?? b.timestamp))[0]

      if (!job) {
        response.warnings.push('No matching active job was found.')
        response.evidence = {
          active_job_found: false,
        }
        return response
      }

      const state = await job.getState()
      const processedOn = job.processedOn ?? null
      response.evidence = {
        active_job_found: true,
        job_id: String(job.id),
        job_name: job.name,
        state,
        timestamp: toIso(job.timestamp),
        processed_on: toIso(processedOn),
        age_ms: ageMs(processedOn ?? job.timestamp),
        attempts_made: job.attemptsMade,
        failed_reason_safe: safeMessage(job.failedReason),
      }
      response.expected_mutation =
        'Would inspect worker ownership and, only after explicit approval in a separate operator path, clear or requeue a stale active job.'
      return response
    } catch (error) {
      response.warnings.push(safeMessage(error) ?? 'Queue inspection failed.')
      return response
    } finally {
      await queue.close().catch(() => undefined)
    }
  }

  async inspectStaleEmailLane(input: {
    laneId: string
    tenantId?: string | null
    limit?: number
  }): Promise<ProcessRecoveryDryRunResponse> {
    const response = baseResponse('inspect_stale_email_lane', {
      lane_id: input.laneId,
      tenant_id: input.tenantId ?? null,
    })
    const inspection = getEmailLaneInspection(input.laneId)
    if (!inspection) {
      response.warnings.push('No email_message lane inspection is configured for this lane.')
      return response
    }

    const limit = Math.max(1, Math.min(input.limit ?? 10, 50))
    const [summaryRows, sampleRows] = await Promise.all([
      this.readStaleEmailLaneSummary(inspection, input.tenantId, response),
      this.readStaleEmailLaneSamples(inspection, input.tenantId, limit, response),
    ])
    const summary = summaryRows[0]
    const staleProcessingCount = toNumber(summary?.stale_processing_count)

    response.evidence = {
      lane_id: inspection.laneId,
      label: inspection.label,
      lease_table: 'email_message',
      status_field: inspection.statusField,
      lease_owner_field: inspection.ownerField,
      lease_until_field: inspection.untilField,
      stale_after_minutes: 15,
      tenant_id: input.tenantId ?? null,
      total_processing_count: toNumber(summary?.total_processing_count),
      stale_processing_count: staleProcessingCount,
      missing_lease_count: toNumber(summary?.missing_lease_count),
      expired_lease_count: toNumber(summary?.expired_lease_count),
      oldest_stale_at: toIso(summary?.oldest_stale_at),
      sample_limit: limit,
      sample: sampleRows.map((row) => ({
        id: row.id,
        tenant_id: row.tenant_id,
        status_value: row.status_value,
        lease_owner: row.lease_owner,
        lease_until: toIso(row.lease_until),
        updated_at: toIso(row.updated_at),
        last_error_safe: safeMessage(row.last_error_safe),
      })),
    }
    response.expected_mutation = staleProcessingCount
      ? 'No mutation is available from this endpoint. A separate approved operator action would have to clear expired email_message lease fields after checking worker ownership and host pressure.'
      : null
    response.warnings.push(
      'This dry-run is intentionally read-only; it does not clear email_message state or enqueue retries.'
    )
    if (!staleProcessingCount) {
      response.warnings.push('No stale processing email_message rows matched this dry-run request.')
    }
    return response
  }

  async recoverStaleEmailProcessingLeases(input: {
    laneId: string
    tenantId?: string | null
    allowAllTenants?: boolean
    limit?: number
    dryRun?: boolean
    force?: boolean
    staleAfterMinutes?: number
  }): Promise<ProcessRecoveryEmailLeaseRecoveryResponse> {
    const tenantId = normalizeTenantId(input.tenantId)
    const tenantIdValid = tenantId == null || isUuid(tenantId)
    const allowAllTenants = input.allowAllTenants === true
    const tenantScope: ProcessRecoveryEmailLeaseTenantScope = !tenantIdValid
      ? 'rejected_invalid_tenant'
      : tenantId
        ? 'single_tenant'
        : allowAllTenants
          ? 'all_tenants'
          : 'rejected_unbounded'
    const limit = clampInt(input.limit, 10, 1, 100)
    const staleAfterMinutes = clampInt(input.staleAfterMinutes, 15, 1, 24 * 60)
    const force = input.force === true
    const applyRequested = input.dryRun === false
    const canApply =
      applyRequested && force && tenantIdValid && (Boolean(tenantId) || allowAllTenants)
    const response = baseEmailLeaseRecoveryResponse({
      laneId: input.laneId,
      tenantId,
      allowAllTenants,
      tenantScope,
      limit,
      staleAfterMinutes,
      dryRun: !canApply,
      applied: canApply,
    })

    const inspection = getEmailLaneInspection(input.laneId)
    if (!inspection) {
      response.dry_run = true
      response.applied = false
      response.approval_required = true
      response.warnings.push('No email_message stale lease recovery is configured for this lane.')
      return response
    }

    if (!tenantIdValid) {
      response.dry_run = true
      response.applied = false
      response.approval_required = true
      response.warnings.push('tenant_id must be a valid UUID when provided.')
      return response
    }

    if (!tenantId && !allowAllTenants) {
      response.would_mutate = false
      response.expected_mutation = null
      response.warnings.push(
        'tenant_id is required unless allowAllTenants=true; no recovery query was run.'
      )
      return response
    }

    const summaryRows = await this.readStaleEmailLaneSummary(
      inspection,
      tenantId,
      response,
      staleAfterMinutes
    )
    const summary = summaryRows[0]
    const eligibleCount = toNumber(summary?.stale_processing_count)

    if (!applyRequested) {
      const sampleRows = await this.readStaleEmailLaneSamples(
        inspection,
        tenantId,
        limit,
        response,
        staleAfterMinutes
      )
      response.would_mutate = eligibleCount > 0
      response.expected_mutation = eligibleCount
        ? `Would reset up to ${limit} stale ${inspection.laneId} email_message rows from processing to ${inspection.resetStatus}, clear lease fields, and let the heartbeat lane reclaim them.`
        : null
      response.evidence = this.buildEmailLeaseRecoveryEvidence({
        inspection,
        tenantId,
        limit,
        staleAfterMinutes,
        eligibleCount,
        summary,
        rows: sampleRows,
        recoveredCount: 0,
      })
      response.warnings.push(
        'Default dry-run safety is active; no email_message rows were changed.'
      )
      if (!eligibleCount) {
        response.warnings.push(
          'No stale processing email_message rows matched this recovery request.'
        )
      }
      return response
    }

    if (!force) {
      const sampleRows = await this.readStaleEmailLaneSamples(
        inspection,
        tenantId,
        limit,
        response,
        staleAfterMinutes
      )
      response.would_mutate = eligibleCount > 0
      response.expected_mutation = eligibleCount
        ? `Would reset up to ${limit} stale ${inspection.laneId} email_message rows from processing to ${inspection.resetStatus}, clear lease fields, and let the heartbeat lane reclaim them.`
        : null
      response.evidence = this.buildEmailLeaseRecoveryEvidence({
        inspection,
        tenantId,
        limit,
        staleAfterMinutes,
        eligibleCount,
        summary,
        rows: sampleRows,
        recoveredCount: 0,
      })
      response.warnings.push('Apply was requested without force=true; returned a dry-run instead.')
      return response
    }

    const recoveredRows = await this.applyStaleEmailLaneRecovery(
      inspection,
      tenantId,
      limit,
      response,
      staleAfterMinutes
    )
    response.would_mutate = false
    response.expected_mutation = null
    response.evidence = this.buildEmailLeaseRecoveryEvidence({
      inspection,
      tenantId,
      limit,
      staleAfterMinutes,
      eligibleCount,
      summary,
      rows: recoveredRows,
      recoveredCount: recoveredRows.length,
    })
    if (!recoveredRows.length) {
      response.warnings.push('No stale processing email_message rows were recovered.')
    }
    return response
  }

  async releaseExpiredLease(input: {
    laneId: string
    tenantId?: string | null
    objectId: string
  }): Promise<ProcessRecoveryDryRunResponse> {
    const response = baseResponse('release_expired_lease', {
      lane_id: input.laneId,
      tenant_id: input.tenantId ?? null,
      object_id: input.objectId,
    })
    const contract = getHeartbeatLaneContract(input.laneId)

    if (!contract || !contract.leaseTable || !contract.leaseUntilField) {
      response.warnings.push('No lease-backed heartbeat lane contract exists for this lane.')
      return response
    }

    const rows = await this.readLeaseRows(contract.id, input.objectId, input.tenantId, response)
    const row = rows[0] ?? null
    if (!row) {
      response.warnings.push('No matching lease row was found.')
      return response
    }

    const leaseUntil = toIso(row.lease_until)
    const expired = Boolean(leaseUntil && new Date(leaseUntil).getTime() < Date.now())
    response.evidence = {
      lane_id: contract.id,
      lease_table: contract.leaseTable,
      lease_owner_field: contract.leaseOwnerField,
      lease_until_field: contract.leaseUntilField,
      status_field: contract.statusField,
      row_id: row.id,
      tenant_id: row.tenant_id,
      status_value: row.status_value,
      lease_owner: row.lease_owner,
      lease_until: leaseUntil,
      lease_expired: expired,
      expired_lease_recovery: contract.expiredLeaseRecovery,
      last_error_safe: safeMessage(row.last_error_safe),
    }
    response.expected_mutation = expired
      ? `Would clear ${contract.leaseOwnerField ?? 'lease owner'} and ${contract.leaseUntilField} for this row in a separate approved operator action.`
      : null
    if (!expired) {
      response.warnings.push('Lease is not expired; recovery should not proceed.')
    }
    if (contract.expiredLeaseRecovery === 'manual_review') {
      response.warnings.push(
        'This lane is marked manual_review; inspect side effects before recovery.'
      )
    }
    return response
  }

  async retryFailedDownstreamJob(input: {
    laneId: string
    tenantId?: string | null
    objectId?: string | null
  }): Promise<ProcessRecoveryDryRunResponse> {
    const response = baseResponse('retry_failed_downstream_job', {
      lane_id: input.laneId,
      tenant_id: input.tenantId ?? null,
      object_id: input.objectId ?? null,
    })
    const contract = getHeartbeatLaneContract(input.laneId)
    if (!contract) {
      response.warnings.push('No heartbeat lane contract exists for this lane.')
      return response
    }

    const rows = await this.readFailedPipelineRuns(
      contract.id,
      input.tenantId,
      input.objectId,
      response
    )
    response.evidence = {
      lane_id: contract.id,
      failed_pipeline_run_count: rows.length,
      sample: rows.slice(0, 10).map((row) => ({
        id: row.id,
        lane: row.lane,
        tenant_id: row.tenant_id,
        object_type: row.object_type,
        object_id: row.object_id,
        status: row.status,
        attempt: row.attempt,
        last_started_at: toIso(row.last_started_at),
        last_finished_at: toIso(row.last_finished_at),
        last_error_code: row.last_error_code,
        last_error_message_safe: safeMessage(row.last_error_message),
      })),
    }
    response.expected_mutation = rows.length
      ? 'Would retry failed downstream work through a separate approved operator action after validating idempotency and host pressure.'
      : null
    if (!rows.length) {
      response.warnings.push('No failed pipeline_run rows matched this dry-run request.')
    }
    return response
  }

  private async executeRows<T>(
    query: RawBuilder<T>,
    source: string,
    response: Pick<ProcessRecoveryDryRunResponse, 'warnings'>
  ): Promise<T[]> {
    try {
      const result = await query.execute(this.db)
      return result.rows as T[]
    } catch (error) {
      response.warnings.push(`${source}: ${safeMessage(error) ?? 'read failed'}`)
      return []
    }
  }

  private async readLeaseRows(
    laneId: string,
    objectId: string,
    tenantId: string | null | undefined,
    response: ProcessRecoveryDryRunResponse
  ): Promise<LeaseInspectionRow[]> {
    switch (laneId) {
      case 'connector.fetch':
        return this.executeRows(
          sql`
            select id::text, tenant_id::text, status::text as status_value,
              processing_lease_owner::text as lease_owner,
              processing_lease_until as lease_until,
              last_heartbeat_error as last_error_safe
            from integration_account
            where id = ${objectId}::uuid
              and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
            limit 1
          `,
          'integration_account lease',
          response
        )
      case 'email.spam_scan':
        return this.readEmailLease(
          objectId,
          tenantId,
          'spam_state',
          'spam_lease_owner',
          'spam_lease_until',
          'spam_error',
          response
        )
      case 'email.gate':
        return this.readEmailLease(
          objectId,
          tenantId,
          'gate_state',
          'gate_lease_owner',
          'gate_lease_until',
          'gate_error',
          response
        )
      case 'email.enrich':
        return this.readEmailLease(
          objectId,
          tenantId,
          'ai_processing_state',
          'enrich_lease_owner',
          'enrich_lease_until',
          'ai_error',
          response
        )
      case 'feed.materialize':
        return this.readEmailLease(
          objectId,
          tenantId,
          'feed_state',
          'feed_lease_owner',
          'feed_lease_until',
          'feed_error',
          response
        )
      case 'asset.extract':
        return this.executeRows(
          sql`
            select id::text, tenant_id::text, status::text as status_value,
              locked_by::text as lease_owner,
              not_before as lease_until,
              last_error as last_error_safe
            from asset_processing_jobs
            where id = ${objectId}::uuid
              and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
            limit 1
          `,
          'asset_processing_jobs lease',
          response
        )
      case 'activity.aggregate':
        return this.executeRows(
          sql`
            select id::text, tenant_id::text, state::text as status_value,
              lease_owner::text,
              lease_until,
              last_error as last_error_safe
            from aggregation_checkpoints
            where id = ${objectId}::uuid
              and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
            limit 1
          `,
          'aggregation_checkpoints lease',
          response
        )
      case 'object.enrich':
        return this.executeRows(
          sql`
            select id::text, tenant_id::text, status::text as status_value,
              lease_owner::text,
              lease_until,
              error as last_error_safe
            from object_enrichment_job
            where id = ${objectId}::uuid
              and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
            limit 1
          `,
          'object_enrichment_job lease',
          response
        )
      default:
        response.warnings.push('Lease inspection is not implemented for this lane contract.')
        return []
    }
  }

  private async readEmailLease(
    objectId: string,
    tenantId: string | null | undefined,
    statusField: 'spam_state' | 'gate_state' | 'ai_processing_state' | 'feed_state',
    ownerField: 'spam_lease_owner' | 'gate_lease_owner' | 'enrich_lease_owner' | 'feed_lease_owner',
    untilField: 'spam_lease_until' | 'gate_lease_until' | 'enrich_lease_until' | 'feed_lease_until',
    errorField: 'spam_error' | 'gate_error' | 'ai_error' | 'feed_error',
    response: ProcessRecoveryDryRunResponse
  ): Promise<LeaseInspectionRow[]> {
    const fieldSql = {
      status: sql.raw(statusField),
      owner: sql.raw(ownerField),
      until: sql.raw(untilField),
      error: sql.raw(errorField),
    }

    return this.executeRows(
      sql`
        select id::text, tenant_id::text,
          ${fieldSql.status}::text as status_value,
          ${fieldSql.owner}::text as lease_owner,
          ${fieldSql.until} as lease_until,
          ${fieldSql.error} as last_error_safe
        from email_message
        where id = ${objectId}::uuid
          and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
        limit 1
      `,
      'email_message lease',
      response
    )
  }

  private async readStaleEmailLaneSummary(
    inspection: EmailLaneInspection,
    tenantId: string | null | undefined,
    response: Pick<ProcessRecoveryDryRunResponse, 'warnings'>,
    staleAfterMinutes = 15
  ): Promise<EmailLaneStaleSummaryRow[]> {
    const status = sql.raw(inspection.statusField)
    const until = sql.raw(inspection.untilField)
    const staleProcessingInterval = sql`${staleAfterMinutes}::integer * interval '1 minute'`

    return this.executeRows(
      sql`
        select
          count(*) filter (where ${status}::text = 'processing')::text as total_processing_count,
          count(*) filter (
            where ${status}::text = 'processing'
              and (${until} is null or ${until} < now() - ${staleProcessingInterval})
          )::text as stale_processing_count,
          count(*) filter (
            where ${status}::text = 'processing'
              and ${until} is null
          )::text as missing_lease_count,
          count(*) filter (
            where ${status}::text = 'processing'
              and ${until} is not null
              and ${until} < now() - ${staleProcessingInterval}
          )::text as expired_lease_count,
          min(case
            when ${status}::text = 'processing'
              and (${until} is null or ${until} < now() - ${staleProcessingInterval})
            then coalesce(${until}, updated_at, ingested_at)
            else null
          end) as oldest_stale_at
        from email_message
        where deleted_at is null
          and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
      `,
      `email_message ${inspection.laneId} stale summary`,
      response
    )
  }

  private async readStaleEmailLaneSamples(
    inspection: EmailLaneInspection,
    tenantId: string | null | undefined,
    limit: number,
    response: Pick<ProcessRecoveryDryRunResponse, 'warnings'>,
    staleAfterMinutes = 15
  ): Promise<EmailLaneStaleSampleRow[]> {
    const status = sql.raw(inspection.statusField)
    const owner = sql.raw(inspection.ownerField)
    const until = sql.raw(inspection.untilField)
    const error = sql.raw(inspection.errorField)
    const staleProcessingInterval = sql`${staleAfterMinutes}::integer * interval '1 minute'`

    return this.executeRows(
      sql`
        select
          id::text,
          tenant_id::text,
          ${status}::text as status_value,
          ${owner}::text as lease_owner,
          ${until} as lease_until,
          updated_at,
          ${error} as last_error_safe
        from email_message
        where deleted_at is null
          and ${status}::text = 'processing'
          and (${until} is null or ${until} < now() - ${staleProcessingInterval})
          and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
        order by ${until} asc nulls first, updated_at asc, ingested_at asc
        limit ${limit}
      `,
      `email_message ${inspection.laneId} stale samples`,
      response
    )
  }

  private async applyStaleEmailLaneRecovery(
    inspection: EmailLaneInspection,
    tenantId: string | null,
    limit: number,
    response: Pick<ProcessRecoveryDryRunResponse, 'warnings'>,
    staleAfterMinutes = 15
  ): Promise<EmailLaneRecoveryRow[]> {
    const status = sql.raw(inspection.statusField)
    const targetStatus = sql.raw(`target.${inspection.statusField}`)
    const owner = sql.raw(inspection.ownerField)
    const until = sql.raw(inspection.untilField)
    const targetUntil = sql.raw(`target.${inspection.untilField}`)
    const nextRetry = sql.raw(inspection.nextRetryField)
    const error = sql.raw(inspection.errorField)
    const staleProcessingInterval = sql`${staleAfterMinutes}::integer * interval '1 minute'`
    const resetStatus =
      inspection.statusField === 'ai_processing_state'
        ? sql`${inspection.resetStatus}::ai_processing_state_enum`
        : sql`${inspection.resetStatus}`

    return this.executeRows(
      sql`
        with candidates as (
          select
            id,
            tenant_id,
            ${status}::text as status_value,
            ${owner}::text as lease_owner,
            ${until} as lease_until,
            updated_at,
            ${error} as last_error_safe
          from email_message
          where deleted_at is null
            and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
            and ${status}::text = 'processing'
            and (${until} is null or ${until} < now() - ${staleProcessingInterval})
          order by ${until} asc nulls first, updated_at asc, ingested_at asc
          limit ${limit}
        )
        update email_message as target
        set
          ${status} = ${resetStatus},
          ${owner} = null,
          ${until} = null,
          ${nextRetry} = null,
          updated_at = now()
        from candidates
        where target.id = candidates.id
          and target.tenant_id = candidates.tenant_id
          and target.deleted_at is null
          and ${targetStatus}::text = 'processing'
          and (${targetUntil} is null or ${targetUntil} < now() - ${staleProcessingInterval})
        returning
          target.id::text,
          target.tenant_id::text,
          candidates.status_value,
          candidates.lease_owner,
          candidates.lease_until,
          target.updated_at,
          candidates.last_error_safe,
          ${targetStatus}::text as recovered_status
      `,
      `email_message ${inspection.laneId} stale lease recovery apply`,
      response
    )
  }

  private buildEmailLeaseRecoveryEvidence(input: {
    inspection: EmailLaneInspection
    tenantId: string | null
    limit: number
    staleAfterMinutes: number
    eligibleCount: number
    summary: EmailLaneStaleSummaryRow | undefined
    rows: Array<EmailLaneStaleSampleRow | EmailLaneRecoveryRow>
    recoveredCount: number
  }): Record<string, unknown> {
    return {
      lane_id: input.inspection.laneId,
      label: input.inspection.label,
      lease_table: 'email_message',
      status_field: input.inspection.statusField,
      reset_status: input.inspection.resetStatus,
      lease_owner_field: input.inspection.ownerField,
      lease_until_field: input.inspection.untilField,
      next_retry_field: input.inspection.nextRetryField,
      stale_after_minutes: input.staleAfterMinutes,
      tenant_id: input.tenantId,
      limit: input.limit,
      total_processing_count: toNumber(input.summary?.total_processing_count),
      stale_processing_count: input.eligibleCount,
      missing_lease_count: toNumber(input.summary?.missing_lease_count),
      expired_lease_count: toNumber(input.summary?.expired_lease_count),
      oldest_stale_at: toIso(input.summary?.oldest_stale_at),
      recovered_count: input.recoveredCount,
      sample: input.rows.map((row) => ({
        id: row.id,
        tenant_id: row.tenant_id,
        status_value: row.status_value,
        recovered_status: 'recovered_status' in row ? row.recovered_status : undefined,
        lease_owner: row.lease_owner,
        lease_until: toIso(row.lease_until),
        updated_at: toIso(row.updated_at),
        last_error_safe: safeMessage(row.last_error_safe),
      })),
    }
  }

  private async readFailedPipelineRuns(
    laneId: string,
    tenantId: string | null | undefined,
    objectId: string | null | undefined,
    response: ProcessRecoveryDryRunResponse
  ): Promise<PipelineFailureRow[]> {
    return this.executeRows(
      sql`
        select id::text, lane::text, tenant_id::text, object_id::text, object_type::text,
          status::text, attempt, last_started_at, last_finished_at,
          last_error_code::text, last_error_message::text
        from ${pipelineRunHotAndArchiveSql()} pipeline_run
        where lane = ${laneId}
          and status::text in ('error', 'failed', 'permanent_error')
          and (${tenantId ?? null}::uuid is null or tenant_id = ${tenantId ?? null}::uuid)
          and (${objectId ?? null}::uuid is null or object_id = ${objectId ?? null}::uuid)
        order by last_started_at desc
        limit 50
      `,
      'pipeline_run failures',
      response
    )
  }
}

export const processRecoveryDryRunService = new ProcessRecoveryDryRunService()
