/**
 * Environment loading and validation, separated from the eager `env` value.
 *
 * `env.ts` still exports `env` exactly as it always did, validated at import. This module exists
 * because a *lazy* consumer cannot reach the loader through `env.ts`: importing any name from a
 * module runs that module's top level, so `import { loadEnv } from './env'` would trigger
 * `export const env = loadEnv()` and defeat the laziness it was asked for. The loader therefore
 * has to live one file away from the eager value - that is module semantics, not preference.
 *
 * Why it matters: `validateEnv` calls `process.exit(1)` on an invalid environment. That is right
 * for a server booting with a broken configuration and wrong for a unit test that imports a
 * schema type, which is what #684 set out to fix. It replaced the eager import with a lazy
 * `require('./env')` - correct in the CommonJS build this package emits, and unresolvable under
 * the vitest/tsx runner, where it failed as "Cannot find module './env'" for every integration
 * test that constructed a database. A static import of this module works in both.
 *
 * `dotenv` still runs at THIS module's top level, deliberately. Deferring it too would change
 * when `process.env` gets populated for everyone who imports transitively; the only thing this
 * change defers is the validation.
 */

import { config } from 'dotenv'
import { existsSync } from 'fs'
import { resolve } from 'path'
import { z } from 'zod'

import { assertDemoNotOnProduction } from './demoProductionGuard'
import {
  DEFAULT_EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS,
  DEFAULT_EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS,
} from './searchTimeouts'
import {
  getCapturedRuntimeEnvironmentIfPresent,
  runtimeEnvironmentValues,
} from './runtimeEnvironment'

// Load env files with fallback layering:
// 1) app-local .env
// 2) app-local .env.local
// 3) workspace root .env
// 4) workspace root .env.local
//
// `dotenv` does not override existing process.env keys by default, so values from
// shell/runtime stay authoritative, app-local values stay highest among files,
// and root files only fill missing keys.
const possibleEnvPaths = [
  resolve(process.cwd(), '.env'),
  resolve(process.cwd(), '.env.local'),
  resolve(__dirname, '../../../../.env'),
  resolve(__dirname, '../../../../.env.local'),
]

for (const envPath of possibleEnvPaths) {
  if (existsSync(envPath)) {
    config({ path: envPath })
  }
}

function normalizeEnvBooleanValue(value: unknown, defaultValue: boolean): unknown {
  if (value === undefined || value === null || value === '') {
    return defaultValue
  }

  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (['1', 'true', 'yes', 'on'].includes(normalized)) {
      return true
    }
    if (['0', 'false', 'no', 'off'].includes(normalized)) {
      return false
    }
  }

  return value
}

const booleanFromEnv = (defaultValue: boolean) =>
  z.preprocess((value) => normalizeEnvBooleanValue(value, defaultValue), z.boolean())

/** Read the generic provider budget gate with the same strict semantics as the validated schema. */
export function isAIProviderBudgetRequired(
  source: { AI_PROVIDER_BUDGET_REQUIRED?: unknown } = process.env
): boolean {
  const parsed = normalizeEnvBooleanValue(source.AI_PROVIDER_BUDGET_REQUIRED, false)
  // Invalid values cannot silently turn a required protection off. Startup validation also
  // reports the bad setting; this runtime reader fails closed if invoked independently.
  return parsed === true || typeof parsed !== 'boolean'
}

/** Optional stable live-mail epoch; malformed or absent config never grants a priority boost. */
export function preparedMailMetadataLiveFrom(
  source: { SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC?: unknown } = process.env
): Date | null {
  const raw = source.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC
  if (typeof raw !== 'string' || !raw) return null
  const instant = new Date(raw)
  if (!Number.isFinite(instant.getTime())) return null
  const canonical = instant.toISOString()
  return raw === canonical || raw === canonical.replace('.000Z', 'Z') ? instant : null
}

const csvFromEnv = () =>
  z.preprocess((value) => {
    if (typeof value !== 'string') {
      return []
    }
    return value
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
  }, z.array(z.string()))

