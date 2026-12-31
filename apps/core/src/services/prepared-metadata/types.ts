import type { ObjectEnrichmentPromptLayer, ObjectRefSourceKind } from '../../config/database'

export type PreparedObjectType =
  | 'task'
  | 'note'
  | 'contact'
  | 'company'
  | 'initiative'
  | 'initiative_goal'
  | 'initiative_deliverable'
  | 'ai_proposal'
  | 'agent_todo'
  | 'calendar_event'
  | 'email_message'
  | 'email_thread'
  | 'asset'
  | string

export interface RegisterObjectRefInput {
  tenantId: string
  workspaceId?: string | null
  objectType: PreparedObjectType
  objectId: string
  sourceKind?: ObjectRefSourceKind
  sourceProvider?: string | null
  sourceExternalId?: string | null
  sourceAccountId?: string | null
  ownerUserId?: string | null
  creatorUserId?: string | null
  activeHatId?: string | null
  sourcePayload: Record<string, unknown>
  visibilityScope?: string
  privacyFlags?: Record<string, unknown>
  noAiUsage?: boolean
}

export interface EnqueueObjectEnrichmentInput {
  tenantId: string
  objectRefId: string
  recipeKey: string
  jobKind?: 'initial' | 'incremental' | 'refresh' | 'backfill' | 'rebuild'
  priority?: number
  runAfter?: Date
  fullEnrichmentEligible?: boolean
  forceRefresh?: boolean
  refreshKey?: string | null
  traceId?: string | null
  parentBrokerRunId?: string | null
}

export interface CreateObjectRefIfMissingResult {
  objectRefId: string
  created: boolean
}

export type PreparedObjectBackfillTenantScope = 'authenticated_tenant' | 'all_tenants'

export interface PreparedObjectBackfillInput {
  dryRun?: boolean
  objectType?: string | null
  limit?: number | null
  tenantId?: string | null
  deterministicOnly?: boolean
  allowAllTenants?: boolean
}

export interface PreparedObjectBackfillObjectTypeSummary {
  object_type: string
  scanned: number
  existing: number
  missing: number
  created_refs: number
  created_deterministic_jobs: number
}

export interface PreparedObjectBackfillResult {
  status: 'ok'
  dry_run: boolean
  deterministic_only: boolean
  tenant_scope: PreparedObjectBackfillTenantScope
  limit: number
  scanned: number
  existing: number
  missing: number
  created_refs: number
  created_deterministic_jobs: number
  by_object_type: PreparedObjectBackfillObjectTypeSummary[]
}

export interface PreparedEmailProjectionRefreshInput {
  dryRun?: boolean
  tenantId?: string | null
  objectType?: 'email_message' | 'email_thread' | 'asset' | string | null
  limit?: number | null
  forceRefresh?: boolean
  refreshKey?: string | null
  execute?: boolean
  allowAllTenants?: boolean
}

export interface PreparedEmailProjectionRefreshObjectTypeSummary {
  object_type: string
  scanned: number
  created_jobs: number
  existing_jobs: number
  completed: number
  pending: number
  failed: number
}

export interface PreparedEmailProjectionRefreshResult {
  status: 'ok'
  dry_run: boolean
  force_refresh: boolean
  refresh_key: string | null
  execute: boolean
  tenant_scope: PreparedObjectBackfillTenantScope
  limit: number
  scanned: number
  created_jobs: number
  existing_jobs: number
  completed: number
  pending: number
  failed: number
  by_object_type: PreparedEmailProjectionRefreshObjectTypeSummary[]
}

export interface PreparedDeterministicProjectionRefreshInput {
  dryRun?: boolean
  tenantId?: string | null
  objectType?: 'task' | 'note' | 'calendar_event' | 'asset' | string | null
  limit?: number | null
  forceRefresh?: boolean
  refreshKey?: string | null
  execute?: boolean
  missingOnly?: boolean
  allowAllTenants?: boolean
}

export interface PreparedDeterministicProjectionRefreshObjectTypeSummary {
  object_type: string
  scanned: number
  missing_projection: number
  created_jobs: number
  existing_jobs: number
  completed: number
  pending: number
  failed: number
}

export interface PreparedDeterministicProjectionRefreshResult {
  status: 'ok'
  dry_run: boolean
  force_refresh: boolean
  refresh_key: string | null
  execute: boolean
  missing_only: boolean
  tenant_scope: PreparedObjectBackfillTenantScope
  limit: number
  scanned: number
  missing_projection: number
  created_jobs: number
  existing_jobs: number
  completed: number
  pending: number
  failed: number
  by_object_type: PreparedDeterministicProjectionRefreshObjectTypeSummary[]
}

export interface ObjectEnrichmentJobSummary {
  id: string
  tenant_id: string
  workspace_id: string | null
  object_ref_id: string
  object_type: string
  object_id: string
  recipe_key: string | null
  prompt_layer: ObjectEnrichmentPromptLayer | null
  input_hash: string
  status: 'completed' | 'failed' | 'skipped'
  skip_reason?: string | null
  error?: string | null
}

export interface ObjectEnrichmentCoverageSummary {
  total_refs: number
  completed_refs: number
  partial_refs: number
  pending_refs: number
  failed_refs: number
  blocked_refs: number
  stale_refs: number
  pending_jobs: number
  failed_jobs: number
  skipped_jobs: number
  stale_metadata: number
  cost_units: number
}

export interface ObjectEnrichmentJobGroup {
  status: string
  skip_reason: string | null
  recipe_key: string | null
  prompt_layer: ObjectEnrichmentPromptLayer | null
  object_type: string
  count: number
  latest_updated_at: Date | string | null
  expected: boolean
}

export interface ObjectEnrichmentCoverageByType {
  object_type: string
  registered_count: number
  current_metadata_count: number
  pending_jobs: number
  skipped_jobs: number
  failed_jobs: number
  stale_count: number
  last_registered_at: Date | string | null
  last_job_at: Date | string | null
}

export interface ObjectLayerHealthCountByType {
  object_type: string
  count: number
}

export interface ObjectLayerHealthSummary {
  missing_metadata_by_type: ObjectLayerHealthCountByType[]
  stale_projection_by_type: ObjectLayerHealthCountByType[]
  failed_jobs_by_type: ObjectLayerHealthCountByType[]
  relation_candidates_by_type: ObjectLayerHealthCountByType[]
  relation_candidate_count: number
  source_quality_warning_count: number
  answerability_warning_count: number
  identity_warning_count: number
  extraction_failure_count: number
}
