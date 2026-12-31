/**
 * Heartbeat Pipeline Run Store
 *
 * One-row-per-logical-operation update semantics for pipeline_run table.
 * Wraps SQL functions for idempotency and retry tracking.
 *
 * Spec: docs/heartbeat-dev-v1/04-executors-idempotency-retries.md
 */

import { sql } from 'kysely'
import { Kysely } from 'kysely'
import type { Database } from '../config/database'
import type { HeartbeatLane } from './types'
import {
  createConnectorIdempotencyKey,
  createSpamScanIdempotencyKey,
  createGateIdempotencyKey,
  createEnrichIdempotencyKey,
  createFeedMaterializeIdempotencyKey,
  createActivityAggregateIdempotencyKey,
  createObjectEnrichIdempotencyKey,
} from './idempotency'
import { pipelineRunAllTable } from './pipelineRunReadSource'

function isUniqueViolation(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const record = error as Record<string, unknown>
  return record.code === '23505' || String(record.message ?? '').includes('duplicate key value')
}

/**
 * Pipeline run row from database.
 */
export interface PipelineRun {
  id: string
  tenant_id: string
  idempotency_key: string
  lane: HeartbeatLane
  object_type: string
  object_id: string
  step_name: string
  step_version: string
  status: 'running' | 'success' | 'error' | 'permanent_error' | 'skipped'
  worker_id: string | null
  created_at: Date
  last_started_at: Date | null
  last_finished_at: Date | null
  updated_at: Date
  attempt: number
  duration_ms: number | null
  last_error_code: string | null
  last_error_message: string | null
  last_error_json: unknown
  metadata: unknown
}

/**
 * Result of claiming a pipeline run.
 */
export interface ClaimResult {
  claimed: boolean
  reason: 'new' | 'retry' | 'already_succeeded'
  run_id: string | null
  attempt: number
}

/**
 * Parameters for claiming a pipeline run.
 */
export interface ClaimParams {
  tenant_id: string
  idempotency_key: string
  lane: HeartbeatLane
  object_type: string
  object_id: string
  step_name: string
  step_version: string
  worker_id: string
  metadata?: Record<string, unknown>
}

/**
 * Error details for marking errors.
 */
export interface ErrorDetails {
  code?: string
  message?: string
  json?: Record<string, unknown>
}

/**
 * Pipeline Run Store.
 *
 * Provides one-row idempotency semantics using SQL functions.
 */
export class PipelineRunStore {
  constructor(private db: Kysely<Database>) {}

  /**
   * Claim a pipeline run with idempotency.
   * - Creates new row if first attempt
   * - Updates existing row for retries
   * - Returns claim rejected if already succeeded
   */
  async claim(params: ClaimParams, contentionRetries = 3): Promise<ClaimResult> {
    let result: {
      rows: Array<{
        result: {
          claimed: boolean
          reason: ClaimResult['reason']
          run_id: string | null
          attempt?: number
        }
      }>
    }

    try {
      result = await sql<{
        result: {
          claimed: boolean
          reason: ClaimResult['reason']
          run_id: string | null
          attempt?: number
        }
      }>`
        SELECT heartbeat_claim_pipeline_run(
          ${params.tenant_id}::uuid,
          ${params.idempotency_key}::text,
          ${params.lane}::text,
          ${params.object_type}::text,
          ${params.object_id}::uuid,
          ${params.step_name}::text,
          ${params.step_version}::text,
          ${params.worker_id}::text,
          ${JSON.stringify(params.metadata ?? {})}::jsonb
        ) as result
        `.execute(this.db)
    } catch (error) {
      if (contentionRetries > 0 && isUniqueViolation(error)) {
        await new Promise((resolve) => setTimeout(resolve, 50))
        return this.claim(params, contentionRetries - 1)
      }
      if (isUniqueViolation(error)) {
        return this.claimExistingAfterContention(params)
      }
      throw error
    }

    const data = result.rows[0]?.result
    if (!data) {
      return { claimed: false, reason: 'already_succeeded', run_id: null, attempt: 0 }
    }

    return {
      claimed: data.claimed,
      reason: data.reason,
      run_id: data.run_id,
      attempt: data.attempt ?? 0,
    }
  }

  private async claimExistingAfterContention(params: ClaimParams): Promise<ClaimResult> {
    const existing = await this.db
      .selectFrom('pipeline_run')
      .select(['id', 'status'])
      .where('tenant_id', '=', params.tenant_id)
      .where('idempotency_key', '=', params.idempotency_key)
      .executeTakeFirst()

    if (!existing) {
      return { claimed: false, reason: 'already_succeeded', run_id: null, attempt: 0 }
    }

    if (existing.status === 'success') {
      return { claimed: false, reason: 'already_succeeded', run_id: null, attempt: 0 }
    }

    const row = await this.db
      .updateTable('pipeline_run')
      .set({
        status: 'running',
        attempt: sql`attempt + 1`,
        worker_id: params.worker_id,
        last_started_at: new Date(),
        last_finished_at: null,
        duration_ms: null,
        last_error_code: null,
        last_error_message: null,
        last_error_json: null,
        metadata: params.metadata ?? {},
        updated_at: new Date(),
      })
      .where('tenant_id', '=', params.tenant_id)
      .where('idempotency_key', '=', params.idempotency_key)
      .where('status', '!=', 'success')
      .returning(['id', 'attempt'])
      .executeTakeFirst()

    return {
      claimed: Boolean(row?.id),
      reason: row?.id ? 'retry' : 'already_succeeded',
      run_id: row?.id ?? null,
      attempt: Number(row?.attempt ?? 0),
    }
  }