const csvEnumFromEnv = <T extends readonly [string, ...string[]]>(values: T) =>
  z.preprocess(
    (value) => {
      if (typeof value !== 'string') {
        return []
      }
      return value
        .split(',')
        .map((item) => item.trim())
        .filter((item) => item.length > 0)
    },
    z.array(z.enum(values))
  )

export const workerQueueGateValues = [
  'ingest',
  'planner',
  'writer',
  'learner',
  'agentic',
  'workflow',
  'workplanner',
  'evidence_research',
  'ai_employee',
  'ai_employee_chat',
  'ai_employee_proactive',
  'communication_rebuild',
  'heartbeat_tick',
  'connector',
  'spam',
  'gate',
  'enrich',
  'feed',
  'asset_extract',
  'activity_aggregate',
  'object_enrich',
  'prepared_advance',
  'memory_firewall',
  'artifact_render',
] as const

export const heartbeatLaneGateValues = [
  'lagebild.refresh',
  'connector.fetch',
  'email.spam_scan',
  'email.gate',
  'email.enrich',
  'feed.materialize',
  'asset.extract',
  'activity.aggregate',
  'object.enrich',
  'prepared.advance',
  'memory.firewall',
  'artifact.render',
  'automation.schedule_dispatch',
  'task_tool.mutation_repair',
  'ai_employee.runtime_reentry',
  'ai_budget.reservation_expiry',
  'tool_broker.result_retention',
  'integration.sync_run_reaper',
  'work_capture.purge',
  'outbound.send_drain',
  'contacts.waiting_assessor',
] as const

/**
 * `prepared_job.lane` values the `prepared.advance` heartbeat lane may work on.
 *
 * Kept in step with `PREPARED_ADVANCE_WORK_LANES` in `heartbeat/types.ts` by
 * `heartbeat/lanes/preparedAdvanceLane.test.ts`; the two lists are declared separately for the same
 * reason `heartbeatLaneGateValues` and `HEARTBEAT_EXPECTED_LANES` are - this module must not pull a
 * domain module into every consumer of the environment schema.
 */
export const preparedAdvanceWorkLaneGateValues = [
  'prepared.chunk',
  'prepared.embedding',
  'prepared.signal',
  'prepared.retrieval_index',
  'prepared.atomic_unit',
  'prepared.refresh',
  'prepared.object_wiki',
] as const

export type WorkerQueueGateValue = (typeof workerQueueGateValues)[number]
export type HeartbeatLaneGateValue = (typeof heartbeatLaneGateValues)[number]
export type PreparedAdvanceWorkLaneGateValue = (typeof preparedAdvanceWorkLaneGateValues)[number]

/**
 * Environment variable schema
 * All environment variables must match this schema at startup
 */
