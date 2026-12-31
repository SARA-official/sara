import { z } from 'zod'
import { DEFAULT_AGENT_RUNTIME_ABANDON_AFTER_MINUTES } from '../config/agentRuntimeLiveness'
import { DEFAULT_REQUEST_STATEMENT_WARN_THRESHOLD } from '../config/db-statement-counter'
import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import {
  env,
  heartbeatLaneGateValues,
  preparedAdvanceWorkLaneGateValues,
  workerQueueGateValues,
  type HeartbeatLaneGateValue,
  type PreparedAdvanceWorkLaneGateValue,
  type WorkerQueueGateValue,
} from '../config/env'
import {
  DEFAULT_EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS,
  DEFAULT_EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS,
} from '../config/searchTimeouts'
import {
  DEFAULT_AI_EMPLOYEE_CHAT_JOB_HARD_MS,
  DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS,
  DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS,
  DEFAULT_AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS,
  DEFAULT_AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS,
} from '../config/chatRuntimeLimits'
import { PlatformControlSettingsService } from '../settings/PlatformControlSettingsService'
import { INTEGRATION_SYNC_SILENCE_DEFAULT_MINUTES } from './IntegrationProductSyncHealth'
import {
  getPreparationConcurrencyDefaults,
  preparationConcurrencySettingKeys,
  type PreparationConcurrencySettingKey,
} from './prepared-work/PreparationLaneRegistry'

export const WORKER_RUNTIME_SETTINGS_KEY = 'worker_runtime'

export const workerRuntimeSettingKeys = [
  'SARA_WORKER_ENABLED_QUEUES',
  'WORKER_DATABASE_QUERY_LOG_ENABLED',
  'DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD',
  'HEARTBEAT_ENABLED',
  'HEARTBEAT_ENABLED_LANES',
  'HEARTBEAT_INTERVAL_SECONDS',
  'HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS',
  'PROCESS_OVERVIEW_REFRESH_INTERVAL_MS',
  'HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS',
  'HEARTBEAT_LEASE_SECONDS',
  'HEARTBEAT_BATCH_CONNECTOR',
  'HEARTBEAT_BATCH_SPAM',
  'HEARTBEAT_BATCH_GATE',
  'HEARTBEAT_BATCH_ENRICH',
  'HEARTBEAT_BATCH_FEED',
  'HEARTBEAT_SPAM_WORKER_CONCURRENCY',
  'HEARTBEAT_FEED_WORKER_CONCURRENCY',
  'HEARTBEAT_TENANT_ALLOWLIST',
  'HEARTBEAT_ALLOW_ALL_TENANTS',
  'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST',
  'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS',
  'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES',
  'PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT',
  'PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL',
  'PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT',
  'PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL',

  'HEARTBEAT_ASSET_EXTRACT_ENABLED',
  'HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE',
  'HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE',
  'HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED',
  'HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS',
  'HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE',
  'HEARTBEAT_OBJECT_ENRICH_ENABLED',
  'HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE',
  'HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS',
  'MEMORY_FIREWALL_ENABLED',
  'HEARTBEAT_MEMORY_FIREWALL_ENABLED',
  'HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE',
  'HEARTBEAT_MAX_ATTEMPTS',
  'PREPARED_WORK_MAX_AGE_DAYS',
  'DAM_JOB_RUNNER_ENABLED',
  'DAM_JOB_RUNNER_INTERVAL_MS',
  'DAM_JOB_RUNNER_BATCH_SIZE',
  'AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS',
  'AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS',
  'AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS',
  'AI_EMPLOYEE_CHAT_JOB_HARD_MS',
  'AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS',
  'EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS',
  'EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS',
  'MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS',
  'MICROSOFT_GRAPH_INTERACTIVE_ATTEMPT_TIMEOUT_MS',
  'CONNECTOR_TRANSIENT_RETRY_CAP_MS',
  'COMPANION_STALE_TOPIC_NOTICE_MIN_MS',
  'COMPANION_CONTEXT_MAIL_CHARS',
  'COMPANION_CONTEXT_FIELD_CHARS',
  'COMPANION_CONTEXT_LIST_ENTRIES',
  'COMPANION_CONTEXT_TOTAL_CHARS',
  'INTEGRATION_SYNC_SILENCE_THRESHOLD_MINUTES',
  'WORKPLANNER_NODE_STALL_TIMEOUT_MS',
  'AGENT_RUNTIME_ABANDON_AFTER_MINUTES',
  'BELL_CONFIRM_PROVIDER_MINUTES',
  'BELL_CONFIRM_INTEGRATION_MINUTES',
  'BELL_CONFIRM_PIPELINE_MINUTES',
  'EMAIL_TRIAGE_AI_STEP_ENABLED',
  'TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST',
  'TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS',
] as const

export type WorkerRuntimeSettingKey = (typeof workerRuntimeSettingKeys)[number]
export type WorkerRuntimeSettingSource = 'override' | 'env' | 'default'
export type WorkerRuntimeRestartTarget = 'worker' | 'core' | 'core_and_worker'
export type WorkerRuntimeSettingValue = boolean | number | string[]
export type WorkerRuntimeOverrides = Partial<
  Record<WorkerRuntimeSettingKey, WorkerRuntimeSettingValue>
>
export type WorkerRuntimePatch = Partial<
  Record<WorkerRuntimeSettingKey, WorkerRuntimeSettingValue | null>
>

export interface WorkerRuntimeEffectiveSettings {
  SARA_WORKER_ENABLED_QUEUES: WorkerQueueGateValue[]
  WORKER_DATABASE_QUERY_LOG_ENABLED: boolean
  DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD: number
  HEARTBEAT_ENABLED: boolean
  HEARTBEAT_ENABLED_LANES: HeartbeatLaneGateValue[]
  HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS: number
  HEARTBEAT_INTERVAL_SECONDS: number
  PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: number
  HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS: number
  HEARTBEAT_LEASE_SECONDS: number
  HEARTBEAT_BATCH_CONNECTOR: number
  HEARTBEAT_BATCH_SPAM: number
  HEARTBEAT_BATCH_GATE: number
  HEARTBEAT_BATCH_ENRICH: number
  HEARTBEAT_BATCH_FEED: number
  HEARTBEAT_SPAM_WORKER_CONCURRENCY: number
  HEARTBEAT_FEED_WORKER_CONCURRENCY: number
  HEARTBEAT_TENANT_ALLOWLIST: string[]
  HEARTBEAT_ALLOW_ALL_TENANTS: boolean
  HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: string[]
  HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: boolean
  HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: PreparedAdvanceWorkLaneGateValue[]
  PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT: number
  PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL: number
  PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT: number
  PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL: number

  HEARTBEAT_ASSET_EXTRACT_ENABLED: boolean
  HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE: number
  HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE: number
  HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: boolean
  HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS: number
  HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE: number
  HEARTBEAT_OBJECT_ENRICH_ENABLED: boolean
  HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE: number
  HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS: number
  MEMORY_FIREWALL_ENABLED: boolean
  HEARTBEAT_MEMORY_FIREWALL_ENABLED: boolean
  HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE: number
  HEARTBEAT_MAX_ATTEMPTS: number
  PREPARED_WORK_MAX_AGE_DAYS: number
  DAM_JOB_RUNNER_ENABLED: boolean
  DAM_JOB_RUNNER_INTERVAL_MS: number
  DAM_JOB_RUNNER_BATCH_SIZE: number
  AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS: number
  AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS: number
  AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS: number
  AI_EMPLOYEE_CHAT_JOB_HARD_MS: number
  AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS: number
  EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: number
  AGENT_RUNTIME_ABANDON_AFTER_MINUTES: number
  WORKPLANNER_NODE_STALL_TIMEOUT_MS: number
  BELL_CONFIRM_PROVIDER_MINUTES: number
  BELL_CONFIRM_INTEGRATION_MINUTES: number
  BELL_CONFIRM_PIPELINE_MINUTES: number
  EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: number
  MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS: number
  MICROSOFT_GRAPH_INTERACTIVE_ATTEMPT_TIMEOUT_MS: number
  CONNECTOR_TRANSIENT_RETRY_CAP_MS: number
  COMPANION_STALE_TOPIC_NOTICE_MIN_MS: number
  COMPANION_CONTEXT_MAIL_CHARS: number
  COMPANION_CONTEXT_FIELD_CHARS: number
  COMPANION_CONTEXT_LIST_ENTRIES: number
  COMPANION_CONTEXT_TOTAL_CHARS: number
  INTEGRATION_SYNC_SILENCE_THRESHOLD_MINUTES: number
  EMAIL_TRIAGE_AI_STEP_ENABLED: boolean
  TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST: string[]
  TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS: boolean
}

export interface WorkerRuntimeFieldDefinition {
  key: WorkerRuntimeSettingKey
  label: string
  category: 'worker' | 'heartbeat' | 'heavy_lanes' | 'dam' | 'chat_runtime' | 'chat_search'
  type: 'boolean' | 'number' | 'string_array'
  restart_target: WorkerRuntimeRestartTarget
  min?: number
  max?: number
  options?: string[]
}

export interface WorkerRuntimeFieldState extends WorkerRuntimeFieldDefinition {
  source: WorkerRuntimeSettingSource
  effective_value: WorkerRuntimeSettingValue
  override_value: WorkerRuntimeSettingValue | null
  env_value: WorkerRuntimeSettingValue | null
  default_value: WorkerRuntimeSettingValue
}

