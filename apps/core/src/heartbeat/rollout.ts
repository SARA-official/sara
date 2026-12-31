import { createHash } from 'node:crypto'
import type { Expression, ExpressionBuilder, SqlBool } from 'kysely'
import { z } from 'zod'
import type { Database } from '../config/database'
import {
  DEMO_ASSET_PROCESSING_TENANT_ID,
  resolveAssetProcessingTenantScope,
} from '../config/env-loader'
import type { RuntimeEnvironment } from '../config/runtimeEnvironment'

export const HEARTBEAT_EMAIL_CANARY_SETTING_KEY = 'heartbeat.email_canary' as const
export const HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY = 'newest_spam_pending_v1' as const
export const HEARTBEAT_EMAIL_CANARY_DEFAULT_COHORT_SIZE = 25
export const HEARTBEAT_EMAIL_CANARY_MAX_COHORT_SIZE = 50
export const HEARTBEAT_EMAIL_CANARY_DEFAULT_TTL_SECONDS = 2 * 60 * 60
export const HEARTBEAT_EMAIL_CANARY_MAX_TTL_SECONDS = 2 * 60 * 60
export const HEARTBEAT_EMAIL_CANARY_MIN_TTL_SECONDS = 60

export const heartbeatEmailCanaryStages = ['spam', 'gate', 'enrich', 'feed'] as const
export type HeartbeatEmailCanaryStage = (typeof heartbeatEmailCanaryStages)[number]
export type HeartbeatEmailCanaryStatus =
  | 'absent'
  | 'prepared'
  | 'active'
  | 'expired'
  | 'killed'
  | 'invalid'

const heartbeatEmailCanaryOperationBase = {
  operation_id: z.string().uuid(),
  expected_revision: z.number().int().nonnegative(),
  reason: z.string().trim().min(3).max(500),
}

export const heartbeatEmailCanaryOperationSchema = z.discriminatedUnion('operation', [
  z
    .object({
      ...heartbeatEmailCanaryOperationBase,
      operation: z.literal('prepare'),
      target_tenant_id: z.string().uuid(),
      cohort_size: z
        .number()
        .int()
        .min(1)
        .max(HEARTBEAT_EMAIL_CANARY_MAX_COHORT_SIZE)
        .default(HEARTBEAT_EMAIL_CANARY_DEFAULT_COHORT_SIZE),
      ttl_seconds: z
        .number()
        .int()
        .min(HEARTBEAT_EMAIL_CANARY_MIN_TTL_SECONDS)
        .max(HEARTBEAT_EMAIL_CANARY_MAX_TTL_SECONDS)
        .default(HEARTBEAT_EMAIL_CANARY_DEFAULT_TTL_SECONDS),
    })
    .strict(),
  z
    .object({
      ...heartbeatEmailCanaryOperationBase,
      operation: z.literal('activate'),
    })
    .strict(),
  z
    .object({
      ...heartbeatEmailCanaryOperationBase,
      operation: z.literal('promote'),
      stage: z.enum(['gate', 'enrich', 'feed']),
    })
    .strict(),
  z
    .object({
      ...heartbeatEmailCanaryOperationBase,
      operation: z.literal('kill'),
    })
    .strict(),
])

export type HeartbeatEmailCanaryOperation = z.infer<typeof heartbeatEmailCanaryOperationSchema>

const heartbeatEmailCanaryStageSchema = z.enum(heartbeatEmailCanaryStages)
const operationHistoryEntrySchema = z
  .object({
    operation_id: z.string().uuid(),
    request_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    operation: z.enum(['prepare', 'activate', 'promote', 'kill']),
    applied_revision: z.number().int().positive(),
    applied_at: z.string().datetime({ offset: true }),
  })
  .strict()