const envSchemaBase = z.object({
  // Node Environment
  NODE_ENV: z.enum(['development', 'production', 'test']).default('development'),
  // Captured before dotenv loads. Runtime ownership must never come from an env file.
  SARA_RUNTIME_ENVIRONMENT: z.enum(runtimeEnvironmentValues).optional(),

  // Server Configuration
  PORT: z.coerce.number().default(3000),
  HOST: z.string().default('0.0.0.0'),
  LOG_LEVEL: z.enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace']).default('info'),
  // Process-role authority. This is intentionally outside persisted worker runtime settings so a
  // shared database override cannot enable background execution in an API-only Core process.
  SARA_CORE_API_ONLY: booleanFromEnv(false),

  // CORS Configuration
  CORS_ORIGIN: z.string().default('*'),
  HTTPS_ENFORCED: booleanFromEnv(true),

  // Database Configuration
  DATABASE_URL: z.string().url(),
  SUPABASE_URL: z.string().url().optional(),
  SUPABASE_ANON_KEY: z.string().min(1).optional(),
  SUPABASE_SERVICE_ROLE_KEY: z.string().min(1).optional(),
  SUPABASE_JWT_SECRET: z.string().min(1).optional(),
  SUPABASE_JWT_ISSUER: z.string().url().optional(),
  SUPABASE_JWKS_URL: z.string().url().optional(),
  SARA_AUTH_LEGACY_HS256_ENABLED: booleanFromEnv(true),

  // Redis Configuration (BullMQ)
  REDIS_URL: z.string().url().optional(),
  SARA_WORKER_ENABLED_QUEUES: csvEnumFromEnv(workerQueueGateValues).default([]),
  SARA_COMMUNICATION_REBUILD_TENANT_IDS: csvFromEnv().default([]),
  SARA_COMMUNICATION_REBUILD_TENANT_SCOPE_REQUIRED: booleanFromEnv(false),

  EMAIL_GATE_SEMANTIC_SERVICE_BASE_URL: z.string().url().default('http://127.0.0.1:38010'),
  EMAIL_GATE_SEMANTIC_SERVICE_API_KEY: z.string().optional(),

  // OpenAI API
  OPENAI_API_KEY: z.string().min(1).optional(),

  // CoreEngine rollout feature flags
  CORE_ENGINE_ENABLED: booleanFromEnv(true),
  CHAT_COMMAND_ENABLED: booleanFromEnv(true),
  STRICT_COMMAND_SCHEMA: booleanFromEnv(true),
  CORE_ENGINE_CANARY_ENABLED: booleanFromEnv(false),
  CORE_ENGINE_CANARY_TENANT_IDS: csvFromEnv().default([]),
  CORE_ENGINE_CANARY_CHANNELS: csvFromEnv().default([]),
  SARA_BOARD_MEMBERSHIP_MODE: z.enum(['legacy', 'dual_write', 'membership']).default('legacy'),
  // BRD3 entity and typed-field rollout stage. 'legacy' is the whole runtime today: the eight
  // BRD3 tables have no migration yet, so 'read_only' and 'schema' are declared here and are not
  // yet deliverable. The literal list is deliberately not imported from @sara/contracts —
  // env-loader is on the boot path for every consumer of `env`, and pulling the contracts package
  // in for three strings would be a real cost. env.flags.test.ts asserts this enum equals
  // BOARD_ENTITY_SCHEMA_MODES_V1, so the duplication is a checked fact rather than drift.
  SARA_BOARD_ENTITY_SCHEMA_MODE: z.enum(['legacy', 'read_only', 'schema']).default('legacy'),
  CAPABILITY_ENGINE_ENABLED: booleanFromEnv(true),
  CAPABILITY_TS_CORE_TOOL_PROMOTION_ENABLED: booleanFromEnv(false),
  TOOL_BROKER_ENABLED: booleanFromEnv(false),
  CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS: z.coerce.number().int().min(0).default(900_000),
  TOOL_CATALOG_SYNC_ON_STARTUP: booleanFromEnv(true),
  TOOL_BROKER_CONNECTOR_READS_ENABLED: booleanFromEnv(false),
  // Platform emergency switch. Tenant authorization is stored per uConnector
  // connection and remains disabled by default.
  TOOL_BROKER_CONTROLLED_WRITES_API_ENABLED: booleanFromEnv(true),
  TOOL_BROKER_CONTROLLED_WRITES_TENANT_ALLOWLIST: csvFromEnv().default([]),
  CHAT_TOOL_INTENT_RESOLVER_SHADOW_ENABLED: booleanFromEnv(false),
  CHAT_TOOL_INTENT_RESOLVER_ENABLED: booleanFromEnv(false),
  // Absolute lifetime of a cached tenant-access entry. This is the window in which
  // a revoked membership can still be honoured, so the ceiling is deliberately low:
  // it is an access-control path and no operator should be able to configure a long
  // one. `0` disables the cache and restores a database read per request.
  TENANT_ACCESS_CACHE_TTL_MS: z.coerce.number().int().min(0).max(120_000).default(30_000),
  TENANT_ACCESS_CACHE_MAX_ENTRIES: z.coerce.number().int().min(1).max(100_000).default(5_000),
  TOOL_BROKER_SESSIONS_ENABLED: booleanFromEnv(false),
  CANONICAL_AGENT_CONTEXT_BUILDER_V2_ENABLED: booleanFromEnv(false),
  // Test/A-B arm selector for Variant B. A is the default for everyone; only explicit
  // test-account user ids can receive B or C. Never set an owner or live user here.
  VARIANT_B_TEST_USER_ARMS: z.string().default(''),
  VARIANT_B_TEST_USER_IDS: csvFromEnv().default([]),
  VARIANT_B_TEST_ARM: z.string().default(''),
  WORKPLANNER_RESEARCH_ENABLED: booleanFromEnv(false),
  WORKPLANNER_SPECIALIZED_POOLS_ENABLED: booleanFromEnv(false),
  WORKPLANNER_POOL_DATABASE_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  WORKPLANNER_POOL_DATABASE_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  WORKPLANNER_POOL_PREPARATION_GLOBAL_CONCURRENCY: z.coerce
    .number()
    .int()
    .min(1)
    .max(32)
    .default(2),
  WORKPLANNER_POOL_PREPARATION_TENANT_CONCURRENCY: z.coerce
    .number()
    .int()
    .min(1)
    .max(32)
    .default(1),
  WORKPLANNER_POOL_MODEL_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  WORKPLANNER_POOL_MODEL_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(2),
  WORKPLANNER_POOL_SYNTHESIS_GLOBAL_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(1),
  WORKPLANNER_POOL_SYNTHESIS_TENANT_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(1),
  CASE_RESEARCH_ENABLED: booleanFromEnv(false),
  EVIDENCE_DOSSIER_ENABLED: booleanFromEnv(false),
  AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS: z.coerce
    .number()
    .min(5_000)
    .max(3_600_000)
    .default(15_000),
  AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS: z.coerce.number().min(5_000).max(3_600_000).default(45_000),
  AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS: z.coerce
    .number()
    .min(5_000)
    .max(3_600_000)
    .default(120_000),
  AI_EMPLOYEE_CHAT_JOB_HARD_MS: z.coerce.number().min(5_000).max(3_600_000).default(300_000),
  AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS: z.coerce.number().min(5_000).max(3_600_000).default(900_000),
  CHAT_CONTEXT_RELEVANCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.30),
  CHAT_READ_ABSENCE_HINT_THRESHOLD: z.coerce.number().min(0).max(1).default(0.7),
  EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: z.coerce
    .number()
    .min(5_000)
    .max(120_000)
    .default(DEFAULT_EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS),
  EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: z.coerce
    .number()
    .min(5_000)
    .max(120_000)
    .default(DEFAULT_EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS),

  // LinkedIn API
  LINKEDIN_CLIENT_ID: z.string().optional(),
  LINKEDIN_CLIENT_SECRET: z.string().optional(),
  LINKEDIN_REDIRECT_URI: z.string().url().optional(),

  // Security
  JWT_SECRET: z.string().min(32).optional(),
  SESSION_SECRET: z.string().min(32).optional(),

  // Heartbeat Runtime Configuration
  HEARTBEAT_ENABLED: booleanFromEnv(true),
  HEARTBEAT_ENABLED_LANES: csvEnumFromEnv(heartbeatLaneGateValues).default([]),
  HEARTBEAT_INTERVAL_SECONDS: z.coerce.number().min(60).max(300).default(60),
  PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: z.coerce.number().int().min(30_000).max(240_000).default(240_000),
  HEARTBEAT_LEASE_SECONDS: z.coerce.number().min(10).default(120),
  HEARTBEAT_WORKER_ID_PREFIX: z.string().default('heartbeat'),
  HEARTBEAT_BATCH_CONNECTOR: z.coerce.number().min(1).max(1000).default(20),
  HEARTBEAT_BATCH_SPAM: z.coerce.number().min(1).max(1000).default(100),
  HEARTBEAT_BATCH_GATE: z.coerce.number().min(1).max(1000).default(100),
  HEARTBEAT_BATCH_ENRICH: z.coerce.number().min(1).max(1000).default(50),
  HEARTBEAT_BATCH_FEED: z.coerce.number().min(1).max(1000).default(25),
  HEARTBEAT_ASSET_EXTRACT_ENABLED: booleanFromEnv(true),
  HEARTBEAT_ASSET_EXTRACT_BATCH_SIZE: z.coerce.number().min(1).max(1000).default(5),
  HEARTBEAT_ASSET_EXTRACT_OCR_BATCH_SIZE: z.coerce.number().min(0).max(50).default(1),
  HEARTBEAT_ASSET_EXTRACT_WORKER_CONCURRENCY: z.coerce.number().min(1).max(8).default(1),
  SARA_ASSET_PROCESSING_TENANT_IDS: csvFromEnv().default([]),
  SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED: booleanFromEnv(false),
  HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: booleanFromEnv(true),
  HEARTBEAT_ACTIVITY_AGGREGATE_INTERVAL_SECONDS: z.coerce.number().min(60).max(3600).default(60),
  HEARTBEAT_ACTIVITY_AGGREGATE_BATCH_SIZE: z.coerce.number().min(1).max(1000).default(500),
  HEARTBEAT_OBJECT_ENRICH_ENABLED: booleanFromEnv(true),
  HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE: z.coerce.number().min(1).max(1000).default(10),
  HEARTBEAT_OBJECT_ENRICH_WORKER_CONCURRENCY: z.coerce.number().min(1).max(16).default(4),
  HEARTBEAT_OBJECT_ENRICH_MAX_ATTEMPTS: z.coerce.number().min(1).max(20).default(3),
  HEARTBEAT_PREPARED_ADVANCE_BATCH_SIZE: z.coerce.number().min(1).max(100).default(5),
  // Empty means the full default set, never "no lanes": an operator who forgets this variable must
  // not silently shrink what the lane can do (CHAT-018).
  HEARTBEAT_PREPARED_ADVANCE_WORK_LANES: csvEnumFromEnv(preparedAdvanceWorkLaneGateValues).default(
    []
  ),
  HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY: z.coerce.number().min(1).max(8).default(1),
  HEARTBEAT_MEMORY_FIREWALL_ENABLED: booleanFromEnv(false),
  HEARTBEAT_MEMORY_FIREWALL_BATCH_SIZE: z.coerce.number().min(1).max(500).default(10),
  HEARTBEAT_MEMORY_FIREWALL_WORKER_CONCURRENCY: z.coerce.number().min(1).max(8).default(1),
  HEARTBEAT_SPAM_WORKER_CONCURRENCY: z.coerce.number().min(1).max(64).default(2),
  HEARTBEAT_FEED_WORKER_CONCURRENCY: z.coerce.number().min(1).max(16).default(2),
  // PPW-402 artifact render lane. Fail-closed: discovery stays off until the render adapters are
  // wired (registry lookup miss is a real RENDERER_MISSING failure, so an unwired lane must not
  // burn productive artifact work). The claim window is the render watchdog: it must exceed the
  // slowest bounded-Chromium render, and the notice lease stays short because the completion
  // notice is a DB-only step.
  SARA_ARTIFACT_RENDER_LANE_ENABLED: booleanFromEnv(false),
  SARA_ARTIFACT_RENDER_CLAIM_WINDOW_SECONDS: z.coerce.number().min(60).max(3600).default(900),
  SARA_ARTIFACT_RENDER_MAX_SOURCE_BYTES: z.coerce
    .number()
    .min(1024)
    .max(16_777_216)
    .default(262_144),
  SARA_ARTIFACT_RENDER_MAX_OUTPUT_BYTES: z.coerce
    .number()
    .min(16_384)
    .max(1_073_741_824)
    .default(67_108_864),
  HEARTBEAT_ARTIFACT_RENDER_NOTICE_LEASE_SECONDS: z.coerce.number().min(10).max(600).default(60),
  HEARTBEAT_ARTIFACT_RENDER_WORKER_CONCURRENCY: z.coerce.number().min(1).max(4).default(1),
  HEARTBEAT_TENANT_ALLOWLIST: csvFromEnv().default([]),
  HEARTBEAT_ALLOW_ALL_TENANTS: booleanFromEnv(false),
  HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: csvFromEnv().default([]),
  HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: booleanFromEnv(false),
  HEARTBEAT_MAX_ATTEMPTS: z.coerce.number().min(1).max(20).default(5),
  PREPARED_WORK_MAX_AGE_DAYS: z.coerce.number().int().min(1).max(365).default(7),
  HEARTBEAT_RETRY_SCHEDULE_SECONDS: z
    .string()
    .regex(/^\d+(,\d+)*$/, 'Retry schedule must be comma-separated numbers')
    .default('0,120,300,900'),
  HEARTBEAT_TOOLS_PREPARED_ENABLED: booleanFromEnv(true),
  HEARTBEAT_CHAT_PREPARED_READS_ENABLED: booleanFromEnv(true),
  HEARTBEAT_CANARY_TENANT_IDS: csvFromEnv().default([]),
  EMAIL_TRIAGE_ENABLED: booleanFromEnv(false),
  EMAIL_TRIAGE_AI_STEP_ENABLED: booleanFromEnv(false),
  EMAIL_TRIAGE_RSPAMD_ENABLED: booleanFromEnv(false),
  EMAIL_TRIAGE_TRACE_VERBOSE: booleanFromEnv(false),
  EMAIL_TRIAGE_RSPAMD_URL: z.string().url().default('http://127.0.0.1:11333'),
  EMAIL_TRIAGE_RSPAMD_PASSWORD: z.string().optional(),
  EMAIL_TRIAGE_RSPAMD_CONTROLLER_URL: z.string().url().optional(),
  EMAIL_TRIAGE_RSPAMD_CONTROLLER_PASSWORD: z.string().optional(),
  EMAIL_TRIAGE_RSPAMD_TIMEOUT_MS: z.coerce.number().min(1000).max(60000).default(8000),
  EMAIL_TRIAGE_SPAM_THRESHOLD: z.coerce.number().min(0).max(100).default(85),
  EMAIL_TRIAGE_URGENT_THRESHOLD: z.coerce.number().min(0).max(100).default(75),
  EMAIL_TRIAGE_IMPORTANT_THRESHOLD: z.coerce.number().min(0).max(100).default(70),
  EMAIL_TRIAGE_FEED_LIMIT: z.coerce.number().min(10).max(200).default(50),
  // Operator-only activation after the indexed join and prepared-source coverage are proven.
  KNOWLEDGE_CANONICAL_DENSE_ENABLED: booleanFromEnv(false),
  PREPARED_OBJECTS_ENABLED: booleanFromEnv(true),
  PREPARED_OBJECTS_DETERMINISTIC_ENABLED: booleanFromEnv(true),
  PREPARED_OBJECTS_LIGHT_LLM_ENABLED: booleanFromEnv(true),
  PREPARED_OBJECTS_AGENTIC_ENABLED: booleanFromEnv(false),
  MEMORY_FIREWALL_ENABLED: booleanFromEnv(false),
  PREPARED_OBJECTS_EMAIL_AFTER_GATE_ENABLED: booleanFromEnv(true),
  PREPARED_OBJECTS_CALENDAR_REAL_EVENTS_ENABLED: booleanFromEnv(true),
  AI_MODEL_GATEWAY_ENABLED: booleanFromEnv(false),
  AI_TOOL_ADAPTERS_ENABLED: booleanFromEnv(false),
  AI_TOOL_ADAPTER_CANONICAL_AGENT_ENABLED: booleanFromEnv(false),
  AI_DEEPSEEK_THINKING_TOOLS_ENABLED: booleanFromEnv(false),
  AI_OPENAI_RESPONSES_ENABLED: booleanFromEnv(false),
  AI_ANTHROPIC_MESSAGES_ENABLED: booleanFromEnv(false),
  AI_ZAI_ADAPTER_ENABLED: booleanFromEnv(false),
  AI_PROVIDER_TRACE_ENABLED: booleanFromEnv(true),
  AI_PROVIDER_TRACE_STORE_RAW: booleanFromEnv(false),
  AI_PROVIDER_BUDGET_REQUIRED: booleanFromEnv(false),
  SARA_BACKGROUND_PROCESSING_CUTOFF_UTC: z.string().datetime({ offset: false }).optional(),
  // Optional scheduling hint: invalid values disable only the LIVE dependency priority boost.
  SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC: z.string().optional(),
  LEGACY_SYNC_QUEUE_ENABLED: booleanFromEnv(false),
  LEGACY_SYNC_QUEUE_EMERGENCY_ENABLED: booleanFromEnv(false),
  DAM_JOB_RUNNER_ENABLED: booleanFromEnv(true),
  SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED: booleanFromEnv(false),
  DAM_JOB_RUNNER_INTERVAL_MS: z.coerce.number().min(1000).max(3_600_000).default(30_000),
  DAM_JOB_RUNNER_BATCH_SIZE: z.coerce.number().min(1).max(1000).default(3),
})