export interface WorkerRuntimeInstanceState {
  process_name: string | null
  status: string | null
  started_at: string | null
  last_seen_at: string | null
  restart_required: boolean
  runtime_environment: 'production' | 'dev' | 'demo' | null
  release_sha: string | null
  worker_process_role: 'main' | 'dev' | 'demo' | null
  worker_release_channel: 'main' | 'dev' | 'demo' | null
  worker_compatibility_mode: 'disabled' | 'legacy_global_app_jobs' | null
  queues: string[]
}

type WorkerRuntimeObservedInstanceState = Omit<
  WorkerRuntimeInstanceState,
  | 'restart_required'
  | 'runtime_environment'
  | 'release_sha'
  | 'worker_process_role'
  | 'worker_release_channel'
  | 'worker_compatibility_mode'
  | 'queues'
> & {
  heartbeat_enabled?: boolean | null
  queues?: string[] | null
  config?: Record<string, unknown> | null
}

export type WorkerRuntimePressureWarningSeverity = 'info' | 'warning' | 'critical'

export interface WorkerRuntimePressureWarning {
  code: string
  severity: WorkerRuntimePressureWarningSeverity
  message: string
  settings: WorkerRuntimeSettingKey[]
}

export type WorkerRuntimeStateWarningSeverity = WorkerRuntimePressureWarningSeverity

export interface WorkerRuntimeStateWarning {
  code: string
  severity: WorkerRuntimeStateWarningSeverity
  message: string
  settings: WorkerRuntimeSettingKey[]
}

export interface WorkerRuntimeSettingsState {
  key: typeof WORKER_RUNTIME_SETTINGS_KEY
  version: 1
  revision: number
  settings: WorkerRuntimeOverrides
  limited_safe_profile_label: string
  limited_safe_profile: WorkerRuntimeOverrides
  effective_settings: WorkerRuntimeEffectiveSettings
  effective_env: Partial<Record<WorkerRuntimeSettingKey, string>>
  fields: WorkerRuntimeFieldState[]
  pressure_warnings: WorkerRuntimePressureWarning[]
  runtime_warnings: WorkerRuntimeStateWarning[]
  updated_at: string | null
  runtime: {
    worker: WorkerRuntimeInstanceState | null
    core: WorkerRuntimeInstanceState | null
  }
}

const workerQueueSchema = z.array(z.enum(workerQueueGateValues)).min(1)
const heartbeatLaneSchema = z.array(z.enum(heartbeatLaneGateValues)).min(1)
const tenantAllowlistSchema = z.array(z.string().trim().min(1)).max(100)
const preparedAdvanceWorkLaneSchema = z.array(z.enum(preparedAdvanceWorkLaneGateValues)).min(1)
const positiveBooleanSchema = z.boolean()
const intSchema = (min: number, max: number) => z.number().int().min(min).max(max)
const intMinSchema = (min: number) => z.number().int().min(min)

const storedOverrideSchema = z
  .object({
    SARA_WORKER_ENABLED_QUEUES: workerQueueSchema.optional(),
    WORKER_DATABASE_QUERY_LOG_ENABLED: positiveBooleanSchema.optional(),
    DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD: intSchema(0, Number.MAX_SAFE_INTEGER).optional(),
    HEARTBEAT_ENABLED: positiveBooleanSchema.optional(),
    HEARTBEAT_ENABLED_LANES: heartbeatLaneSchema.optional(),
    HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS: intSchema(60, 86400).optional(),
    HEARTBEAT_INTERVAL_SECONDS: intSchema(60, 300).optional(),
    PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: intSchema(30_000, 240_000).optional(),
    HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS: intSchema(60, 3600).optional(),
    HEARTBEAT_LEASE_SECONDS: intMinSchema(10).optional(),
    HEARTBEAT_BATCH_CONNECTOR: intSchema(1, 1000).optional(),
    HEARTBEAT_BATCH_SPAM: intSchema(1, 1000).optional(),
    HEARTBEAT_BATCH_GATE: intSchema(1, 1000).optional(),
    HEARTBEAT_BATCH_ENRICH: intSchema(1, 1000).optional(),
    HEARTBEAT_BATCH_FEED: intSchema(1, 1000).optional(),
    HEARTBEAT_SPAM_WORKER_CONCURRENCY: intSchema(1, 64).optional(),
    HEARTBEAT_FEED_WORKER_CONCURRENCY: intSchema(1, 16).optional(),
    HEARTBEAT_TENANT_ALLOWLIST: tenantAllowlistSchema.optional(),
    HEARTBEAT_ALLOW_ALL_TENANTS: positiveBooleanSchema.optional(),
    HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: tenantAllowlistSchema.optional(),
    HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: positiveBooleanSchema.optional(),
    HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: preparedAdvanceWorkLaneSchema.optional(),
    PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT: intMinSchema(1).optional(),
    PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL: intMinSchema(1).optional(),
    PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT: intMinSchema(1).optional(),
    PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL: intMinSchema(1).optional(),

    HEARTBEAT_ASSET_EXTRACT_ENABLED: positiveBooleanSchema.optional(),
    HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE: intSchema(1, 1000).optional(),
    HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE: intSchema(0, 50).optional(),
    HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: positiveBooleanSchema.optional(),
    HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS: intSchema(60, 3600).optional(),
    HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE: intSchema(1, 1000).optional(),
    HEARTBEAT_OBJECT_ENRICH_ENABLED: positiveBooleanSchema.optional(),
    HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE: intSchema(1, 1000).optional(),
    HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS: intSchema(1, 20).optional(),
    MEMORY_FIREWALL_ENABLED: positiveBooleanSchema.optional(),
    HEARTBEAT_MEMORY_FIREWALL_ENABLED: positiveBooleanSchema.optional(),
    HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE: intSchema(1, 500).optional(),
    HEARTBEAT_MAX_ATTEMPTS: intSchema(1, 20).optional(),
    PREPARED_WORK_MAX_AGE_DAYS: intSchema(1, 365).optional(),
    DAM_JOB_RUNNER_ENABLED: positiveBooleanSchema.optional(),
    DAM_JOB_RUNNER_INTERVAL_MS: intSchema(1000, 3_600_000).optional(),
    DAM_JOB_RUNNER_BATCH_SIZE: intSchema(1, 1000).optional(),
    // Historical compatibility only: preserve saved JSON without activating the retired knob.
    AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: intSchema(5_000, 3_600_000).optional(),
    AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS: intSchema(5_000, 3_600_000).optional(),
    AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS: intSchema(5_000, 3_600_000).optional(),
    AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS: intSchema(5_000, 3_600_000).optional(),
    AI_EMPLOYEE_CHAT_JOB_HARD_MS: intSchema(5_000, 3_600_000).optional(),
    AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS: intSchema(5_000, 3_600_000).optional(),
    EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: intSchema(5_000, 120_000).optional(),
    AGENT_RUNTIME_ABANDON_AFTER_MINUTES: z.number().int().positive().max(2_147_483_647).optional(),
    WORKPLANNER_NODE_STALL_TIMEOUT_MS: intSchema(60_000, 21_600_000).optional(),
    BELL_CONFIRM_PROVIDER_MINUTES: intSchema(0, 1440).optional(),
    BELL_CONFIRM_INTEGRATION_MINUTES: intSchema(0, 1440).optional(),
    BELL_CONFIRM_PIPELINE_MINUTES: intSchema(0, 1440).optional(),
    EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: intSchema(5_000, 120_000).optional(),
    MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS: intSchema(5_000, 120_000).optional(),
    MICROSOFT_GRAPH_INTERACTIVE_ATTEMPT_TIMEOUT_MS: intSchema(1_000, 30_000).optional(),
    CONNECTOR_TRANSIENT_RETRY_CAP_MS: intSchema(60_000, 3_600_000).optional(),
    COMPANION_STALE_TOPIC_NOTICE_MIN_MS: intSchema(60_000, 2_592_000_000).optional(),
    COMPANION_CONTEXT_MAIL_CHARS: intSchema(2_000, 200_000).optional(),
    COMPANION_CONTEXT_FIELD_CHARS: intSchema(200, 20_000).optional(),
    COMPANION_CONTEXT_LIST_ENTRIES: intSchema(5, 500).optional(),
    COMPANION_CONTEXT_TOTAL_CHARS: intSchema(1_000, 60_000).optional(),
    INTEGRATION_SYNC_SILENCE_THRESHOLD_MINUTES: intSchema(1, 10_080).optional(),
    EMAIL_TRIAGE_AI_STEP_ENABLED: positiveBooleanSchema.optional(),
    TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST: tenantAllowlistSchema.optional(),
    TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS: positiveBooleanSchema.optional(),
  })
  .strict()