const heartbeatEmailCanaryStoredValueSchema = z
  .object({
    version: z.literal(1),
    rollout_id: z.string().uuid(),
    status: z.enum(['prepared', 'active', 'killed']),
    target_tenant_id: z.string().uuid(),
    selection_policy: z.literal(HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY),
    message_ids: z.array(z.string().uuid()).min(1).max(HEARTBEAT_EMAIL_CANARY_MAX_COHORT_SIZE),
    cohort_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
    stage_ceiling: heartbeatEmailCanaryStageSchema,
    prepared_at: z.string().datetime({ offset: true }),
    activated_at: z.string().datetime({ offset: true }).nullable(),
    expires_at: z.string().datetime({ offset: true }),
    killed_at: z.string().datetime({ offset: true }).nullable(),
    operation_history: z.array(operationHistoryEntrySchema).min(1),
  })
  .strict()
  .superRefine((value, context) => {
    if (new Set(value.message_ids).size !== value.message_ids.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['message_ids'],
        message: 'The canary cohort must contain unique message IDs.',
      })
    }
    if (value.cohort_hash !== hashHeartbeatEmailCanaryCohort(value.message_ids)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['cohort_hash'],
        message: 'The canary cohort hash does not match its immutable message IDs.',
      })
    }
    if (
      new Set(value.operation_history.map((entry) => entry.operation_id)).size !==
      value.operation_history.length
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['operation_history'],
        message: 'Operation IDs must remain unique within the canary record.',
      })
    }
    const preparedAt = Date.parse(value.prepared_at)
    const expiresAt = Date.parse(value.expires_at)
    if (expiresAt <= preparedAt) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expires_at'],
        message: 'The canary expiry must be after preparation.',
      })
    }
    if (expiresAt > preparedAt + HEARTBEAT_EMAIL_CANARY_MAX_TTL_SECONDS * 1000) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['expires_at'],
        message: 'The canary expiry cannot extend beyond two hours after preparation.',
      })
    }
    if (value.status === 'prepared') {
      if (
        value.stage_ceiling !== 'spam' ||
        value.activated_at !== null ||
        value.killed_at !== null
      ) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['status'],
          message: 'A prepared canary must remain inactive at the spam ceiling.',
        })
      }
    } else if (value.status === 'active') {
      if (value.activated_at === null || value.killed_at !== null) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['status'],
          message: 'An active canary requires activation and cannot be killed.',
        })
      }
    } else if (value.killed_at === null) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['killed_at'],
        message: 'A killed canary requires a terminal kill timestamp.',
      })
    }
  })

export type HeartbeatEmailCanaryStoredValueV1 = z.infer<
  typeof heartbeatEmailCanaryStoredValueSchema
>

export function parseHeartbeatEmailCanaryStoredValue(
  value: unknown
): HeartbeatEmailCanaryStoredValueV1 | null {
  const parsed = heartbeatEmailCanaryStoredValueSchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export interface HeartbeatEmailCanarySettingRecord {
  value: unknown
  revision: number
  updatedAt: Date | string
}

export interface HeartbeatEmailCanarySnapshot {
  readonly version: 1
  readonly revision: number
  readonly status: HeartbeatEmailCanaryStatus
  readonly rolloutId: string | null
  readonly targetTenantId: string | null
  readonly selectionPolicy: typeof HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY | null
  readonly stageCeiling: HeartbeatEmailCanaryStage | null
  readonly cohortHash: string | null
  readonly cohortSize: number
  /** Runtime-only exact membership. Never include this field in general health output. */
  readonly messageIds: readonly string[]
  readonly preparedAt: string | null
  readonly activatedAt: string | null
  readonly expiresAt: string | null
  readonly killedAt: string | null
  readonly updatedAt: string | null
  readonly invalidReason: 'stored_record_invalid' | 'settings_unavailable' | null
}

export type HeartbeatEmailCanaryDiscoveryScope =
  | {
      readonly mode: 'unrestricted'
      readonly targetTenantId: null
      readonly messageIds: readonly []
    }
  | {
      readonly mode: 'block_all'
      readonly targetTenantId: null
      readonly messageIds: readonly []
    }
  | {
      readonly mode: 'target_blocked'
      readonly targetTenantId: string
      readonly messageIds: readonly []
    }
  | {
      readonly mode: 'target_cohort'
      readonly targetTenantId: string
      readonly messageIds: readonly string[]
    }

export interface HeartbeatEmailCanaryHealthSummary {
  version: 1
  revision: number
  status: HeartbeatEmailCanaryStatus
  rollout_id: string | null
  target_tenant_id: string | null
  selection_policy: typeof HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY | null
  stage_ceiling: HeartbeatEmailCanaryStage | null
  cohort_hash: string | null
  cohort_size: number
  prepared_at: string | null
  activated_at: string | null
  expires_at: string | null
  killed_at: string | null
  updated_at: string | null
  invalid_reason: 'stored_record_invalid' | 'settings_unavailable' | null
}

const heartbeatEmailCanaryHealthSummarySchema = z
  .object({
    version: z.literal(1),
    revision: z.number().int().nonnegative(),
    status: z.enum(['absent', 'prepared', 'active', 'expired', 'killed', 'invalid']),
    rollout_id: z.string().uuid().nullable(),
    target_tenant_id: z.string().uuid().nullable(),
    selection_policy: z.literal(HEARTBEAT_EMAIL_CANARY_SELECTION_POLICY).nullable(),
    stage_ceiling: heartbeatEmailCanaryStageSchema.nullable(),
    cohort_hash: z
      .string()
      .regex(/^sha256:[a-f0-9]{64}$/)
      .nullable(),
    cohort_size: z.number().int().nonnegative().max(HEARTBEAT_EMAIL_CANARY_MAX_COHORT_SIZE),
    prepared_at: z.string().datetime({ offset: true }).nullable(),
    activated_at: z.string().datetime({ offset: true }).nullable(),
    expires_at: z.string().datetime({ offset: true }).nullable(),
    killed_at: z.string().datetime({ offset: true }).nullable(),
    updated_at: z.string().datetime({ offset: true }).nullable(),
    invalid_reason: z.enum(['stored_record_invalid', 'settings_unavailable']).nullable(),
  })
  .strict()

const stageRank = new Map<HeartbeatEmailCanaryStage, number>(
  heartbeatEmailCanaryStages.map((stage, index) => [stage, index])
)

export function hashHeartbeatEmailCanaryCohort(messageIds: readonly string[]): string {
  return `sha256:${createHash('sha256').update(JSON.stringify(messageIds)).digest('hex')}`
}

function toIsoOrNull(value: Date | string | null | undefined): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value !== 'string') return null
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null
}