  /**
   * Claim a pipeline run for connector fetch lane.
   */
  async claimConnector(params: {
    tenant_id: string
    provider: string
    account_id: string
    worker_id: string
    step_version?: string
    metadata?: Record<string, unknown>
  }): Promise<ClaimResult> {
    const idempotency_key = createConnectorIdempotencyKey({
      tenant_id: params.tenant_id,
      provider: params.provider,
      account_id: params.account_id,
      step_version: params.step_version,
    })

    return this.claim({
      tenant_id: params.tenant_id,
      idempotency_key,
      lane: 'connector.fetch',
      object_type: 'integration_account',
      object_id: params.account_id,
      step_name: 'fetch',
      step_version: params.step_version || 'v1',
      worker_id: params.worker_id,
      metadata: params.metadata,
    })
  }

  /**
   * Claim a pipeline run for spam scan lane.
   */
  async claimSpamScan(params: {
    tenant_id: string
    message_id: string
    worker_id: string
    step_version?: string
    metadata?: Record<string, unknown>
  }): Promise<ClaimResult> {
    const idempotency_key = createSpamScanIdempotencyKey({
      tenant_id: params.tenant_id,
      message_id: params.message_id,
      step_version: params.step_version,
    })

    return this.claim({
      tenant_id: params.tenant_id,
      idempotency_key,
      lane: 'email.spam_scan',
      object_type: 'email_message',
      object_id: params.message_id,
      step_name: 'spam_scan',
      step_version: params.step_version || 'v1',
      worker_id: params.worker_id,
      metadata: params.metadata,
    })
  }

  /**
   * Claim a pipeline run for enrich lane.
   */
  async claimEnrich(params: {
    tenant_id: string
    message_id: string
    worker_id: string
    step_version?: string
    metadata?: Record<string, unknown>
  }): Promise<ClaimResult> {
    const idempotency_key = createEnrichIdempotencyKey({
      tenant_id: params.tenant_id,
      message_id: params.message_id,
      step_version: params.step_version,
    })

    return this.claim({
      tenant_id: params.tenant_id,
      idempotency_key,
      lane: 'email.enrich',
      object_type: 'email_message',
      object_id: params.message_id,
      step_name: 'enrich',
      step_version: params.step_version || 'v1',
      worker_id: params.worker_id,
      metadata: params.metadata,
    })
  }

  /**
   * Claim a pipeline run for deterministic email gate lane.
   */
  async claimGate(params: {
    tenant_id: string
    message_id: string
    worker_id: string
    config_hash: string
    step_version?: string
    metadata?: Record<string, unknown>
  }): Promise<ClaimResult> {
    const idempotency_key = createGateIdempotencyKey({
      tenant_id: params.tenant_id,
      message_id: params.message_id,
      config_hash: params.config_hash,
      step_version: params.step_version,
    })

    return this.claim({
      tenant_id: params.tenant_id,
      idempotency_key,
      lane: 'email.gate',
      object_type: 'email_message',
      object_id: params.message_id,
      step_name: 'gate',
      step_version: params.step_version || 'v1',
      worker_id: params.worker_id,
      metadata: params.metadata,
    })
  }

  /**
   * Claim a pipeline run for feed materialize lane.
   */
  async claimFeedMaterialize(params: {
    tenant_id: string
    message_id: string
    worker_id: string
    step_version?: string
    metadata?: Record<string, unknown>
  }): Promise<ClaimResult> {
    const idempotency_key = createFeedMaterializeIdempotencyKey({
      tenant_id: params.tenant_id,
      message_id: params.message_id,
      step_version: params.step_version,
    })

    return this.claim({
      tenant_id: params.tenant_id,
      idempotency_key,
      lane: 'feed.materialize',
      object_type: 'email_message',
      object_id: params.message_id,
      step_name: 'materialize',
      step_version: params.step_version || 'v1',
      worker_id: params.worker_id,
      metadata: params.metadata,
    })
  }

  /**
   * Claim a pipeline run for activity aggregation lane.
   */
  async claimActivityAggregate(params: {
    tenant_id: string
    workspace_id: string
    run_key: string
    worker_id: string
    step_version?: string
    metadata?: Record<string, unknown>
  }): Promise<ClaimResult> {
    const idempotency_key = createActivityAggregateIdempotencyKey({
      tenant_id: params.tenant_id,
      workspace_id: params.workspace_id,
      run_key: params.run_key,
      step_version: params.step_version,
    })

    return this.claim({
      tenant_id: params.tenant_id,
      idempotency_key,
      lane: 'activity.aggregate',
      object_type: 'workspace',
      object_id: params.workspace_id,
      step_name: 'aggregate',
      step_version: params.step_version || 'v1',
      worker_id: params.worker_id,
      metadata: params.metadata,
    })
  }