export const workerRuntimePatchSchema = z
  .object({
    SARA_WORKER_ENABLED_QUEUES: workerQueueSchema.nullable().optional(),
    WORKER_DATABASE_QUERY_LOG_ENABLED: positiveBooleanSchema.nullable().optional(),
    DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD: intSchema(0, Number.MAX_SAFE_INTEGER).nullable().optional(),
    HEARTBEAT_ENABLED: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_ENABLED_LANES: heartbeatLaneSchema.nullable().optional(),
    HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS: intSchema(60, 86400).nullable().optional(),
    HEARTBEAT_INTERVAL_SECONDS: intSchema(60, 300).nullable().optional(),
    PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: intSchema(30_000, 240_000).nullable().optional(),
    HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS: intSchema(60, 3600).nullable().optional(),
    HEARTBEAT_LEASE_SECONDS: intMinSchema(10).nullable().optional(),
    HEARTBEAT_BATCH_CONNECTOR: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_BATCH_SPAM: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_BATCH_GATE: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_BATCH_ENRICH: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_BATCH_FEED: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_SPAM_WORKER_CONCURRENCY: intSchema(1, 64).nullable().optional(),
    HEARTBEAT_FEED_WORKER_CONCURRENCY: intSchema(1, 16).nullable().optional(),
    HEARTBEAT_TENANT_ALLOWLIST: tenantAllowlistSchema.nullable().optional(),
    HEARTBEAT_ALLOW_ALL_TENANTS: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: tenantAllowlistSchema.nullable().optional(),
    HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: preparedAdvanceWorkLaneSchema.nullable().optional(),
    PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT: intMinSchema(1).nullable().optional(),
    PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL: intMinSchema(1).nullable().optional(),
    PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT: intMinSchema(1).nullable().optional(),
    PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL: intMinSchema(1).nullable().optional(),

    HEARTBEAT_ASSET_EXTRACT_ENABLED: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE: intSchema(0, 50).nullable().optional(),
    HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS: intSchema(60, 3600).nullable().optional(),
    HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_OBJECT_ENRICH_ENABLED: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE: intSchema(1, 1000).nullable().optional(),
    HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS: intSchema(1, 20).nullable().optional(),
    MEMORY_FIREWALL_ENABLED: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_MEMORY_FIREWALL_ENABLED: positiveBooleanSchema.nullable().optional(),
    HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE: intSchema(1, 500).nullable().optional(),
    HEARTBEAT_MAX_ATTEMPTS: intSchema(1, 20).nullable().optional(),
    PREPARED_WORK_MAX_AGE_DAYS: intSchema(1, 365).nullable().optional(),
    DAM_JOB_RUNNER_ENABLED: positiveBooleanSchema.nullable().optional(),
    DAM_JOB_RUNNER_INTERVAL_MS: intSchema(1000, 3_600_000).nullable().optional(),
    DAM_JOB_RUNNER_BATCH_SIZE: intSchema(1, 1000).nullable().optional(),
    // Already-open clients may submit this retired field. The active-key update loop ignores it,
    // including null, so neither a stale edit nor a reset changes the historical saved value.
    AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: intSchema(5_000, 3_600_000).nullable().optional(),
    AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS: intSchema(5_000, 3_600_000).nullable().optional(),
    AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS: intSchema(5_000, 3_600_000).nullable().optional(),
    AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS: intSchema(5_000, 3_600_000).nullable().optional(),
    AI_EMPLOYEE_CHAT_JOB_HARD_MS: intSchema(5_000, 3_600_000).nullable().optional(),
    AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS: intSchema(5_000, 3_600_000).nullable().optional(),
    EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: intSchema(5_000, 120_000).nullable().optional(),
    AGENT_RUNTIME_ABANDON_AFTER_MINUTES: z.number().int().positive().max(2_147_483_647).nullable().optional(),
    WORKPLANNER_NODE_STALL_TIMEOUT_MS: intSchema(60_000, 21_600_000).nullable().optional(),
    BELL_CONFIRM_PROVIDER_MINUTES: intSchema(0, 1440).nullable().optional(),
    BELL_CONFIRM_INTEGRATION_MINUTES: intSchema(0, 1440).nullable().optional(),
    BELL_CONFIRM_PIPELINE_MINUTES: intSchema(0, 1440).nullable().optional(),
    EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: intSchema(5_000, 120_000).nullable().optional(),
    MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS: intSchema(5_000, 120_000).nullable().optional(),
    MICROSOFT_GRAPH_INTERACTIVE_ATTEMPT_TIMEOUT_MS: intSchema(1_000, 30_000).nullable().optional(),
    CONNECTOR_TRANSIENT_RETRY_CAP_MS: intSchema(60_000, 3_600_000).nullable().optional(),
    COMPANION_STALE_TOPIC_NOTICE_MIN_MS: intSchema(60_000, 2_592_000_000).nullable().optional(),
    COMPANION_CONTEXT_MAIL_CHARS: intSchema(2_000, 200_000).nullable().optional(),
    COMPANION_CONTEXT_FIELD_CHARS: intSchema(200, 20_000).nullable().optional(),
    COMPANION_CONTEXT_LIST_ENTRIES: intSchema(5, 500).nullable().optional(),
    COMPANION_CONTEXT_TOTAL_CHARS: intSchema(1_000, 60_000).nullable().optional(),
    INTEGRATION_SYNC_SILENCE_THRESHOLD_MINUTES: intSchema(1, 10_080).nullable().optional(),
    EMAIL_TRIAGE_AI_STEP_ENABLED: positiveBooleanSchema.nullable().optional(),
    TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST: tenantAllowlistSchema.nullable().optional(),
    TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS: positiveBooleanSchema.nullable().optional(),
  })
  .strict()