function extractValidTargetTenantId(value: unknown): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const candidate = (value as Record<string, unknown>).target_tenant_id
  const result = z.string().uuid().safeParse(candidate)
  return result.success ? result.data : null
}

function freezeSnapshot(snapshot: HeartbeatEmailCanarySnapshot): HeartbeatEmailCanarySnapshot {
  Object.freeze(snapshot.messageIds)
  return Object.freeze(snapshot)
}

/** Stable, content-free authority used when the canonical settings read is unavailable. */
export const HEARTBEAT_EMAIL_CANARY_SETTINGS_UNAVAILABLE_SNAPSHOT = freezeSnapshot({
  version: 1,
  revision: 0,
  status: 'invalid',
  rolloutId: null,
  targetTenantId: null,
  selectionPolicy: null,
  stageCeiling: null,
  cohortHash: null,
  cohortSize: 0,
  messageIds: [],
  preparedAt: null,
  activatedAt: null,
  expiresAt: null,
  killedAt: null,
  updatedAt: null,
  invalidReason: 'settings_unavailable',
})

export function resolveHeartbeatEmailCanarySnapshot(
  record: HeartbeatEmailCanarySettingRecord | null,
  now: Date = new Date()
): HeartbeatEmailCanarySnapshot {
  if (!record) {
    return freezeSnapshot({
      version: 1,
      revision: 0,
      status: 'absent',
      rolloutId: null,
      targetTenantId: null,
      selectionPolicy: null,
      stageCeiling: null,
      cohortHash: null,
      cohortSize: 0,
      messageIds: [],
      preparedAt: null,
      activatedAt: null,
      expiresAt: null,
      killedAt: null,
      updatedAt: null,
      invalidReason: null,
    })
  }

  const value = parseHeartbeatEmailCanaryStoredValue(record.value)
  if (!value) {
    return freezeSnapshot({
      version: 1,
      revision: record.revision,
      status: 'invalid',
      rolloutId: null,
      targetTenantId: extractValidTargetTenantId(record.value),
      selectionPolicy: null,
      stageCeiling: null,
      cohortHash: null,
      cohortSize: 0,
      messageIds: [],
      preparedAt: null,
      activatedAt: null,
      expiresAt: null,
      killedAt: null,
      updatedAt: toIsoOrNull(record.updatedAt),
      invalidReason: 'stored_record_invalid',
    })
  }

  const status: HeartbeatEmailCanaryStatus =
    value.status === 'killed'
      ? 'killed'
      : now.getTime() >= Date.parse(value.expires_at)
        ? 'expired'
        : value.status

  return freezeSnapshot({
    version: 1,
    revision: record.revision,
    status,
    rolloutId: value.rollout_id,
    targetTenantId: value.target_tenant_id,
    selectionPolicy: value.selection_policy,
    stageCeiling: value.stage_ceiling,
    cohortHash: value.cohort_hash,
    cohortSize: value.message_ids.length,
    messageIds: [...value.message_ids],
    preparedAt: value.prepared_at,
    activatedAt: value.activated_at,
    expiresAt: value.expires_at,
    killedAt: value.killed_at,
    updatedAt: toIsoOrNull(record.updatedAt),
    invalidReason: null,
  })
}