export const DEMO_ASSET_PROCESSING_TENANT_ID = '00000000-0000-4000-8000-000000000001'
export const DEV_PREVIEW_DAM_PROCESS_NAME = 'sara-core-dev-preview'
export const DEV_PREVIEW_DAM_PROCESSING_CUTOFF_UTC = '2026-09-29T08:20:00Z'

/**
 * Resolve the asset-processing scope from the root-managed runtime identity and effective env.
 * Demo is deliberately pinned to its owner tenant even if a persisted worker override is stale or
 * malformed. Other runtimes retain their existing unscoped behavior unless scope is explicitly
 * required.
 */
export function resolveAssetProcessingTenantScope(input: {
  runtimeEnvironment: (typeof runtimeEnvironmentValues)[number]
  tenantIds?: unknown
  tenantScopeRequired?: unknown
}): string[] | null {
  const requiredValue = normalizeEnvBooleanValue(input.tenantScopeRequired, false)
  if (typeof requiredValue !== 'boolean') {
    throw new Error('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED must be a boolean.')
  }

  let tenantIds: string[]
  if (Array.isArray(input.tenantIds)) {
    if (input.tenantIds.some((value) => typeof value !== 'string')) {
      throw new Error('SARA_ASSET_PROCESSING_TENANT_IDS must contain only tenant strings.')
    }
    tenantIds = input.tenantIds.map((value) => (value as string).trim())
  } else if (typeof input.tenantIds === 'string') {
    const rawTenantIds = input.tenantIds.trim()
    tenantIds = rawTenantIds ? rawTenantIds.split(',').map((value) => value.trim()) : []
  } else if (input.tenantIds === undefined || input.tenantIds === null || input.tenantIds === '') {
    tenantIds = []
  } else {
    throw new Error('SARA_ASSET_PROCESSING_TENANT_IDS must be a comma-separated tenant list.')
  }
  if (tenantIds.some((tenantId) => tenantId.length === 0)) {
    throw new Error('SARA_ASSET_PROCESSING_TENANT_IDS cannot contain an empty tenant.')
  }

  if (input.runtimeEnvironment === 'demo') {
    if (
      requiredValue !== true ||
      tenantIds.length !== 1 ||
      tenantIds[0] !== DEMO_ASSET_PROCESSING_TENANT_ID
    ) {
      throw new Error(
        'Demo asset processing requires exactly the owner tenant and an explicit required scope.'
      )
    }
    return [DEMO_ASSET_PROCESSING_TENANT_ID]
  }

  if (requiredValue && tenantIds.length === 0) {
    throw new Error('A required asset-processing tenant scope cannot be empty.')
  }
  return tenantIds.length ? [...new Set(tenantIds)] : null
}