const fieldDefinitions: WorkerRuntimeFieldDefinition[] = [
  {
    key: 'SARA_WORKER_ENABLED_QUEUES',
    label: 'Worker queues',
    category: 'worker',
    type: 'string_array',
    restart_target: 'worker',
    options: [...workerQueueGateValues],
  },
  {
    key: 'WORKER_DATABASE_QUERY_LOG_ENABLED',
    label: 'Datenbank-Abfrageprotokoll (Core + Worker, außer Produktion)',
    category: 'worker',
    type: 'boolean',
    restart_target: 'core_and_worker',
  },
  {
    key: 'DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD',
    label: 'SQL-Aufrufe je Anfrage: Warnschwelle',
    category: 'worker',
    type: 'number',
    restart_target: 'core',
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  },
  {
    key: 'HEARTBEAT_ENABLED',
    label: 'Heartbeat enabled',
    category: 'heartbeat',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_ENABLED_LANES',
    label: 'Heartbeat lanes',
    category: 'heartbeat',
    type: 'string_array',
    restart_target: 'worker',
    options: [...heartbeatLaneGateValues],
  },
  {
    key: 'HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS',
    label: 'Task safety sweep interval (seconds)',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 60,
    max: 86400,
  },
  {
    key: 'HEARTBEAT_INTERVAL_SECONDS',
    label: 'Heartbeat interval',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 60,
    max: 300,
  },
  {
    key: 'PROCESS_OVERVIEW_REFRESH_INTERVAL_MS',
    label: 'Processes saved overview refresh interval (ms)',
    category: 'worker',
    type: 'number',
    restart_target: 'worker',
    min: 30_000,
    max: 240_000,
  },
  {
    key: 'HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS',
    label: 'IMAP connector interval',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 60,
    max: 3600,
  },
  {
    key: 'HEARTBEAT_LEASE_SECONDS',
    label: 'Lease seconds',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 10,
  },
  {
    key: 'HEARTBEAT_BATCH_CONNECTOR',
    label: 'Connector batch',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_BATCH_SPAM',
    label: 'Spam batch',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_BATCH_GATE',
    label: 'Gate batch',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_BATCH_ENRICH',
    label: 'Enrich batch',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_BATCH_FEED',
    label: 'Feed batch',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_SPAM_WORKER_CONCURRENCY',
    label: 'Spam concurrency',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 64,
  },
  {
    key: 'HEARTBEAT_FEED_WORKER_CONCURRENCY',
    label: 'Feed concurrency',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 16,
  },
  {
    key: 'HEARTBEAT_TENANT_ALLOWLIST',
    label: 'Tenant allowlist',
    category: 'heartbeat',
    type: 'string_array',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_ALLOW_ALL_TENANTS',
    label: 'Allow all tenants',
    category: 'heartbeat',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST',
    label: 'Prepared work tenant allowlist',
    category: 'heavy_lanes',
    type: 'string_array',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS',
    label: 'Prepared work allow all tenants',
    category: 'heavy_lanes',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES',
    label: 'Prepared advance work lanes',
    category: 'heavy_lanes',
    type: 'string_array',
    restart_target: 'worker',
    options: [...preparedAdvanceWorkLaneGateValues],
  },
  {
    key: 'PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT',
    label: 'Metadaten/CPU: je Arbeitsart und Mandant',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
  },
  {
    key: 'PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL',
    label: 'Metadaten/CPU: je Arbeitsart gesamt',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
  },
  {
    key: 'PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT',
    label: 'Modell-/Providerarbeit: je Arbeitsart und Mandant',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
  },
  {
    key: 'PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL',
    label: 'Modell-/Providerarbeit: je Arbeitsart gesamt',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
  },
  {
    key: 'HEARTBEAT_ASSET_EXTRACT_ENABLED',
    label: 'Asset extract lane',
    category: 'heavy_lanes',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE',
    label: 'Asset extract batch',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE',
    label: 'OCR batch',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 0,
    max: 50,
  },
  {
    key: 'HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED',
    label: 'Activity aggregate lane',
    category: 'heavy_lanes',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS',
    label: 'Activity aggregate interval',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 60,
    max: 3600,
  },
  {
    key: 'HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE',
    label: 'Activity aggregate batch',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_OBJECT_ENRICH_ENABLED',
    label: 'Object enrich lane',
    category: 'heavy_lanes',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'EMAIL_TRIAGE_AI_STEP_ENABLED',
    label: 'Email triage AI step (external LLM)',
    category: 'heavy_lanes',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE',
    label: 'Object enrich batch',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 1000,
  },
  {
    key: 'HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS',
    label: 'Object enrich max attempts',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 20,
  },
  {
    key: 'MEMORY_FIREWALL_ENABLED',
    label: 'Memory Firewall agent capability',
    category: 'heavy_lanes',
    type: 'boolean',
    restart_target: 'core',
  },
  {
    key: 'HEARTBEAT_MEMORY_FIREWALL_ENABLED',
    label: 'Memory Firewall lane',
    category: 'heavy_lanes',
    type: 'boolean',
    restart_target: 'worker',
  },
  {
    key: 'HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE',
    label: 'Memory Firewall batch',
    category: 'heavy_lanes',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 500,
  },
  {
    key: 'PREPARED_WORK_MAX_AGE_DAYS',
    label: 'Prepared work maximum age (days)',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 365,
  },
  {
    key: 'HEARTBEAT_MAX_ATTEMPTS',
    label: 'Heartbeat max attempts',
    category: 'heartbeat',
    type: 'number',
    restart_target: 'worker',
    min: 1,
    max: 20,
  },
  {
    key: 'DAM_JOB_RUNNER_ENABLED',
    label: 'DAM runner enabled',
    category: 'dam',
    type: 'boolean',
    restart_target: 'core',
  },
  {
    key: 'DAM_JOB_RUNNER_INTERVAL_MS',
    label: 'DAM runner interval',
    category: 'dam',
    type: 'number',
    restart_target: 'core',
    min: 1000,
    max: 3_600_000,
  },
  {
    key: 'DAM_JOB_RUNNER_BATCH_SIZE',
    label: 'DAM runner batch',
    category: 'dam',
    type: 'number',
    restart_target: 'core',
    min: 1,
    max: 1000,
  },
  {
    key: 'AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS',
    label: 'Chat progress heartbeat',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'worker',
    min: 5_000,
    max: 3_600_000,
  },
  {
    key: 'AGENT_RUNTIME_ABANDON_AFTER_MINUTES',
    label: 'Agent run/session inactivity before abandonment (minutes; live leases and heartbeats are protected)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 1,
    max: 2_147_483_647,
  },
  {
    key: 'WORKPLANNER_NODE_STALL_TIMEOUT_MS',
    label: 'Research inactivity window (ms; active research has no lifetime cap)',
    category: 'worker',
    type: 'number',
    restart_target: 'worker',
    min: 60_000,
    max: 21_600_000,
  },
  {
    key: 'BELL_CONFIRM_PROVIDER_MINUTES',
    label: 'Bell wait: provider outage (minutes; 0 = no wait; billing/quota/credentials always immediate)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 0,
    max: 1440,
  },
  {
    key: 'BELL_CONFIRM_INTEGRATION_MINUTES',
    label: 'Bell wait: account sync error (minutes; 0 = no wait; reconnect/stopped always immediate)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 0,
    max: 1440,
  },
  {
    key: 'BELL_CONFIRM_PIPELINE_MINUTES',
    label: 'Bell wait: process finding queue/pipeline/failures/mail silence (minutes; 0 = no wait)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 0,
    max: 1440,
  },
  {
    key: 'AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS',
    label: 'Chat no-progress warning',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'worker',
    min: 5_000,
    max: 3_600_000,
  },
  {
    key: 'AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS',
    label: 'Chat stale-progress abort',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'worker',
    min: 5_000,
    max: 3_600_000,
  },
  {
    key: 'AI_EMPLOYEE_CHAT_JOB_HARD_MS',
    label: 'Chat job hard limit',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'worker',
    min: 5_000,
    max: 3_600_000,
  },
  {
    key: 'AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS',
    label: 'Chat queue wait limit',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'worker',
    min: 5_000,
    max: 3_600_000,
  },
  {
    key: 'EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS',
    label: 'Email message search timeout',
    category: 'chat_search',
    type: 'number',
    restart_target: 'core',
    min: 5_000,
    max: 120_000,
  },
  {
    key: 'EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS',
    label: 'Evidence research search timeout',
    category: 'chat_search',
    type: 'number',
    restart_target: 'core',
    min: 5_000,
    max: 120_000,
  },
  {
    key: 'MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS',
    label: 'Microsoft background sync: per-attempt Graph read deadline (ms; existing two retries)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 5_000,
    max: 120_000,
  },
  {
    key: 'MICROSOFT_GRAPH_INTERACTIVE_ATTEMPT_TIMEOUT_MS',
    label: 'Microsoft interactive reads: per-attempt Graph deadline (ms; mutation deadlines unchanged)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 1_000,
    max: 30_000,
  },
  {
    key: 'CONNECTOR_TRANSIENT_RETRY_CAP_MS',
    label: 'Connector sync: longest wait between retries while a provider is down (ms; waits double from 60 s up to this cap; first success resets)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 60_000,
    max: 3_600_000,
  },
  {
    key: 'COMPANION_STALE_TOPIC_NOTICE_MIN_MS',
    label: 'Companion: pause after which the model is told the previous interaction was that long ago (ms; default 1 h)',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'core',
    min: 60_000,
    max: 2_592_000_000,
  },
  {
    key: 'COMPANION_CONTEXT_MAIL_CHARS',
    label: 'Companion page context: max characters of an open mail shown to SARA (default 16 000; longer mails are cut with a visible notice)',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'core',
    min: 2_000,
    max: 200_000,
  },
  {
    key: 'COMPANION_CONTEXT_FIELD_CHARS',
    label: 'Companion page context: max characters per field of an open contact/company/task/event shown to SARA',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'core',
    min: 200,
    max: 20_000,
  },
  {
    key: 'COMPANION_CONTEXT_LIST_ENTRIES',
    label: 'Companion page context: max list entries per field (e.g. attendees) shown to SARA',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'core',
    min: 5,
    max: 500,
  },
  {
    key: 'COMPANION_CONTEXT_TOTAL_CHARS',
    label: 'Companion page context: max total characters of an open contact/company/task/event shown to SARA',
    category: 'chat_runtime',
    type: 'number',
    restart_target: 'core',
    min: 1_000,
    max: 60_000,
  },
  {
    key: 'INTEGRATION_SYNC_SILENCE_THRESHOLD_MINUTES',
    label: 'Integration sync: alert after this many minutes without product success (all hours)',
    category: 'worker',
    type: 'number',
    restart_target: 'core_and_worker',
    min: 1,
    max: 10_080,
  },
  // Rollout gate `task_sessions_canonical_loop` (P03). Default-denied per tenant.
  // REMOVAL CONDITION: remove after gate G3 passes on all dev-preview tenants + 1 week quiet.
  {
    key: 'TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST',
    label: 'Canonical task-loop tenant allowlist',
    category: 'worker',
    type: 'string_array',
    restart_target: 'core',
  },
  {
    key: 'TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS',
    label: 'Canonical task loop for all tenants',
    category: 'worker',
    type: 'boolean',
    restart_target: 'core',
  },
]

const defaultValues: WorkerRuntimeEffectiveSettings = {
  SARA_WORKER_ENABLED_QUEUES: [],
  WORKER_DATABASE_QUERY_LOG_ENABLED: true,
  DATABASE_REQUEST_STATEMENT_WARN_THRESHOLD: DEFAULT_REQUEST_STATEMENT_WARN_THRESHOLD,
  HEARTBEAT_ENABLED: true,
  HEARTBEAT_ENABLED_LANES: [],
  HEARTBEAT_TASK_SAFETY_SWEEP_SECONDS: 900,
  HEARTBEAT_INTERVAL_SECONDS: 60,
  PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: 240_000,
  HEARTBEAT_CONNECTOR_IMAP_INTERVAL_SECONDS: 60,
  HEARTBEAT_LEASE_SECONDS: 120,
  HEARTBEAT_BATCH_CONNECTOR: 20,
  HEARTBEAT_BATCH_SPAM: 100,
  HEARTBEAT_BATCH_GATE: 100,
  HEARTBEAT_BATCH_ENRICH: 50,
  HEARTBEAT_BATCH_FEED: 25,
  HEARTBEAT_SPAM_WORKER_CONCURRENCY: 2,
  HEARTBEAT_FEED_WORKER_CONCURRENCY: 2,
  HEARTBEAT_TENANT_ALLOWLIST: [],
  HEARTBEAT_ALLOW_ALL_TENANTS: false,
  HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: [],
  HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: false,
  HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: [...preparedAdvanceWorkLaneGateValues],
  ...getPreparationConcurrencyDefaults(undefined),
  HEARTBEAT_ASSET_EXTRACT_ENABLED: true,
  HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE: 5,
  HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE: 1,
  HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: true,
  HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS: 60,
  HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE: 500,
  HEARTBEAT_OBJECT_ENRICH_ENABLED: true,
  HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE: 10,
  HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS: 3,
  MEMORY_FIREWALL_ENABLED: false,
  HEARTBEAT_MEMORY_FIREWALL_ENABLED: false,
  HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE: 10,
  HEARTBEAT_MAX_ATTEMPTS: 5,
  PREPARED_WORK_MAX_AGE_DAYS: 7,
  DAM_JOB_RUNNER_ENABLED: true,
  DAM_JOB_RUNNER_INTERVAL_MS: 30_000,
  DAM_JOB_RUNNER_BATCH_SIZE: 3,
  AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS: DEFAULT_AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS,
  AGENT_RUNTIME_ABANDON_AFTER_MINUTES: DEFAULT_AGENT_RUNTIME_ABANDON_AFTER_MINUTES,
  WORKPLANNER_NODE_STALL_TIMEOUT_MS: 300_000,
  BELL_CONFIRM_PROVIDER_MINUTES: 20,
  BELL_CONFIRM_INTEGRATION_MINUTES: 30,
  BELL_CONFIRM_PIPELINE_MINUTES: 10,
  AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS: DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS,
  AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS: DEFAULT_AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS,
  AI_EMPLOYEE_CHAT_JOB_HARD_MS: DEFAULT_AI_EMPLOYEE_CHAT_JOB_HARD_MS,
  AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS: DEFAULT_AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS,
  EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: DEFAULT_EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS,
  EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: DEFAULT_EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS,
  MICROSOFT_GRAPH_SYNC_ATTEMPT_TIMEOUT_MS: 45_000,
  MICROSOFT_GRAPH_INTERACTIVE_ATTEMPT_TIMEOUT_MS: 10_000,
  CONNECTOR_TRANSIENT_RETRY_CAP_MS: 600_000,
  COMPANION_STALE_TOPIC_NOTICE_MIN_MS: 3_600_000,
  COMPANION_CONTEXT_MAIL_CHARS: 16_000,
  COMPANION_CONTEXT_FIELD_CHARS: 1_500,
  COMPANION_CONTEXT_LIST_ENTRIES: 25,
  COMPANION_CONTEXT_TOTAL_CHARS: 6_000,
  INTEGRATION_SYNC_SILENCE_THRESHOLD_MINUTES: INTEGRATION_SYNC_SILENCE_DEFAULT_MINUTES,
  EMAIL_TRIAGE_AI_STEP_ENABLED: false,
  TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST: [],
  TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS: false,
}