export function isHeartbeatEmailCanaryStageAdmitted(
  snapshot: HeartbeatEmailCanarySnapshot,
  stage: HeartbeatEmailCanaryStage
): boolean {
  if (snapshot.status !== 'active' || snapshot.stageCeiling === null) return false
  return (
    (stageRank.get(stage) ?? Number.POSITIVE_INFINITY) <=
    (stageRank.get(snapshot.stageCeiling) ?? -1)
  )
}

export function resolveHeartbeatEmailCanaryDiscoveryScope(
  snapshot: HeartbeatEmailCanarySnapshot,
  stage: HeartbeatEmailCanaryStage
): HeartbeatEmailCanaryDiscoveryScope {
  if (snapshot.status === 'absent') {
    return Object.freeze({
      mode: 'unrestricted',
      targetTenantId: null,
      messageIds: [] as readonly [],
    })
  }
  if (snapshot.targetTenantId === null) {
    return Object.freeze({
      mode: 'block_all',
      targetTenantId: null,
      messageIds: [] as readonly [],
    })
  }
  if (!isHeartbeatEmailCanaryStageAdmitted(snapshot, stage)) {
    return Object.freeze({
      mode: 'target_blocked',
      targetTenantId: snapshot.targetTenantId,
      messageIds: [] as readonly [],
    })
  }
  return Object.freeze({
    mode: 'target_cohort',
    targetTenantId: snapshot.targetTenantId,
    messageIds: snapshot.messageIds,
  })
}

export function toHeartbeatEmailCanaryHealthSummary(
  snapshot: HeartbeatEmailCanarySnapshot
): HeartbeatEmailCanaryHealthSummary {
  return {
    version: 1,
    revision: snapshot.revision,
    status: snapshot.status,
    rollout_id: snapshot.rolloutId,
    target_tenant_id: snapshot.targetTenantId,
    selection_policy: snapshot.selectionPolicy,
    stage_ceiling: snapshot.stageCeiling,
    cohort_hash: snapshot.cohortHash,
    cohort_size: snapshot.cohortSize,
    prepared_at: snapshot.preparedAt,
    activated_at: snapshot.activatedAt,
    expires_at: snapshot.expiresAt,
    killed_at: snapshot.killedAt,
    updated_at: snapshot.updatedAt,
    invalid_reason: snapshot.invalidReason,
  }
}

/**
 * Re-validates persisted health JSON at the diagnostics boundary. Historical or malformed rows
 * fail closed to `null`; unknown fields such as exact message IDs are never reflected.
 */
export function parseHeartbeatEmailCanaryHealthSummary(
  value: unknown
): HeartbeatEmailCanaryHealthSummary | null {
  const parsed = heartbeatEmailCanaryHealthSummarySchema.safeParse(value)
  return parsed.success ? parsed.data : null
}

export function parseTenantAllowlist(raw?: string | null): Set<string> {
  if (!raw) return new Set()
  return new Set(
    raw
      .split(',')
      .map((item) => item.trim())
      .filter((item) => item.length > 0)
  )
}

export function parseBooleanishEnv(raw?: string | null): boolean {
  return ['1', 'true', 'yes', 'on'].includes((raw ?? '').trim().toLowerCase())
}