  /**
   * Claim a pipeline run for unified object metadata enrichment.
   */
  async claimObjectEnrich(params: {
    tenant_id: string
    object_ref_id: string
    input_hash: string
    worker_id: string
    step_version?: string
    metadata?: Record<string, unknown>
  }): Promise<ClaimResult> {
    const idempotency_key = createObjectEnrichIdempotencyKey({
      tenant_id: params.tenant_id,
      object_ref_id: params.object_ref_id,
      input_hash: params.input_hash,
      step_version: params.step_version,
    })

    return this.claim({
      tenant_id: params.tenant_id,
      idempotency_key,
      lane: 'object.enrich',
      object_type: 'object_ref',
      object_id: params.object_ref_id,
      step_name: 'enrich',
      step_version: params.step_version || 'v1',
      worker_id: params.worker_id,
      metadata: params.metadata,
    })
  }

  /**
   * Mark a pipeline run as successful.
   */
  async markSuccess(runId: string, durationMs?: number): Promise<boolean> {
    const result = await sql<{ heartbeat_mark_pipeline_success: boolean }>`
      SELECT heartbeat_mark_pipeline_success(
        ${runId}::uuid,
        ${durationMs ?? null}::integer
      )
      `.execute(this.db)

    return result.rows[0]?.heartbeat_mark_pipeline_success ?? false
  }

  /**
   * Mark a pipeline run as errored.
   */
  async markError(
    runId: string,
    error?: ErrorDetails,
    options: { next_retry_at?: Date | null; is_permanent?: boolean } = {}
  ): Promise<boolean> {
    const result = await sql<{ heartbeat_mark_pipeline_error: boolean }>`
      SELECT heartbeat_mark_pipeline_error(
        ${runId}::uuid,
        ${error?.code ?? null}::text,
        ${error?.message ?? null}::text,
        ${JSON.stringify(error?.json ?? {})}::jsonb,
        ${options.next_retry_at ?? null}::timestamptz,
        ${options.is_permanent ?? false}::boolean
      )
      `.execute(this.db)

    return result.rows[0]?.heartbeat_mark_pipeline_error ?? false
  }

  /**
   * Get a pipeline run by ID.
   */
  async getById(runId: string): Promise<PipelineRun | null> {
    const row = await this.db
      .selectFrom(pipelineRunAllTable())
      .selectAll()
      .where('id', '=', runId)
      .executeTakeFirst()

    if (!row) {
      return null
    }

    return this.mapRowToPipelineRun(row)
  }

  /**
   * Get pipeline runs by tenant and status.
   */
  async getByTenant(tenantId: string, status?: PipelineRun['status']): Promise<PipelineRun[]> {
    let query = this.db.selectFrom(pipelineRunAllTable()).selectAll().where('tenant_id', '=', tenantId)

    if (status) {
      query = query.where('status', '=', status)
    }

    const rows = await query.orderBy('created_at', 'desc').limit(100).execute()

    return rows.map((row) => this.mapRowToPipelineRun(row))
  }

  /**
   * Get pipeline runs by object.
   */
  async getByObject(objectType: string, objectId: string): Promise<PipelineRun[]> {
    const rows = await this.db
      .selectFrom(pipelineRunAllTable())
      .selectAll()
      .where('object_type', '=', objectType)
      .where('object_id', '=', objectId)
      .orderBy('created_at', 'desc')
      .limit(50)
      .execute()

    return rows.map((row) => this.mapRowToPipelineRun(row))
  }

  /**
   * Get pipeline run by idempotency key.
   */
  async getByIdempotencyKey(tenantId: string, idempotencyKey: string): Promise<PipelineRun | null> {
    const row = await this.db
      .selectFrom(pipelineRunAllTable())
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('idempotency_key', '=', idempotencyKey)
      .executeTakeFirst()

    if (!row) {
      return null
    }

    return this.mapRowToPipelineRun(row)
  }

  /**
   * Map database row to PipelineRun interface.
   */
  private mapRowToPipelineRun(row: Record<string, any>): PipelineRun {
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      idempotency_key: row.idempotency_key,
      lane: row.lane as HeartbeatLane,
      object_type: row.object_type,
      object_id: row.object_id,
      step_name: row.step_name,
      step_version: row.step_version,
      status: row.status as PipelineRun['status'],
      worker_id: row.worker_id,
      created_at: row.created_at,
      last_started_at: row.last_started_at,
      last_finished_at: row.last_finished_at,
      updated_at: row.updated_at,
      attempt: Number(row.attempt ?? 0),
      duration_ms: row.duration_ms,
      last_error_code: row.last_error_code,
      last_error_message: row.last_error_message,
      last_error_json: row.last_error_json,
      metadata: row.metadata,
    }
  }
}

/**
 * Create a pipeline run store instance.
 */
export function createPipelineRunStore(db: Kysely<Database>): PipelineRunStore {
  return new PipelineRunStore(db)
}