export const WORKER_RUNTIME_LIMITED_SAFE_PROFILE_LABEL = 'Limited safe profile'

export const workerRuntimeLimitedSafeProfile: WorkerRuntimeOverrides = {
  SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector', 'ai_employee', 'evidence_research'],
  HEARTBEAT_ENABLED: true,
  HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
  HEARTBEAT_ASSET_EXTRACT_ENABLED: false,
  HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: false,
  HEARTBEAT_OBJECT_ENRICH_ENABLED: false,
  MEMORY_FIREWALL_ENABLED: false,
  HEARTBEAT_MEMORY_FIREWALL_ENABLED: false,
  DAM_JOB_RUNNER_ENABLED: false,
}

const limitedSafeWorkerQueues = new Set<WorkerQueueGateValue>([
  'heartbeat_tick',
  'connector',
  'ai_employee',
  'evidence_research',
])
const connectorOnlyHeartbeatLanes = new Set<HeartbeatLaneGateValue>(['connector.fetch'])
const preparedWorkHeartbeatLanes = new Set<HeartbeatLaneGateValue>([
  'asset.extract',
  'object.enrich',
  'prepared.advance',
])
const workerQueueLabels: Record<WorkerQueueGateValue, string> = {
  ingest: 'legacy ingest',
  planner: 'legacy planner',
  writer: 'legacy writer',
  learner: 'learner',
  agentic: 'agentic',
  workflow: 'workflow',
  workplanner: 'WorkPlanner',
  evidence_research: 'evidence research',
  ai_employee: 'AI employee',
  ai_employee_chat: 'Chat AI employee',
  ai_employee_proactive: 'Proactive AI employee',
  communication_rebuild: 'communication rebuild',
  heartbeat_tick: 'heartbeat tick',
  connector: 'connector',
  spam: 'spam',
  gate: 'gate',
  enrich: 'enrich',
  feed: 'feed',
  asset_extract: 'asset extract',
  activity_aggregate: 'activity aggregate',
  object_enrich: 'object enrich',
  prepared_advance: 'prepared advance',
  memory_firewall: 'Memory Firewall',
  artifact_render: 'artifact render',
}

function hasOwn(value: object, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key)
}

function hasEnvValue(envSource: NodeJS.ProcessEnv, key: WorkerRuntimeSettingKey): boolean {
  const value = envSource[key]
  return value !== undefined && value.trim() !== ''
}

function parseBooleanEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback
  const normalized = raw.trim().toLowerCase()
  if (['1', 'true', 'yes', 'on'].includes(normalized)) return true
  if (['0', 'false', 'no', 'off'].includes(normalized)) return false
  return fallback
}

function parseNumberEnv(
  raw: string | undefined,
  fallback: number,
  min: number,
  max?: number
): number {
  if (raw === undefined || raw.trim() === '') return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < min) return fallback
  if (max !== undefined && parsed > max) return fallback
  return parsed
}

function parseEnumCsvEnv<T extends string>(
  raw: string | undefined,
  allowedValues: readonly T[],
  fallback: T[]
): T[] {
  if (raw === undefined || raw.trim() === '') return fallback
  const allowed = new Set<string>(allowedValues)
  const parsed = raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
  if (parsed.some((item) => !allowed.has(item))) return fallback
  return parsed as T[]
}