export function readHeartbeatTenantRolloutGate(
  envSource: Pick<
    NodeJS.ProcessEnv,
    'HEARTBEAT_TENANT_ALLOWLIST' | 'HEARTBEAT_ALLOW_ALL_TENANTS'
  > = process.env
): {
  tenantAllowlist: Set<string>
  allowAllTenants: boolean
  defaultDenied: boolean
} {
  const tenantAllowlist = parseTenantAllowlist(envSource.HEARTBEAT_TENANT_ALLOWLIST)
  const allowAllTenants = parseBooleanishEnv(envSource.HEARTBEAT_ALLOW_ALL_TENANTS)
  return {
    tenantAllowlist,
    allowAllTenants,
    defaultDenied: tenantAllowlist.size === 0 && !allowAllTenants,
  }
}

/**
 * Admit Demo's explicit finite tenant allowlist, with its bound owner first.
 *
 * The owner binding is rendered from the Demo runtime contract through the existing
 * asset-processing scope env. Reusing its strict resolver means a missing, broadened, or
 * mismatched binding fails closed before a Demo lane can discover work. App and Dev retain the
 * exact configured gate object and behavior.
 */
export function resolveHeartbeatTenantGateForRuntime(
  runtimeEnvironment: RuntimeEnvironment,
  configuredGate: ReturnType<typeof readHeartbeatTenantRolloutGate>
): ReturnType<typeof readHeartbeatTenantRolloutGate> {
  if (runtimeEnvironment !== 'demo') return configuredGate

  const ownerTenantScope = resolveAssetProcessingTenantScope({
    runtimeEnvironment,
    tenantIds: process.env.SARA_ASSET_PROCESSING_TENANT_IDS,
    tenantScopeRequired: process.env.SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED,
  })
  const ownerTenantId = ownerTenantScope?.[0]
  if (ownerTenantScope?.length !== 1 || ownerTenantId !== DEMO_ASSET_PROCESSING_TENANT_ID) {
    throw new Error('Demo Heartbeat work requires the explicit owner-tenant runtime binding.')
  }

  const ownerIsAdmitted =
    !configuredGate.defaultDenied &&
    (configuredGate.allowAllTenants || configuredGate.tenantAllowlist.has(ownerTenantId))
  return {
    tenantAllowlist: ownerIsAdmitted
      ? new Set([ownerTenantId, ...configuredGate.tenantAllowlist])
      : new Set(),
    allowAllTenants: false,
    defaultDenied: !ownerIsAdmitted,
  }
}

const unrestrictedHeartbeatEmailCanaryDiscoveryScope: HeartbeatEmailCanaryDiscoveryScope =
  Object.freeze({
    mode: 'unrestricted',
    targetTenantId: null,
    messageIds: [] as readonly [],
  })

/**
 * Direct lane tests and non-canonical callers historically omit the snapshot. Production TickJob
 * always supplies one; omission retains the pre-canary legacy tenant gate rather than inventing a
 * second settings read inside a lane.
 */
export function resolveHeartbeatEmailCanaryLaneDiscoveryScope(
  snapshot: HeartbeatEmailCanarySnapshot | undefined,
  stage: HeartbeatEmailCanaryStage
): HeartbeatEmailCanaryDiscoveryScope {
  return snapshot
    ? resolveHeartbeatEmailCanaryDiscoveryScope(snapshot, stage)
    : unrestrictedHeartbeatEmailCanaryDiscoveryScope
}

export function isHeartbeatEmailCanaryDiscoveryEmpty(
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>,
  scope: HeartbeatEmailCanaryDiscoveryScope
): boolean {
  if (scope.mode === 'block_all') return true
  if (scope.mode === 'target_cohort' && scope.messageIds.length > 0) return false
  return tenantGate.defaultDenied
}

/**
 * The tenants a mail lane may touch, decided before any tenant is asked for work; null means all.
 *
 * Never narrower than `heartbeatEmailCanaryDiscoveryPredicate`, which still fences every message:
 * a blocked canary target stays listed under allow-all, because there the predicate refuses it.
 */