/**
 * The local Dev-preview Core opt-in is a narrow exception to a shared persisted DAM=false value.
 * Its process identity is captured before dotenv is loaded, and every data fence must be present
 * in the rendered process environment. App, worker, Demo, API-only Core, and malformed or partial
 * configurations all retain the persisted setting unchanged.
 */
export function isDevPreviewDamRunnerOptIn(input: {
  runtimeEnvironment?: unknown
  processName?: unknown
  apiOnly?: unknown
  enabled?: unknown
  tenantIds?: unknown
  tenantScopeRequired?: unknown
  cutoff?: unknown
}): boolean {
  if (
    input.runtimeEnvironment !== 'dev' ||
    input.processName !== DEV_PREVIEW_DAM_PROCESS_NAME ||
    normalizeEnvBooleanValue(input.apiOnly, false) !== false ||
    normalizeEnvBooleanValue(input.enabled, false) !== true ||
    normalizeEnvBooleanValue(input.tenantScopeRequired, false) !== true ||
    input.cutoff !== DEV_PREVIEW_DAM_PROCESSING_CUTOFF_UTC
  ) {
    return false
  }

  try {
    const tenantIds = resolveAssetProcessingTenantScope({
      runtimeEnvironment: 'dev',
      tenantIds: input.tenantIds,
      tenantScopeRequired: input.tenantScopeRequired,
    })
    return tenantIds?.length === 1 && tenantIds[0] === DEMO_ASSET_PROCESSING_TENANT_ID
  } catch {
    return false
  }
}