function parseStringCsvEnv(raw: string | undefined, fallback: string[]): string[] {
  if (raw === undefined || raw.trim() === '') return fallback
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

function envValueFor(
  key: WorkerRuntimeSettingKey,
  envSource: NodeJS.ProcessEnv,
  fallback: WorkerRuntimeSettingValue = defaultValues[key]
): WorkerRuntimeSettingValue {
  const raw = envSource[key]
  switch (key) {
    case 'PREPARED_WORK_METADATA_MAX_CONCURRENT_PER_TENANT':
    case 'PREPARED_WORK_METADATA_MAX_CONCURRENT_GLOBAL':
    case 'PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT':
    case 'PREPARED_WORK_MODEL_MAX_CONCURRENT_GLOBAL': {
      const parsed = Number(raw)
      return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback
    }
    case 'SARA_WORKER_ENABLED_QUEUES':
      return parseEnumCsvEnv(raw, workerQueueGateValues, fallback as WorkerQueueGateValue[])
    case 'HEARTBEAT_ENABLED_LANES':
      return parseEnumCsvEnv(raw, heartbeatLaneGateValues, fallback as HeartbeatLaneGateValue[])
    case 'HEARTBEAT_PREPARED_ADVANCE_WORK_LANES':
      return parseEnumCsvEnv(
        raw,
        preparedAdvanceWorkLaneGateValues,
        fallback as PreparedAdvanceWorkLaneGateValue[]
      )
    case 'HEARTBEAT_TENANT_ALLOWLIST':
    case 'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST':
    case 'TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST':
      return parseStringCsvEnv(raw, fallback as string[])
    case 'WORKER_DATABASE_QUERY_LOG_ENABLED':
    case 'HEARTBEAT_ENABLED':
    case 'HEARTBEAT_ALLOW_ALL_TENANTS':
    case 'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS':
    case 'HEARTBEAT_ASSET_EXTRACT_ENABLED':
    case 'HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED':
    case 'HEARTBEAT_OBJECT_ENRICH_ENABLED':
    case 'MEMORY_FIREWALL_ENABLED':
    case 'HEARTBEAT_MEMORY_FIREWALL_ENABLED':
    case 'DAM_JOB_RUNNER_ENABLED':
    case 'EMAIL_TRIAGE_AI_STEP_ENABLED':
    case 'TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS':
      return parseBooleanEnv(raw, fallback as boolean)
    default: {
      const definition = fieldDefinitions.find((field) => field.key === key)
      return parseNumberEnv(raw, fallback as number, definition?.min ?? 0, definition?.max)
    }
  }
}

function valueToEnvString(value: WorkerRuntimeSettingValue): string {
  if (Array.isArray(value)) return value.join(',')
  if (typeof value === 'boolean') return value ? 'true' : 'false'
  return String(value)
}

function normalizeStoredOverrides(value: unknown): WorkerRuntimeOverrides {
  const source = value && typeof value === 'object' ? (value as Record<string, unknown>) : {}
  const strict = storedOverrideSchema.safeParse(source)
  if (strict.success) return strict.data as WorkerRuntimeOverrides

  // Fail-safe salvage: a stored override row that fails strict validation must never
  // prevent the worker from booting — measured 2026-08-13, one unrecognized key in
  // platform_runtime_settings crash-looped every worker boot INCLUDING the deploy
  // system's rollback path. Salvage per key: keep every individually valid override
  // (so operator intent like a disabled lane survives), drop only the offending
  // entries, and say so loudly.
  const salvaged: Record<string, unknown> = {}
  const dropped: Array<{ key: string; reason: string }> = []
  for (const [key, entry] of Object.entries(source)) {
    const shape = (storedOverrideSchema.shape as Record<string, z.ZodTypeAny>)[key]
    if (!shape) {
      dropped.push({ key, reason: 'unrecognized key' })
      continue
    }
    const parsedEntry = shape.safeParse(entry)
    if (parsedEntry.success) {
      salvaged[key] = parsedEntry.data
    } else {
      dropped.push({ key, reason: parsedEntry.error.issues[0]?.message ?? 'invalid value' })
    }
  }
  console.error(
    '[PlatformRuntimeSettingsService] Stored worker_runtime overrides failed strict validation; booting with the salvaged valid subset',
    { dropped, kept: Object.keys(salvaged) }
  )
  return storedOverrideSchema.parse(salvaged) as WorkerRuntimeOverrides
}

export function normalizeWorkerRuntimePatch(value: unknown): WorkerRuntimePatch {
  return workerRuntimePatchSchema.parse(value) as WorkerRuntimePatch
}

function pressureWarning(
  code: string,
  severity: WorkerRuntimePressureWarningSeverity,
  message: string,
  settings: WorkerRuntimeSettingKey[]
): WorkerRuntimePressureWarning {
  return { code, severity, message, settings }
}

function stateWarning(
  code: string,
  severity: WorkerRuntimeStateWarningSeverity,
  message: string,
  settings: WorkerRuntimeSettingKey[]
): WorkerRuntimeStateWarning {
  return { code, severity, message, settings }
}

function buildWorkerRuntimePressureWarnings(
  settings: WorkerRuntimeEffectiveSettings
): WorkerRuntimePressureWarning[] {
  const warnings: WorkerRuntimePressureWarning[] = []
  const nonConnectorQueues = settings.SARA_WORKER_ENABLED_QUEUES.filter(
    (queue) => !limitedSafeWorkerQueues.has(queue)
  )
  const nonConnectorLanes = settings.HEARTBEAT_ENABLED_LANES.filter(
    (lane) => !connectorOnlyHeartbeatLanes.has(lane)
  )
  const preparedWorkLanes = nonConnectorLanes.filter((lane) => preparedWorkHeartbeatLanes.has(lane))
  const globallyGatedNonConnectorLanes = nonConnectorLanes.filter(
    (lane) => !preparedWorkLanes.includes(lane)
  )

  if (nonConnectorQueues.length > 0) {
    warnings.push(
      pressureWarning(
        'non_connector_worker_queues',
        'warning',
        `Worker queues beyond the limited-safe tick/connector/AI employee profile are selected: ${nonConnectorQueues
          .map((queue) => workerQueueLabels[queue] ?? queue)
          .join(', ')}. Confirm host pressure before restart.`,
        ['SARA_WORKER_ENABLED_QUEUES']
      )
    )
  }

  if (nonConnectorLanes.length > 0) {
    warnings.push(
      pressureWarning(
        'non_connector_heartbeat_lanes',
        'warning',
        `Heartbeat lanes beyond connector.fetch are selected: ${nonConnectorLanes.join(
          ', '
        )}. These can generate DB/Redis/API load after worker restart.`,
        ['HEARTBEAT_ENABLED_LANES']
      )
    )
  }

  if (globallyGatedNonConnectorLanes.length > 0 && settings.HEARTBEAT_ALLOW_ALL_TENANTS) {
    warnings.push(
      pressureWarning(
        'heavy_lanes_all_tenants',
        'critical',
        'Globally gated non-connector heartbeat lanes are selected with all tenants allowed. Prefer a canary tenant allowlist before enabling broad processing.',
        ['HEARTBEAT_ENABLED_LANES', 'HEARTBEAT_ALLOW_ALL_TENANTS', 'HEARTBEAT_TENANT_ALLOWLIST']
      )
    )
  }

  if (
    globallyGatedNonConnectorLanes.length > 0 &&
    !settings.HEARTBEAT_ALLOW_ALL_TENANTS &&
    settings.HEARTBEAT_TENANT_ALLOWLIST.length === 0
  ) {
    warnings.push(
      pressureWarning(
        'heavy_lanes_default_denied',
        'info',
        'Globally gated non-connector heartbeat lanes are selected but tenant rollout is default-deny with an empty allowlist. This is safer for the VPS, but those lanes will not discover tenant work until a canary tenant is added.',
        ['HEARTBEAT_ENABLED_LANES', 'HEARTBEAT_TENANT_ALLOWLIST', 'HEARTBEAT_ALLOW_ALL_TENANTS']
      )
    )
  }

  if (preparedWorkLanes.length > 0 && settings.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS) {
    warnings.push(
      pressureWarning(
        'prepared_work_all_tenants',
        'critical',
        'PreparedEvidence lanes are selected with all tenants allowed. Prefer a bounded PreparedEvidence canary allowlist before enabling broad processing.',
        [
          'HEARTBEAT_ENABLED_LANES',
          'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS',
          'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST',
        ]
      )
    )
  }

  if (
    preparedWorkLanes.length > 0 &&
    !settings.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS &&
    settings.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST.length === 0
  ) {
    warnings.push(
      pressureWarning(
        'prepared_work_default_denied',
        'info',
        'PreparedEvidence lanes are selected but their rollout is default-deny with an empty allowlist. This is safe, and only a PreparedEvidence canary tenant can enable discovery.',
        [
          'HEARTBEAT_ENABLED_LANES',
          'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST',
          'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS',
        ]
      )
    )
  }

  if (
    settings.HEARTBEAT_ENABLED_LANES.includes('email.spam_scan') &&
    settings.HEARTBEAT_SPAM_WORKER_CONCURRENCY > 1
  ) {
    warnings.push(
      pressureWarning(
        'spam_concurrency_above_canary',
        'warning',
        `Spam lane concurrency is ${settings.HEARTBEAT_SPAM_WORKER_CONCURRENCY}. Start canaries at 1 unless queue pressure has been reviewed.`,
        ['HEARTBEAT_ENABLED_LANES', 'HEARTBEAT_SPAM_WORKER_CONCURRENCY']
      )
    )
  }

  if (
    settings.HEARTBEAT_ENABLED_LANES.includes('feed.materialize') &&
    settings.HEARTBEAT_FEED_WORKER_CONCURRENCY > 1
  ) {
    warnings.push(
      pressureWarning(
        'feed_concurrency_above_canary',
        'warning',
        `Feed materialize concurrency is ${settings.HEARTBEAT_FEED_WORKER_CONCURRENCY}. Keep first canaries at 1 because feed writes can fan out into prepared-object updates.`,
        ['HEARTBEAT_ENABLED_LANES', 'HEARTBEAT_FEED_WORKER_CONCURRENCY']
      )
    )
  }

  if (settings.TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS) {
    warnings.push(
      pressureWarning(
        'task_sessions_canonical_loop_all_tenants',
        'critical',
        'Task sessions are routed to the canonical loop for every tenant. Prefer a bounded tenant allowlist while the task_sessions_canonical_loop gate is still open.',
        [
          'TASK_SESSIONS_CANONICAL_LOOP_ALLOW_ALL_TENANTS',
          'TASK_SESSIONS_CANONICAL_LOOP_TENANT_ALLOWLIST',
        ]
      )
    )
  }

  if (settings.DAM_JOB_RUNNER_ENABLED) {
    warnings.push(
      pressureWarning(
        'dam_runner_enabled',
        'warning',
        'DAM job runner is enabled and can process asset/extraction work outside the connector-only heartbeat profile.',
        ['DAM_JOB_RUNNER_ENABLED', 'DAM_JOB_RUNNER_BATCH_SIZE', 'DAM_JOB_RUNNER_INTERVAL_MS']
      )
    )
  }

  if (
    settings.HEARTBEAT_ASSET_EXTRACT_ENABLED &&
    (settings.HEARTBEAT_ENABLED_LANES.includes('asset.extract') ||
      settings.SARA_WORKER_ENABLED_QUEUES.includes('asset_extract'))
  ) {
    warnings.push(
      pressureWarning(
        'asset_extract_pressure',
        'warning',
        'Asset extraction is enabled with its lane or worker queue selected. This can consume disk, CPU, OCR, and DB write capacity.',
        ['HEARTBEAT_ASSET_EXTRACT_ENABLED', 'HEARTBEAT_ENABLED_LANES', 'SARA_WORKER_ENABLED_QUEUES']
      )
    )
  }

  if (
    settings.HEARTBEAT_OBJECT_ENRICH_ENABLED &&
    (settings.HEARTBEAT_ENABLED_LANES.includes('object.enrich') ||
      settings.SARA_WORKER_ENABLED_QUEUES.includes('object_enrich'))
  ) {
    warnings.push(
      pressureWarning(
        'object_enrich_pressure',
        'warning',
        'Object enrichment is enabled with its lane or worker queue selected. Confirm metadata volume before broad activation.',
        ['HEARTBEAT_OBJECT_ENRICH_ENABLED', 'HEARTBEAT_ENABLED_LANES', 'SARA_WORKER_ENABLED_QUEUES']
      )
    )
  }

  if (
    settings.MEMORY_FIREWALL_ENABLED &&
    (!settings.HEARTBEAT_MEMORY_FIREWALL_ENABLED ||
      !settings.HEARTBEAT_ENABLED_LANES.includes('memory.firewall') ||
      !settings.SARA_WORKER_ENABLED_QUEUES.includes('memory_firewall'))
  ) {
    warnings.push(
      pressureWarning(
        'memory_firewall_worker_incomplete',
        'critical',
        'Memory Firewall agent proposals are enabled without the complete promotion worker path. Enable the Memory Firewall heartbeat flag, lane, and worker queue together.',
        [
          'MEMORY_FIREWALL_ENABLED',
          'HEARTBEAT_MEMORY_FIREWALL_ENABLED',
          'HEARTBEAT_ENABLED_LANES',
          'SARA_WORKER_ENABLED_QUEUES',
        ]
      )
    )
  }

  return warnings
}

function sortedStrings(values: readonly string[]): string[] {
  return [...values].map(String).sort()
}

function stringArraysMatch(a: readonly string[], b: readonly string[]): boolean {
  return JSON.stringify(sortedStrings(a)) === JSON.stringify(sortedStrings(b))
}

function stringArrayFromRuntimeConfig(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null
  return value.map(String).filter(Boolean)
}

function booleanFromRuntimeConfig(value: unknown): boolean | null {
  return typeof value === 'boolean' ? value : null
}

function numberFromRuntimeConfig(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function normalizeTimestamp(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'string' || value.trim() === '') return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? value.trim() : parsed.toISOString()
}

function collectWorkerRuntimeDriftSettings(
  settings: WorkerRuntimeEffectiveSettings,
  workerRuntime: WorkerRuntimeObservedInstanceState | null | undefined
): WorkerRuntimeSettingKey[] {
  if (!workerRuntime) return []
  const config = workerRuntime.config ?? {}
  const drift = new Set<WorkerRuntimeSettingKey>()

  if (
    typeof workerRuntime.heartbeat_enabled === 'boolean' &&
    workerRuntime.heartbeat_enabled !== settings.HEARTBEAT_ENABLED
  ) {
    drift.add('HEARTBEAT_ENABLED')
  }

  const workerQueues = stringArrayFromRuntimeConfig(config.worker_enabled_queues)
  if (workerQueues && !stringArraysMatch(workerQueues, settings.SARA_WORKER_ENABLED_QUEUES)) {
    drift.add('SARA_WORKER_ENABLED_QUEUES')
  }

  const heartbeatLanes = stringArrayFromRuntimeConfig(config.heartbeat_enabled_lanes)
  if (heartbeatLanes && !stringArraysMatch(heartbeatLanes, settings.HEARTBEAT_ENABLED_LANES)) {
    drift.add('HEARTBEAT_ENABLED_LANES')
  }

  const intervalSeconds = numberFromRuntimeConfig(config.heartbeat_interval_seconds)
  if (intervalSeconds !== null && intervalSeconds !== settings.HEARTBEAT_INTERVAL_SECONDS) {
    drift.add('HEARTBEAT_INTERVAL_SECONDS')
  }

  const leaseSeconds = numberFromRuntimeConfig(config.heartbeat_lease_seconds)
  if (leaseSeconds !== null && leaseSeconds !== settings.HEARTBEAT_LEASE_SECONDS) {
    drift.add('HEARTBEAT_LEASE_SECONDS')
  }

  const assetExtractEnabled = booleanFromRuntimeConfig(config.heartbeat_asset_extract_enabled)
  if (
    assetExtractEnabled !== null &&
    assetExtractEnabled !== settings.HEARTBEAT_ASSET_EXTRACT_ENABLED
  ) {
    drift.add('HEARTBEAT_ASSET_EXTRACT_ENABLED')
  }

  const activityAggregateEnabled = booleanFromRuntimeConfig(
    config.heartbeat_activity_aggregate_enabled
  )
  if (
    activityAggregateEnabled !== null &&
    activityAggregateEnabled !== settings.HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED
  ) {
    drift.add('HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED')
  }

  const objectEnrichEnabled = booleanFromRuntimeConfig(config.heartbeat_object_enrich_enabled)
  if (
    objectEnrichEnabled !== null &&
    objectEnrichEnabled !== settings.HEARTBEAT_OBJECT_ENRICH_ENABLED
  ) {
    drift.add('HEARTBEAT_OBJECT_ENRICH_ENABLED')
  }

  const preparedWorkTenantAllowlist = stringArrayFromRuntimeConfig(
    config.heartbeat_prepared_work_tenant_allowlist
  )
  if (
    preparedWorkTenantAllowlist &&
    !stringArraysMatch(
      preparedWorkTenantAllowlist,
      settings.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST
    )
  ) {
    drift.add('HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST')
  }

  const preparedAdvanceWorkLanes = stringArrayFromRuntimeConfig(
    config.heartbeat_prepared_advance_work_lanes
  )
  if (
    preparedAdvanceWorkLanes &&
    !stringArraysMatch(preparedAdvanceWorkLanes, settings.HEARTBEAT_PREPARED_ADVANCE_WORK_LANES)
  ) {
    drift.add('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES')
  }

  const preparedWorkAllowAll = booleanFromRuntimeConfig(
    config.heartbeat_prepared_work_allow_all_tenants
  )
  if (
    preparedWorkAllowAll !== null &&
    preparedWorkAllowAll !== settings.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS
  ) {
    drift.add('HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS')
  }

  return Array.from(drift)
}

function buildWorkerRuntimeStateWarnings(input: {
  settings: WorkerRuntimeEffectiveSettings
  overrides: WorkerRuntimeOverrides
  updatedAt: string | null
  workerRuntime: WorkerRuntimeObservedInstanceState | null | undefined
  workerState: WorkerRuntimeInstanceState | null
  coreState: WorkerRuntimeInstanceState | null
}): WorkerRuntimeStateWarning[] {
  const warnings: WorkerRuntimeStateWarning[] = []
  const activeOverrideSettings = workerRuntimeSettingKeys.filter((key) =>
    hasOwn(input.overrides, key)
  )
  const restartRequired = [
    input.workerState?.restart_required ? 'worker' : null,
    input.coreState?.restart_required ? 'core' : null,
  ].filter(Boolean)

  if (input.updatedAt && restartRequired.length > 0) {
    warnings.push(
      stateWarning(
        'runtime_overrides_pending_restart',
        'warning',
        `Saved runtime overrides are newer than the latest ${restartRequired.join(
          ' and '
        )} process start. Overrides are persisted, but no PM2 restart was triggered.`,
        activeOverrideSettings
      )
    )
  }

  const driftSettings = collectWorkerRuntimeDriftSettings(input.settings, input.workerRuntime)
  if (driftSettings.length > 0) {
    warnings.push(
      stateWarning(
        'worker_effective_state_drift',
        'warning',
        `Latest worker heartbeat reports effective runtime values that differ from the current admin effective state for ${driftSettings.join(
          ', '
        )}. Apply during a controlled worker restart window.`,
        driftSettings
      )
    )
  }

  const currentOverrideVersion = normalizeTimestamp(input.updatedAt)
  const observedOverrideVersion = normalizeTimestamp(
    input.workerRuntime?.config?.worker_runtime_settings_updated_at
  )
  if (
    currentOverrideVersion &&
    observedOverrideVersion &&
    currentOverrideVersion !== observedOverrideVersion
  ) {
    warnings.push(
      stateWarning(
        'worker_override_version_drift',
        'warning',
        `Latest worker heartbeat reports runtime overrides from ${observedOverrideVersion}, while saved overrides are from ${currentOverrideVersion}.`,
        activeOverrideSettings
      )
    )
  }

  return warnings
}

export function buildWorkerRuntimeSettingsState(
  input: {
    overrides?: WorkerRuntimeOverrides
    revision?: number
    updatedAt?: Date | string | null
    envSource?: NodeJS.ProcessEnv
    workerRuntime?: WorkerRuntimeObservedInstanceState | null
    coreRuntime?: WorkerRuntimeObservedInstanceState | null
  } = {}
): WorkerRuntimeSettingsState {
  const overrides = normalizeStoredOverrides(input.overrides ?? {})
  const envSource = input.envSource ?? process.env
  const effective: Record<WorkerRuntimeSettingKey, WorkerRuntimeSettingValue> = {} as Record<
    WorkerRuntimeSettingKey,
    WorkerRuntimeSettingValue
  >
  const effectiveEnv: Partial<Record<WorkerRuntimeSettingKey, string>> = {}
  const concurrencyDefaults = getPreparationConcurrencyDefaults(envSource.SARA_RUNTIME_ENVIRONMENT)
  const fields = fieldDefinitions.map((definition): WorkerRuntimeFieldState => {
    const defaultValue = preparationConcurrencySettingKeys.includes(definition.key as PreparationConcurrencySettingKey)
      ? concurrencyDefaults[definition.key as PreparationConcurrencySettingKey]
      : definition.key === 'WORKER_DATABASE_QUERY_LOG_ENABLED'
        ? envSource.NODE_ENV !== 'production' && envSource.SARA_RUNTIME_ENVIRONMENT !== 'demo'
        : defaultValues[definition.key]
    const envValue = hasEnvValue(envSource, definition.key)
      ? envValueFor(definition.key, envSource, defaultValue)
      : null
    const overrideValue = hasOwn(overrides, definition.key)
      ? (overrides[definition.key] ?? null)
      : null
    const source: WorkerRuntimeSettingSource =
      overrideValue !== null ? 'override' : envValue !== null ? 'env' : 'default'
    const effectiveValue =
      overrideValue !== null ? overrideValue : envValue !== null ? envValue : defaultValue

    effective[definition.key] = effectiveValue
    effectiveEnv[definition.key] = valueToEnvString(effectiveValue)

    return {
      ...definition,
      source,
      effective_value: effectiveValue,
      override_value: overrideValue,
      env_value: envValue,
      default_value: defaultValue,
    }
  })

  const updatedAt =
    input.updatedAt instanceof Date
      ? input.updatedAt.toISOString()
      : typeof input.updatedAt === 'string'
        ? input.updatedAt
        : null

  const withRestartState = (
    runtime: WorkerRuntimeObservedInstanceState | null | undefined
  ): WorkerRuntimeInstanceState | null => {
    if (!runtime) return null
    const startedAt = runtime.started_at ? new Date(runtime.started_at).getTime() : null
    const settingsUpdatedAt = updatedAt ? new Date(updatedAt).getTime() : null
    const config = runtime.config ?? {}
    const runtimeEnvironment =
      config.runtime_environment === 'production' ||
      config.runtime_environment === 'dev' ||
      config.runtime_environment === 'demo'
        ? config.runtime_environment
        : null
    const workerProcessRole =
      config.worker_process_role === 'main' ||
      config.worker_process_role === 'dev' ||
      config.worker_process_role === 'demo'
        ? config.worker_process_role
        : null
    const workerReleaseChannel =
      config.worker_release_channel === 'main' ||
      config.worker_release_channel === 'dev' ||
      config.worker_release_channel === 'demo'
        ? config.worker_release_channel
        : null
    const compatibilityMode =
      config.worker_compatibility_mode === 'disabled' ||
      config.worker_compatibility_mode === 'legacy_global_app_jobs'
        ? config.worker_compatibility_mode
        : null
    return {
      process_name: runtime.process_name,
      status: runtime.status,
      started_at: runtime.started_at,
      last_seen_at: runtime.last_seen_at,
      runtime_environment: runtimeEnvironment,
      release_sha: typeof config.build_commit === 'string' ? config.build_commit : null,
      worker_process_role: workerProcessRole,
      worker_release_channel: workerReleaseChannel,
      worker_compatibility_mode: compatibilityMode,
      queues: runtime.queues ?? [],
      restart_required:
        Boolean(settingsUpdatedAt && startedAt && settingsUpdatedAt > startedAt) ||
        runtime.status === 'error',
    }
  }

  const effectiveSettings = effective as unknown as WorkerRuntimeEffectiveSettings
  const workerState = withRestartState(input.workerRuntime)
  const coreState = withRestartState(input.coreRuntime)

  return {
    key: WORKER_RUNTIME_SETTINGS_KEY,
    version: 1,
    revision: input.revision ?? 0,
    // Expose only active settings; keep historical stored keys intact for future update merges.
    settings: Object.fromEntries(workerRuntimeSettingKeys
      .filter((key) => hasOwn(overrides, key))
      .map((key) => [key, overrides[key]])) as WorkerRuntimeOverrides,
    limited_safe_profile_label: WORKER_RUNTIME_LIMITED_SAFE_PROFILE_LABEL,
    limited_safe_profile: workerRuntimeLimitedSafeProfile,
    effective_settings: effectiveSettings,
    effective_env: effectiveEnv,
    fields,
    pressure_warnings: buildWorkerRuntimePressureWarnings(effectiveSettings),
    runtime_warnings: buildWorkerRuntimeStateWarnings({
      settings: effectiveSettings,
      overrides,
      updatedAt,
      workerRuntime: input.workerRuntime,
      workerState,
      coreState,
    }),
    updated_at: updatedAt,
    runtime: {
      worker: workerState,
      core: coreState,
    },
  }
}

export const CORE_RUNTIME_SETTINGS_BOOTSTRAP_ATTEMPTS = 3
export const CORE_RUNTIME_SETTINGS_BOOTSTRAP_RETRY_DELAY_MS = 1_000

export interface CoreRuntimeSettingsLoadFailure {
  attempt: number
  maxAttempts: number
  error: unknown
}

export class CoreRuntimeSettingsUnresolvedError extends Error {
  readonly code = 'CORE_RUNTIME_SETTINGS_UNRESOLVED'
  readonly status = 'unresolved'
  readonly attempts: number
  override readonly cause: unknown

  constructor(input: { attempts: number; cause: unknown }) {
    super(
      `Core runtime settings remain unresolved after ${input.attempts} attempts; API readiness was withheld.`
    )
    this.name = 'CoreRuntimeSettingsUnresolvedError'
    this.attempts = input.attempts
    this.cause = input.cause
  }
}

function waitForRuntimeSettingsRetry(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds))
}