export function heartbeatEmailLaneTenants(input: {
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>
  emailCanaryScope: HeartbeatEmailCanaryDiscoveryScope
  demoOwnerTenantId: string | null
  denied: boolean
}): ReadonlySet<string> | null {
  const { tenantGate, emailCanaryScope: scope, demoOwnerTenantId } = input
  if (input.denied || scope.mode === 'block_all') return new Set()
  let allowed: Set<string> | null = null
  if (!tenantGate.allowAllTenants) {
    allowed = new Set(tenantGate.tenantAllowlist)
    if (scope.mode !== 'unrestricted') {
      if (scope.mode === 'target_cohort' && scope.messageIds.length > 0) allowed.add(scope.targetTenantId)
      else allowed.delete(scope.targetTenantId)
    }
  }
  if (!demoOwnerTenantId) return allowed
  return new Set(!allowed || allowed.has(demoOwnerTenantId) ? [demoOwnerTenantId] : [])
}

/**
 * Canonical COM-007 SQL fence for every bounded `email_message` discovery query.
 *
 * The target tenant is removed from the legacy branch even under allow-all, then re-admitted only
 * through the exact active cohort. Callers must attach this expression before their discovery
 * `LIMIT`; filtering fetched rows in TypeScript would permit non-cohort saturation and starvation.
 */
export function heartbeatEmailCanaryDiscoveryPredicate(
  eb: ExpressionBuilder<Database, 'email_message'>,
  tenantGate: ReturnType<typeof readHeartbeatTenantRolloutGate>,
  scope: HeartbeatEmailCanaryDiscoveryScope
): Expression<SqlBool> {
  const legacyTenantPredicate: Expression<SqlBool> = tenantGate.allowAllTenants
    ? eb.val(true)
    : tenantGate.tenantAllowlist.size > 0
      ? eb('tenant_id', 'in', Array.from(tenantGate.tenantAllowlist))
      : eb.val(false)

  if (scope.mode === 'unrestricted') return legacyTenantPredicate
  if (scope.mode === 'block_all') return eb.val(false)

  const legacyNonTarget = eb.and([
    legacyTenantPredicate,
    eb('tenant_id', '!=', scope.targetTenantId),
  ])
  if (scope.mode === 'target_blocked' || scope.messageIds.length === 0) {
    return legacyNonTarget
  }

  return eb.or([
    legacyNonTarget,
    eb.and([eb('tenant_id', '=', scope.targetTenantId), eb('id', 'in', [...scope.messageIds])]),
  ])
}

/**
 * PreparedEvidence lanes use an isolated rollout gate. Enabling a canary for
 * extraction or enrichment must not narrow existing connector/email traffic
 * that shares the generic Heartbeat tenant gate.
 */
export function readPreparedWorkTenantRolloutGate(
  envSource: Pick<
    NodeJS.ProcessEnv,
    'HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST' | 'HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS'
  > = process.env
): {
  tenantAllowlist: Set<string>
  allowAllTenants: boolean
  defaultDenied: boolean
} {
  const tenantAllowlist = parseTenantAllowlist(envSource.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST)
  const allowAllTenants = parseBooleanishEnv(envSource.HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS)
  return {
    tenantAllowlist,
    allowAllTenants,
    defaultDenied: tenantAllowlist.size === 0 && !allowAllTenants,
  }
}

/**
 * Historical semantic source backfill uses its own isolated gate for the same reason the Prepared
 * Work lanes do, one step further: enabling Prepared Work for a tenant must not silently start a
 * bounded historical sweep over that tenant's past sources. Both gates must allow a tenant before
 * any backfill runs for it, and this one is default-denied (KNO-008).
 */
export function readSemanticSourceBackfillRolloutGate(envSource: NodeJS.ProcessEnv = process.env): {
  tenantAllowlist: Set<string>
  allowAllTenants: boolean
  defaultDenied: boolean
} {
  const tenantAllowlist = parseTenantAllowlist(
    envSource.HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_TENANT_ALLOWLIST
  )
  const allowAllTenants = parseBooleanishEnv(
    envSource.HEARTBEAT_SEMANTIC_SOURCE_BACKFILL_ALLOW_ALL_TENANTS
  )
  return {
    tenantAllowlist,
    allowAllTenants,
    defaultDenied: tenantAllowlist.size === 0 && !allowAllTenants,
  }
}

export function isTenantAllowedByCanary(input: {
  tenantId: string
  allowlistRaw?: string | null
}): boolean {
  const allowlist = parseTenantAllowlist(input.allowlistRaw)
  if (allowlist.size === 0) {
    return true
  }
  return allowlist.has(input.tenantId)
}