const envSchema = envSchemaBase.superRefine((values, context) => {
  for (const [pool, global, tenant] of [
    [
      'DATABASE',
      values.WORKPLANNER_POOL_DATABASE_GLOBAL_CONCURRENCY,
      values.WORKPLANNER_POOL_DATABASE_TENANT_CONCURRENCY,
    ],
    [
      'PREPARATION',
      values.WORKPLANNER_POOL_PREPARATION_GLOBAL_CONCURRENCY,
      values.WORKPLANNER_POOL_PREPARATION_TENANT_CONCURRENCY,
    ],
    [
      'MODEL',
      values.WORKPLANNER_POOL_MODEL_GLOBAL_CONCURRENCY,
      values.WORKPLANNER_POOL_MODEL_TENANT_CONCURRENCY,
    ],
    [
      'SYNTHESIS',
      values.WORKPLANNER_POOL_SYNTHESIS_GLOBAL_CONCURRENCY,
      values.WORKPLANNER_POOL_SYNTHESIS_TENANT_CONCURRENCY,
    ],
  ] as const) {
    if (tenant > global) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: [`WORKPLANNER_POOL_${pool}_TENANT_CONCURRENCY`],
        message: 'Per-tenant WorkPlanner pool concurrency cannot exceed the global limit.',
      })
    }
  }
})