export async function loadCoreRuntimeSettingsBeforeReadiness(input: {
  load: () => Promise<WorkerRuntimeSettingsState>
  maxAttempts?: number
  retryDelayMs?: number
  sleep?: (milliseconds: number) => Promise<void>
  onAttemptFailure?: (failure: CoreRuntimeSettingsLoadFailure) => void
}): Promise<WorkerRuntimeSettingsState> {
  const maxAttempts = input.maxAttempts ?? CORE_RUNTIME_SETTINGS_BOOTSTRAP_ATTEMPTS
  const retryDelayMs = input.retryDelayMs ?? CORE_RUNTIME_SETTINGS_BOOTSTRAP_RETRY_DELAY_MS
  const sleep = input.sleep ?? waitForRuntimeSettingsRetry

  if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
    throw new Error('Core runtime settings bootstrap requires at least one attempt.')
  }
  if (!Number.isFinite(retryDelayMs) || retryDelayMs < 0) {
    throw new Error('Core runtime settings bootstrap retry delay must be non-negative.')
  }

  let lastError: unknown = new Error('Core runtime settings were not loaded.')
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      return await input.load()
    } catch (error) {
      lastError = error
      input.onAttemptFailure?.({ attempt, maxAttempts, error })
      if (attempt < maxAttempts) {
        await sleep(retryDelayMs)
      }
    }
  }

  throw new CoreRuntimeSettingsUnresolvedError({ attempts: maxAttempts, cause: lastError })
}

