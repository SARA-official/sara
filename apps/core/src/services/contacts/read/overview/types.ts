import type { FastifyRequest } from 'fastify'
import type { MailCoverage } from '../scope/MailCoverage'

export type OverviewQuality = 'complete' | 'partial' | 'unknown'

/** Request-local diagnostic timings. Values are durations in milliseconds only. */
export interface ContactOverviewPhaseTimings {
  auth_ms?: number
  jwt_verify_ms?: number
  tenant_access_ms?: number
  connection_checkout_ms?: number
  contact_scope_ms?: number
  contact_projection_ms?: number
  stored_projection_ms?: number
  cold_enqueue_ms?: number
  projection_total_ms?: number
  proposals_ms?: number
  tasks_ms?: number
  drafts_ms?: number
  work_combined_ms?: number
  assembly_ms?: number
  schema_parse_ms?: number
  reader_total_ms?: number
  event_loop_active_ms?: number
  event_loop_idle_ms?: number
  process_window_cpu_ms?: number
}

export interface ContactOverviewScope {
  readonly tenantId: string
  readonly principalId: string
  readonly contactId: string
  readonly accountIds: readonly string[]
  readonly permissionRevision: string
  readonly sourceWatermark: string | null
  readonly sourceCoverage: OverviewQuality
  /** The period the principal's mailboxes are complete for (decision D2); absent in older stubs. */
  readonly mailCoverage?: MailCoverage
}

export interface OverviewSourceState {
  readonly source: string
  readonly quality: OverviewQuality
  readonly reasonCodes: readonly string[]
  readonly generatedAt: string | null
  readonly sourceWatermark: string | null
  readonly projectionVersion: string | null
}

export interface OverviewSource<T> extends OverviewSourceState {
  readonly data: T | null
}

export interface OverviewReadContext {
  readonly request: FastifyRequest
  readonly scope: ContactOverviewScope
  readonly serverNow: string
}