/**
 * Validate environment variables at startup
 */
function validateEnv(): z.infer<typeof envSchema> {
  try {
    const runtimeEnvironment = getCapturedRuntimeEnvironmentIfPresent()
    const parsed = envSchema.parse({
      ...process.env,
      SARA_RUNTIME_ENVIRONMENT: runtimeEnvironment,
    })
    // An internal task start guard: before any query, a Demo process must not point at production.
    assertDemoNotOnProduction(runtimeEnvironment, process.env)
    return parsed
  } catch (error) {
    // `error instanceof z.ZodError`, not a property probe. The probe this replaces tested for
    // `errors`, which zod 4 does not have - it reports `issues` - so the branch never ran and the
    // controlled exit it guards never fired. An operator with a broken configuration got a raw
    // ZodError stack instead of the four lines below naming the variable at fault. The message was
    // written; nothing ever reached it.
    if (error instanceof z.ZodError) {
      console.error('❌ Invalid environment configuration:')
      for (const issue of error.issues) {
        console.error(`   - ${issue.path.join('.')}: ${issue.message}`)
      }

      console.error('\n💡 Tip: Copy .env.example to .env and fill in the required values')
      process.exit(1)
    }
    throw error
  }
}

let cachedEnv: z.infer<typeof envSchema> | null = null

/** The validated environment, computed on first call and memoised for every later one. */
export function loadEnv(): z.infer<typeof envSchema> {
  if (cachedEnv === null) {
    cachedEnv = validateEnv()
  }
  return cachedEnv
}

/** The validated environment's type, for consumers that need it without the value. */
export type ValidatedEnvironment = z.infer<typeof envSchema>