export function applyWorkerRuntimeEffectiveEnv(state: WorkerRuntimeSettingsState): void {
  const demoCapacityDefaults = state.fields.find(
    field => field.key === 'PREPARED_WORK_MODEL_MAX_CONCURRENT_PER_TENANT'
  )?.default_value === 4
  for (const [key, value] of Object.entries(state.effective_env)) {
    if (value === undefined) continue
    // Default App/Dev caps preserve the existing dedicated metadata allowance. An explicit
    // stored/env cap is emitted and bounds that allowance; Demo's reviewed default four is too.
    if (preparationConcurrencySettingKeys.includes(key as PreparationConcurrencySettingKey) &&
        state.fields.find(field => field.key === key)?.source === 'default' &&
        !demoCapacityDefaults) {
      delete process.env[key]
      delete (env as Record<string, unknown>)[key]
      continue
    }
    process.env[key] = value

    // `env` is parsed during module initialization, before persisted runtime
    // overrides can be loaded. Keep existing typed readers aligned with the
    // effective runtime profile after those overrides are applied.
    ;(env as Record<string, unknown>)[key] =
      state.effective_settings[key as WorkerRuntimeSettingKey]
  }
}

export class PlatformRuntimeSettingsService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private getWorkerRuntimeSettingsRow() {
    return this.db
      .selectFrom('platform_runtime_settings')
      .select(['value', 'revision', 'updated_at'])
      .where('key', '=', WORKER_RUNTIME_SETTINGS_KEY)
      .executeTakeFirst()
  }

  private buildStateFromRow(
    settingsRow: Awaited<ReturnType<PlatformRuntimeSettingsService['getWorkerRuntimeSettingsRow']>>,
    workerRuntime?: WorkerRuntimeObservedInstanceState | null,
    coreRuntime?: WorkerRuntimeObservedInstanceState | null
  ): WorkerRuntimeSettingsState {
    return buildWorkerRuntimeSettingsState({
      overrides: normalizeStoredOverrides(settingsRow?.value ?? {}),
      revision: settingsRow ? Number(settingsRow.revision ?? 1) : 0,
      updatedAt: settingsRow?.updated_at ?? null,
      workerRuntime: workerRuntime ?? null,
      coreRuntime: coreRuntime ?? null,
    })
  }

  /**
   * Resolves only the authoritative settings row needed before a process may become ready.
   * Runtime-instance observations are diagnostics and must never discard a successfully loaded row.
   */
  async getWorkerRuntimeSettingsForBootstrap(): Promise<WorkerRuntimeSettingsState> {
    const settingsRow = await this.getWorkerRuntimeSettingsRow()
    return this.buildStateFromRow(settingsRow)
  }

  async getWorkerRuntimeSettings(): Promise<WorkerRuntimeSettingsState> {
    const settingsRow = await this.getWorkerRuntimeSettingsRow()
    const [workerResult, coreResult] = await Promise.allSettled([
      this.getLatestRuntime('core_worker'),
      this.getLatestRuntime('core_api'),
    ])
    const failedRoles = [
      ...(workerResult.status === 'rejected' ? ['core_worker'] : []),
      ...(coreResult.status === 'rejected' ? ['core_api'] : []),
    ]
    const state = this.buildStateFromRow(
      settingsRow,
      workerResult.status === 'fulfilled' ? workerResult.value : null,
      coreResult.status === 'fulfilled' ? coreResult.value : null
    )

    if (failedRoles.length > 0) {
      console.warn(
        '[PlatformRuntimeSettingsService] Runtime diagnostics are unavailable; authoritative settings remain resolved',
        { runtime_roles: failedRoles }
      )
      state.runtime_warnings.unshift(
        stateWarning(
          'runtime_observation_unavailable',
          'warning',
          `Runtime observations are unavailable for: ${failedRoles.join(', ')}. Authoritative settings remain resolved.`,
          []
        )
      )
    }

    return state
  }

  async updateWorkerRuntimeSettings(input: {
    patch: WorkerRuntimePatch
    expectedRevision: number
    reason: string
    actorId: string
    requestId?: string | null
  }): Promise<WorkerRuntimeSettingsState> {
    const patch = normalizeWorkerRuntimePatch(input.patch)
    const controlSettings = new PlatformControlSettingsService(this.db as Kysely<any>)
    const existing = await controlSettings.get<Record<string, unknown>>(WORKER_RUNTIME_SETTINGS_KEY)

    const next = normalizeStoredOverrides(existing?.value ?? {})
    for (const key of workerRuntimeSettingKeys) {
      if (!hasOwn(patch, key)) continue
      const value = patch[key]
      if (value === null) {
        delete next[key]
      } else if (value !== undefined) {
        next[key] = value
      }
    }

    await controlSettings.update({
      key: WORKER_RUNTIME_SETTINGS_KEY,
      value: next,
      expectedRevision: input.expectedRevision,
      reason: input.reason,
      actorId: input.actorId,
      requestId: input.requestId,
    })

    return this.getWorkerRuntimeSettings()
  }

  private async getLatestRuntime(
    runtimeRole: 'core_worker' | 'core_api'
  ): Promise<WorkerRuntimeObservedInstanceState | null> {
    const row = await this.db
      .selectFrom('runtime_instance_heartbeat')
      .select([
        'process_name',
        'status',
        'started_at',
        'last_seen_at',
        'heartbeat_enabled',
        'queues',
        'config',
      ])
      .where('runtime_role', '=', runtimeRole)
      .orderBy('last_seen_at', 'desc')
      .limit(1)
      .executeTakeFirst()

    if (!row) return null
    return {
      process_name: row.process_name ?? null,
      status: row.status ?? null,
      heartbeat_enabled: row.heartbeat_enabled ?? null,
      queues: Array.isArray(row.queues) ? row.queues : [],
      config: row.config && typeof row.config === 'object' ? row.config : {},
      started_at:
        row.started_at instanceof Date
          ? row.started_at.toISOString()
          : row.started_at
            ? new Date(String(row.started_at)).toISOString()
            : null,
      last_seen_at:
        row.last_seen_at instanceof Date
          ? row.last_seen_at.toISOString()
          : row.last_seen_at
            ? new Date(String(row.last_seen_at)).toISOString()
            : null,
    }
  }
}

export const platformRuntimeSettingsService = new PlatformRuntimeSettingsService()
