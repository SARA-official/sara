import { createHash, randomUUID } from 'node:crypto'
import { Kysely, sql } from 'kysely'
import { getDatabase, type Database } from '../../config/database'

export const OBJECT_PROMPT_BACKFILL_POLICY_KEY = 'object_prompt_backfill_policy'
export const TENANT_OBJECT_PROMPT_BACKFILL_POLICY_SETTINGS_PATH = [
  'object_ai',
  'prompt_backfill_policy_v1',
] as const

export const PROMPT_BACKFILL_SCOPE_KEYS = [
  'email_message',
  'email_thread',
  'calendar_event',
  'asset',
  'note',
  'task',
] as const

export type PromptBackfillScopeKey = (typeof PROMPT_BACKFILL_SCOPE_KEYS)[number]

export const PROMPT_BACKFILL_OBJECT_FAMILY_KEYS = [
  'task',
  'note',
  'contact',
  'company',
  'initiative',
  'initiative_goal',
  'initiative_deliverable',
  'ai_proposal',
  'agent_todo',
  'calendar_event',
  'email_message',
  'email_thread',
  'asset',
] as const

export type PromptBackfillObjectFamilyKey = (typeof PROMPT_BACKFILL_OBJECT_FAMILY_KEYS)[number]

export const CALENDAR_RECURRENCE_METADATA_POLICIES = [
  'per_occurrence_with_series_cache',
  'per_occurrence_only',
] as const

export type CalendarRecurrenceMetadataPolicy =
  (typeof CALENDAR_RECURRENCE_METADATA_POLICIES)[number]

export const CALENDAR_NEW_DATASET_TRIGGERS = [
  'title_changed',
  'description_changed',
  'attendees_changed',
  'time_changed',
  'location_changed',
  'status_changed',
  'attachments_changed',
  'notes_changed',
  'source_hash_changed',
] as const

export type CalendarNewDatasetTrigger = (typeof CALENDAR_NEW_DATASET_TRIGGERS)[number]

export interface PromptBackfillScopeSetting {
  enabled: boolean
  lookback_months: number
}

export interface TenantPromptBackfillScopeSetting {
  enabled: boolean
  max_lookback_months: number
}

export interface ObjectPromptBackfillPolicySettings {
  enabled: boolean
  prompt_1_canary_enabled: boolean
  prompt_2_canary_enabled: boolean
  historical_runs_enabled: boolean
  dry_run_required: boolean
  require_review_before_live: boolean
  max_jobs_per_day: number
  max_cost_units_per_day: number
  include_raw_source_by_default: boolean
  skip_when_metadata_safe: boolean
  object_scopes: Record<PromptBackfillScopeKey, PromptBackfillScopeSetting>
  calendar: {
    recurrence_metadata_policy: CalendarRecurrenceMetadataPolicy
    reuse_when_fingerprint_unchanged: boolean
    tie_notes_to_event_instance: boolean
    create_new_dataset_on: CalendarNewDatasetTrigger[]
  }
}

export interface TenantObjectPromptBackfillPolicySettings {
  enabled: boolean
  allow_prompt_1_canary: boolean
  allow_prompt_2_canary: boolean
  allow_historical_runs: boolean
  dry_run_required: boolean
  require_review_before_live: boolean
  max_jobs_per_day: number
  max_cost_units_per_day: number
  allow_raw_source_by_default: boolean
  skip_when_metadata_safe: boolean
  object_scopes: Record<PromptBackfillObjectFamilyKey, TenantPromptBackfillScopeSetting>
  calendar: {
    recurrence_metadata_policy: CalendarRecurrenceMetadataPolicy
    reuse_when_fingerprint_unchanged: boolean
    tie_notes_to_event_instance: boolean
    required_new_dataset_on: CalendarNewDatasetTrigger[]
  }
}

export interface EffectivePromptBackfillScopeSetting {
  enabled: boolean
  tenant_enabled: boolean
  user_enabled: boolean
  user_configurable: boolean
  lookback_months: number
  tenant_max_lookback_months: number
  capped_by_tenant: boolean
}

export interface EffectiveObjectPromptBackfillPolicySettings {
  enabled: boolean
  tenant_enabled: boolean
  user_enabled: boolean
  prompt_1_canary_enabled: boolean
  prompt_2_canary_enabled: boolean
  historical_runs_enabled: boolean
  dry_run_required: boolean
  require_review_before_live: boolean
  max_jobs_per_day: number
  max_cost_units_per_day: number
  include_raw_source_by_default: boolean
  skip_when_metadata_safe: boolean
  object_scopes: Record<PromptBackfillObjectFamilyKey, EffectivePromptBackfillScopeSetting>
  calendar: {
    recurrence_metadata_policy: CalendarRecurrenceMetadataPolicy
    reuse_when_fingerprint_unchanged: boolean
    tie_notes_to_event_instance: boolean
    create_new_dataset_on: CalendarNewDatasetTrigger[]
  }
}

export interface ObjectPromptBackfillEstimateRow {
  object_type: PromptBackfillObjectFamilyKey
  enabled: boolean
  tenant_enabled: boolean
  user_enabled: boolean
  user_configurable: boolean
  lookback_months: number
  tenant_max_lookback_months: number
  capped_by_tenant: boolean
  cutoff_at: string
  estimated_candidates: number
}

export interface ObjectPromptBackfillEstimate {
  generated_at: string
  policy_enabled: boolean
  enabled_scope_count: number
  estimated_total_candidates: number
  by_object_type: ObjectPromptBackfillEstimateRow[]
  notes: string[]
}

export interface ObjectPromptBackfillPolicyChoices {
  scope_keys: PromptBackfillScopeKey[]
  object_family_keys: PromptBackfillObjectFamilyKey[]
  calendar_recurrence_metadata_policies: CalendarRecurrenceMetadataPolicy[]
  calendar_new_dataset_triggers: CalendarNewDatasetTrigger[]
  limits: {
    min_lookback_months: number
    max_lookback_months: number
    min_jobs_per_day: number
    max_jobs_per_day: number
    min_cost_units_per_day: number
    max_cost_units_per_day: number
  }
}

export interface ObjectPromptBackfillDryRunCandidate {
  object_ref_id: string
  object_type: PromptBackfillObjectFamilyKey
  object_id: string
  source_age_at: string
  reason_codes: string[]
  already_processed: boolean
  recommended_prompt_phase: string
  context_pack_recipe: string
  eligibility_reason: string
  blocked_reason: string | null
  calendar_prompt_dataset_key?: string
  calendar_series_key?: string
  calendar_fingerprint?: string
  calendar_reuse_policy?: CalendarRecurrenceMetadataPolicy
}

export interface ObjectPromptBackfillDryRunGroup {
  object_type: PromptBackfillObjectFamilyKey
  enabled: boolean
  reason_codes: string[]
  lookback_months: number
  cutoff_at: string
  estimated_candidates: number
  new_candidate_count: number
  already_processed_count: number
  selected_count: number
  blocked_count: number
  blocked_reason: string | null
  candidates: ObjectPromptBackfillDryRunCandidate[]
  latest_run_status?: string | null
  latest_run_at?: string | null
}

export interface ObjectPromptBackfillDryRunPlan {
  schema_version: 'object_prompt_backfill_dry_run.v1'
  generated_at: string
  plan_hash: string
  prompt_execution_enabled: false
  dry_run_only: true
  effective_policy: EffectiveObjectPromptBackfillPolicySettings
  totals: {
    estimated_candidates: number
    selected_count: number
    blocked_count: number
    sampled_candidate_count: number
  }
  groups: ObjectPromptBackfillDryRunGroup[]
  notes: string[]
}

const MIN_LOOKBACK_MONTHS = 1
const MAX_LOOKBACK_MONTHS = 120
const MIN_JOBS_PER_DAY = 1
const MAX_JOBS_PER_DAY = 10000
const MIN_COST_UNITS_PER_DAY = 1
const MAX_COST_UNITS_PER_DAY = 100000

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  const numeric = Number(value ?? fallback)
  if (!Number.isFinite(numeric)) return fallback
  return Math.max(min, Math.min(Math.trunc(numeric), max))
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function uniqueKnownTriggers(value: unknown): CalendarNewDatasetTrigger[] {
  if (!Array.isArray(value)) return [...CALENDAR_NEW_DATASET_TRIGGERS]
  const selected = value.filter((item): item is CalendarNewDatasetTrigger =>
    CALENDAR_NEW_DATASET_TRIGGERS.includes(item as CalendarNewDatasetTrigger)
  )
  return selected.length ? [...new Set(selected)] : [...CALENDAR_NEW_DATASET_TRIGGERS]
}

function monthsAgo(months: number, now = new Date()): Date {
  const cutoff = new Date(now)
  cutoff.setMonth(cutoff.getMonth() - months)
  return cutoff
}

function defaultScope(enabled: boolean, lookbackMonths: number): PromptBackfillScopeSetting {
  return {
    enabled,
    lookback_months: lookbackMonths,
  }
}

function defaultTenantScope(
  enabled: boolean,
  maxLookbackMonths: number
): TenantPromptBackfillScopeSetting {
  return {
    enabled,
    max_lookback_months: maxLookbackMonths,
  }
}

export function createDefaultObjectPromptBackfillPolicy(): ObjectPromptBackfillPolicySettings {
  return {
    enabled: false,
    prompt_1_canary_enabled: false,
    prompt_2_canary_enabled: false,
    historical_runs_enabled: false,
    dry_run_required: true,
    require_review_before_live: true,
    max_jobs_per_day: 250,
    max_cost_units_per_day: 1000,
    include_raw_source_by_default: false,
    skip_when_metadata_safe: true,
    object_scopes: {
      email_message: defaultScope(true, 6),
      email_thread: defaultScope(true, 6),
      calendar_event: defaultScope(true, 12),
      asset: defaultScope(true, 12),
      note: defaultScope(false, 24),
      task: defaultScope(false, 24),
    },
    calendar: {
      recurrence_metadata_policy: 'per_occurrence_with_series_cache',
      reuse_when_fingerprint_unchanged: true,
      tie_notes_to_event_instance: true,
      create_new_dataset_on: [...CALENDAR_NEW_DATASET_TRIGGERS],
    },
  }
}

export function createDefaultTenantObjectPromptBackfillPolicy(): TenantObjectPromptBackfillPolicySettings {
  return {
    enabled: false,
    allow_prompt_1_canary: false,
    allow_prompt_2_canary: false,
    allow_historical_runs: false,
    dry_run_required: true,
    require_review_before_live: true,
    max_jobs_per_day: 250,
    max_cost_units_per_day: 1000,
    allow_raw_source_by_default: false,
    skip_when_metadata_safe: true,
    object_scopes: {
      task: defaultTenantScope(false, 24),
      note: defaultTenantScope(false, 24),
      contact: defaultTenantScope(false, 24),
      company: defaultTenantScope(false, 24),
      initiative: defaultTenantScope(false, 24),
      initiative_goal: defaultTenantScope(false, 24),
      initiative_deliverable: defaultTenantScope(false, 24),
      ai_proposal: defaultTenantScope(false, 24),
      agent_todo: defaultTenantScope(false, 24),
      calendar_event: defaultTenantScope(true, 12),
      email_message: defaultTenantScope(true, 6),
      email_thread: defaultTenantScope(true, 6),
      asset: defaultTenantScope(true, 12),
    },
    calendar: {
      recurrence_metadata_policy: 'per_occurrence_with_series_cache',
      reuse_when_fingerprint_unchanged: true,
      tie_notes_to_event_instance: true,
      required_new_dataset_on: [...CALENDAR_NEW_DATASET_TRIGGERS],
    },
  }
}

export function normalizeObjectPromptBackfillPolicy(
  rawValue: unknown
): ObjectPromptBackfillPolicySettings {
  const defaults = createDefaultObjectPromptBackfillPolicy()
  if (!isRecord(rawValue)) return defaults

  const rawScopes = isRecord(rawValue.object_scopes) ? rawValue.object_scopes : {}
  const objectScopes = { ...defaults.object_scopes }

  for (const scopeKey of PROMPT_BACKFILL_SCOPE_KEYS) {
    const rawScope = rawScopes[scopeKey]
    const defaultValue = defaults.object_scopes[scopeKey]
    if (!isRecord(rawScope)) {
      objectScopes[scopeKey] = defaultValue
      continue
    }

    objectScopes[scopeKey] = {
      enabled: typeof rawScope.enabled === 'boolean' ? rawScope.enabled : defaultValue.enabled,
      lookback_months: clampInteger(
        rawScope.lookback_months,
        defaultValue.lookback_months,
        MIN_LOOKBACK_MONTHS,
        MAX_LOOKBACK_MONTHS
      ),
    }
  }

  const rawCalendar = isRecord(rawValue.calendar) ? rawValue.calendar : {}
  const recurrencePolicy = CALENDAR_RECURRENCE_METADATA_POLICIES.includes(
    rawCalendar.recurrence_metadata_policy as CalendarRecurrenceMetadataPolicy
  )
    ? (rawCalendar.recurrence_metadata_policy as CalendarRecurrenceMetadataPolicy)
    : defaults.calendar.recurrence_metadata_policy

  return {
    enabled: typeof rawValue.enabled === 'boolean' ? rawValue.enabled : defaults.enabled,
    prompt_1_canary_enabled:
      typeof rawValue.prompt_1_canary_enabled === 'boolean'
        ? rawValue.prompt_1_canary_enabled
        : defaults.prompt_1_canary_enabled,
    prompt_2_canary_enabled:
      typeof rawValue.prompt_2_canary_enabled === 'boolean'
        ? rawValue.prompt_2_canary_enabled
        : defaults.prompt_2_canary_enabled,
    historical_runs_enabled:
      typeof rawValue.historical_runs_enabled === 'boolean'
        ? rawValue.historical_runs_enabled
        : defaults.historical_runs_enabled,
    dry_run_required:
      typeof rawValue.dry_run_required === 'boolean'
        ? rawValue.dry_run_required
        : defaults.dry_run_required,
    require_review_before_live:
      typeof rawValue.require_review_before_live === 'boolean'
        ? rawValue.require_review_before_live
        : defaults.require_review_before_live,
    max_jobs_per_day: clampInteger(
      rawValue.max_jobs_per_day,
      defaults.max_jobs_per_day,
      MIN_JOBS_PER_DAY,
      MAX_JOBS_PER_DAY
    ),
    max_cost_units_per_day: clampInteger(
      rawValue.max_cost_units_per_day,
      defaults.max_cost_units_per_day,
      MIN_COST_UNITS_PER_DAY,
      MAX_COST_UNITS_PER_DAY
    ),
    include_raw_source_by_default:
      typeof rawValue.include_raw_source_by_default === 'boolean'
        ? rawValue.include_raw_source_by_default
        : defaults.include_raw_source_by_default,
    skip_when_metadata_safe:
      typeof rawValue.skip_when_metadata_safe === 'boolean'
        ? rawValue.skip_when_metadata_safe
        : defaults.skip_when_metadata_safe,
    object_scopes: objectScopes,
    calendar: {
      recurrence_metadata_policy: recurrencePolicy,
      reuse_when_fingerprint_unchanged:
        typeof rawCalendar.reuse_when_fingerprint_unchanged === 'boolean'
          ? rawCalendar.reuse_when_fingerprint_unchanged
          : defaults.calendar.reuse_when_fingerprint_unchanged,
      tie_notes_to_event_instance:
        typeof rawCalendar.tie_notes_to_event_instance === 'boolean'
          ? rawCalendar.tie_notes_to_event_instance
          : defaults.calendar.tie_notes_to_event_instance,
      create_new_dataset_on: uniqueKnownTriggers(rawCalendar.create_new_dataset_on),
    },
  }
}

export function normalizeTenantObjectPromptBackfillPolicy(
  rawValue: unknown
): TenantObjectPromptBackfillPolicySettings {
  const defaults = createDefaultTenantObjectPromptBackfillPolicy()
  if (!isRecord(rawValue)) return defaults

  const rawScopes = isRecord(rawValue.object_scopes) ? rawValue.object_scopes : {}
  const objectScopes = { ...defaults.object_scopes }

  for (const scopeKey of PROMPT_BACKFILL_OBJECT_FAMILY_KEYS) {
    const rawScope = rawScopes[scopeKey]
    const defaultValue = defaults.object_scopes[scopeKey]
    if (!isRecord(rawScope)) {
      objectScopes[scopeKey] = defaultValue
      continue
    }

    objectScopes[scopeKey] = {
      enabled: typeof rawScope.enabled === 'boolean' ? rawScope.enabled : defaultValue.enabled,
      max_lookback_months: clampInteger(
        rawScope.max_lookback_months ?? rawScope.lookback_months,
        defaultValue.max_lookback_months,
        MIN_LOOKBACK_MONTHS,
        MAX_LOOKBACK_MONTHS
      ),
    }
  }

  const rawCalendar = isRecord(rawValue.calendar) ? rawValue.calendar : {}
  const recurrencePolicy = CALENDAR_RECURRENCE_METADATA_POLICIES.includes(
    rawCalendar.recurrence_metadata_policy as CalendarRecurrenceMetadataPolicy
  )
    ? (rawCalendar.recurrence_metadata_policy as CalendarRecurrenceMetadataPolicy)
    : defaults.calendar.recurrence_metadata_policy

  return {
    enabled: typeof rawValue.enabled === 'boolean' ? rawValue.enabled : defaults.enabled,
    allow_prompt_1_canary:
      typeof rawValue.allow_prompt_1_canary === 'boolean'
        ? rawValue.allow_prompt_1_canary
        : defaults.allow_prompt_1_canary,
    allow_prompt_2_canary:
      typeof rawValue.allow_prompt_2_canary === 'boolean'
        ? rawValue.allow_prompt_2_canary
        : defaults.allow_prompt_2_canary,
    allow_historical_runs:
      typeof rawValue.allow_historical_runs === 'boolean'
        ? rawValue.allow_historical_runs
        : defaults.allow_historical_runs,
    dry_run_required:
      typeof rawValue.dry_run_required === 'boolean'
        ? rawValue.dry_run_required
        : defaults.dry_run_required,
    require_review_before_live:
      typeof rawValue.require_review_before_live === 'boolean'
        ? rawValue.require_review_before_live
        : defaults.require_review_before_live,
    max_jobs_per_day: clampInteger(
      rawValue.max_jobs_per_day,
      defaults.max_jobs_per_day,
      MIN_JOBS_PER_DAY,
      MAX_JOBS_PER_DAY
    ),
    max_cost_units_per_day: clampInteger(
      rawValue.max_cost_units_per_day,
      defaults.max_cost_units_per_day,
      MIN_COST_UNITS_PER_DAY,
      MAX_COST_UNITS_PER_DAY
    ),
    allow_raw_source_by_default:
      typeof rawValue.allow_raw_source_by_default === 'boolean'
        ? rawValue.allow_raw_source_by_default
        : defaults.allow_raw_source_by_default,
    skip_when_metadata_safe:
      typeof rawValue.skip_when_metadata_safe === 'boolean'
        ? rawValue.skip_when_metadata_safe
        : defaults.skip_when_metadata_safe,
    object_scopes: objectScopes,
    calendar: {
      recurrence_metadata_policy: recurrencePolicy,
      reuse_when_fingerprint_unchanged:
        typeof rawCalendar.reuse_when_fingerprint_unchanged === 'boolean'
          ? rawCalendar.reuse_when_fingerprint_unchanged
          : defaults.calendar.reuse_when_fingerprint_unchanged,
      tie_notes_to_event_instance:
        typeof rawCalendar.tie_notes_to_event_instance === 'boolean'
          ? rawCalendar.tie_notes_to_event_instance
          : defaults.calendar.tie_notes_to_event_instance,
      required_new_dataset_on: uniqueKnownTriggers(
        rawCalendar.required_new_dataset_on ?? rawCalendar.create_new_dataset_on
      ),
    },
  }
}

export function buildEffectiveObjectPromptBackfillPolicy(input: {
  tenantPolicy: TenantObjectPromptBackfillPolicySettings
  userPolicy: ObjectPromptBackfillPolicySettings
}): EffectiveObjectPromptBackfillPolicySettings {
  const objectScopes = {} as Record<
    PromptBackfillObjectFamilyKey,
    EffectivePromptBackfillScopeSetting
  >

  for (const objectType of PROMPT_BACKFILL_OBJECT_FAMILY_KEYS) {
    const tenantScope = input.tenantPolicy.object_scopes[objectType]
    const userConfigurable = PROMPT_BACKFILL_SCOPE_KEYS.includes(
      objectType as PromptBackfillScopeKey
    )
    const userScope = userConfigurable
      ? input.userPolicy.object_scopes[objectType as PromptBackfillScopeKey]
      : null
    const requestedLookback = userScope?.lookback_months ?? tenantScope.max_lookback_months
    const lookbackMonths = Math.min(requestedLookback, tenantScope.max_lookback_months)
    const userEnabled = userScope?.enabled ?? true

    objectScopes[objectType] = {
      enabled:
        input.tenantPolicy.enabled &&
        input.userPolicy.enabled &&
        tenantScope.enabled &&
        userEnabled,
      tenant_enabled: input.tenantPolicy.enabled && tenantScope.enabled,
      user_enabled: userEnabled,
      user_configurable: userConfigurable,
      lookback_months: lookbackMonths,
      tenant_max_lookback_months: tenantScope.max_lookback_months,
      capped_by_tenant: requestedLookback > tenantScope.max_lookback_months,
    }
  }

  return {
    enabled: input.tenantPolicy.enabled && input.userPolicy.enabled,
    tenant_enabled: input.tenantPolicy.enabled,
    user_enabled: input.userPolicy.enabled,
    prompt_1_canary_enabled:
      input.tenantPolicy.enabled &&
      input.userPolicy.enabled &&
      input.tenantPolicy.allow_prompt_1_canary &&
      input.userPolicy.prompt_1_canary_enabled,
    prompt_2_canary_enabled:
      input.tenantPolicy.enabled &&
      input.userPolicy.enabled &&
      input.tenantPolicy.allow_prompt_2_canary &&
      input.userPolicy.prompt_2_canary_enabled,
    historical_runs_enabled:
      input.tenantPolicy.enabled &&
      input.userPolicy.enabled &&
      input.tenantPolicy.allow_historical_runs &&
      input.userPolicy.historical_runs_enabled,
    dry_run_required: input.tenantPolicy.dry_run_required || input.userPolicy.dry_run_required,
    require_review_before_live:
      input.tenantPolicy.require_review_before_live || input.userPolicy.require_review_before_live,
    max_jobs_per_day: Math.min(
      input.tenantPolicy.max_jobs_per_day,
      input.userPolicy.max_jobs_per_day
    ),
    max_cost_units_per_day: Math.min(
      input.tenantPolicy.max_cost_units_per_day,
      input.userPolicy.max_cost_units_per_day
    ),
    include_raw_source_by_default:
      input.tenantPolicy.allow_raw_source_by_default &&
      input.userPolicy.include_raw_source_by_default,
    skip_when_metadata_safe:
      input.tenantPolicy.skip_when_metadata_safe || input.userPolicy.skip_when_metadata_safe,
    object_scopes: objectScopes,
    calendar: {
      recurrence_metadata_policy: input.tenantPolicy.calendar.recurrence_metadata_policy,
      reuse_when_fingerprint_unchanged:
        input.tenantPolicy.calendar.reuse_when_fingerprint_unchanged &&
        input.userPolicy.calendar.reuse_when_fingerprint_unchanged,
      tie_notes_to_event_instance:
        input.tenantPolicy.calendar.tie_notes_to_event_instance ||
        input.userPolicy.calendar.tie_notes_to_event_instance,
      create_new_dataset_on: [
        ...new Set([
          ...input.tenantPolicy.calendar.required_new_dataset_on,
          ...input.userPolicy.calendar.create_new_dataset_on,
        ]),
      ],
    },
  }
}

export function getObjectPromptBackfillPolicyChoices(): ObjectPromptBackfillPolicyChoices {
  return {
    scope_keys: [...PROMPT_BACKFILL_SCOPE_KEYS],
    object_family_keys: [...PROMPT_BACKFILL_OBJECT_FAMILY_KEYS],
    calendar_recurrence_metadata_policies: [...CALENDAR_RECURRENCE_METADATA_POLICIES],
    calendar_new_dataset_triggers: [...CALENDAR_NEW_DATASET_TRIGGERS],
    limits: {
      min_lookback_months: MIN_LOOKBACK_MONTHS,
      max_lookback_months: MAX_LOOKBACK_MONTHS,
      min_jobs_per_day: MIN_JOBS_PER_DAY,
      max_jobs_per_day: MAX_JOBS_PER_DAY,
      min_cost_units_per_day: MIN_COST_UNITS_PER_DAY,
      max_cost_units_per_day: MAX_COST_UNITS_PER_DAY,
    },
  }
}

function readNestedSettings(value: unknown, path: string[]): unknown {
  let cursor: unknown = value
  for (const key of path) {
    if (!isRecord(cursor)) return null
    cursor = cursor[key]
  }
  return cursor
}

function writeNestedSettings(
  source: Record<string, unknown>,
  path: string[],
  value: unknown
): Record<string, unknown> {
  if (!path.length) return source
  const [head, ...tail] = path
  if (!tail.length) {
    return {
      ...source,
      [head]: value,
    }
  }

  const nextChild = isRecord(source[head]) ? source[head] : {}
  return {
    ...source,
    [head]: writeNestedSettings(nextChild, tail, value),
  }
}

function stableDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function toIso(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' && value.trim()) return value
  return null
}

function recommendedPromptPhase(objectType: PromptBackfillObjectFamilyKey): string {
  if (objectType === 'asset') return 'prompt_1.compiler_mode_candidate'
  if (objectType === 'email_message' || objectType === 'email_thread') {
    return 'prompt_1.gate_mode_candidate'
  }
  if (objectType === 'calendar_event') return 'prompt_1.compiler_mode_candidate'
  return 'prompt_1.review_required_candidate'
}

function contextPackRecipeForObjectType(objectType: PromptBackfillObjectFamilyKey): string {
  if (objectType === 'asset') return 'document_fact_extraction_pack'
  if (objectType === 'email_message' || objectType === 'email_thread') {
    return 'reply_enablement_pack'
  }
  if (objectType === 'task') return 'task_execution_pack'
  if (
    objectType === 'initiative' ||
    objectType === 'initiative_goal' ||
    objectType === 'initiative_deliverable'
  ) {
    return 'initiative_execution_pack'
  }
  if (objectType === 'ai_proposal') return 'proposal_review_pack'
  if (objectType === 'agent_todo') return 'agent_todo_execution_pack'
  return 'object_overview_pack'
}

export function buildObjectPromptBackfillDryRunReasonCodes(input: {
  policy: EffectiveObjectPromptBackfillPolicySettings
  scope: EffectivePromptBackfillScopeSetting
  blockedReason: string | null
  objectType?: PromptBackfillObjectFamilyKey
}): string[] {
  const codes = new Set<string>(['dry_run_only', 'prompt_execution_disabled'])

  if (input.policy.dry_run_required) codes.add('dry_run_required')
  if (input.policy.require_review_before_live) codes.add('review_required_before_live')
  if (input.policy.skip_when_metadata_safe) codes.add('skip_when_metadata_safe')
  if (!input.policy.include_raw_source_by_default) codes.add('raw_source_excluded_by_default')
  if (!input.policy.tenant_enabled) codes.add('tenant_policy_disabled')
  if (!input.policy.user_enabled) codes.add('user_policy_disabled')
  if (!input.policy.enabled) codes.add('effective_policy_disabled')
  if (!input.policy.prompt_1_canary_enabled) codes.add('prompt_1_canary_disabled')
  if (!input.policy.prompt_2_canary_enabled) codes.add('prompt_2_canary_disabled')
  if (!input.policy.historical_runs_enabled) codes.add('historical_runs_disabled')
  if (!input.scope.tenant_enabled) codes.add('tenant_scope_disabled')
  if (!input.scope.user_enabled) codes.add('user_scope_disabled')
  if (!input.scope.enabled) codes.add('scope_disabled')
  if (input.scope.capped_by_tenant) codes.add('lookback_capped_by_tenant')
  if (input.blockedReason) codes.add(input.blockedReason)
  if (!input.blockedReason && input.scope.enabled) {
    codes.add('eligible_for_future_prompt_backfill_planning')
  }

  if (input.objectType === 'calendar_event') {
    codes.add('calendar_per_occurrence_identity')
    codes.add('calendar_dataset_fingerprint_required')
    if (
      input.policy.calendar.recurrence_metadata_policy === 'per_occurrence_with_series_cache' &&
      input.policy.calendar.reuse_when_fingerprint_unchanged
    ) {
      codes.add('calendar_series_reuse_when_fingerprint_unchanged')
    }
  }

  return [...codes]
}

export class ObjectPromptBackfillPolicyService {
  constructor(private db: Kysely<Database> = getDatabase()) {}

  private async getTenantSettingsObject(tenantId: string): Promise<Record<string, unknown>> {
    const row = await this.db
      .selectFrom('tenant')
      .select(['settings'])
      .where('id', '=', tenantId)
      .executeTakeFirst()

    return isRecord(row?.settings) ? row.settings : {}
  }

  async getTenantPolicy(input: {
    tenantId: string
  }): Promise<TenantObjectPromptBackfillPolicySettings> {
    const settings = await this.getTenantSettingsObject(input.tenantId)
    return normalizeTenantObjectPromptBackfillPolicy(
      readNestedSettings(settings, [...TENANT_OBJECT_PROMPT_BACKFILL_POLICY_SETTINGS_PATH])
    )
  }

  async updateTenantPolicy(input: {
    tenantId: string
    settings: unknown
  }): Promise<TenantObjectPromptBackfillPolicySettings> {
    const normalized = normalizeTenantObjectPromptBackfillPolicy(input.settings)
    const tenantSettings = await this.getTenantSettingsObject(input.tenantId)
    const nextSettings = writeNestedSettings(
      tenantSettings,
      [...TENANT_OBJECT_PROMPT_BACKFILL_POLICY_SETTINGS_PATH],
      normalized
    )

    await this.db
      .updateTable('tenant')
      .set({
        settings: nextSettings,
        updated_at: new Date(),
      })
      .where('id', '=', input.tenantId)
      .execute()

    return normalized
  }

  async getEffectivePolicy(input: { tenantId: string; userId: string }): Promise<{
    tenantPolicy: TenantObjectPromptBackfillPolicySettings
    userPolicy: ObjectPromptBackfillPolicySettings
    effectivePolicy: EffectiveObjectPromptBackfillPolicySettings
  }> {
    const tenantPolicy = await this.getTenantPolicy({ tenantId: input.tenantId })
    const userPolicy = await this.getSettings(input)
    const effectivePolicy = buildEffectiveObjectPromptBackfillPolicy({ tenantPolicy, userPolicy })

    return { tenantPolicy, userPolicy, effectivePolicy }
  }

  async getSettings(input: {
    tenantId: string
    userId: string
  }): Promise<ObjectPromptBackfillPolicySettings> {
    const row = await this.db
      .selectFrom('user_settings')
      .select(['value'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', OBJECT_PROMPT_BACKFILL_POLICY_KEY)
      .executeTakeFirst()

    return normalizeObjectPromptBackfillPolicy(row?.value)
  }

  async updateSettings(input: {
    tenantId: string
    userId: string
    settings: unknown
  }): Promise<ObjectPromptBackfillPolicySettings> {
    const normalized = normalizeObjectPromptBackfillPolicy(input.settings)
    const now = new Date()

    const existing = await this.db
      .selectFrom('user_settings')
      .select(['id'])
      .where('tenant_id', '=', input.tenantId)
      .where('user_id', '=', input.userId)
      .where('key', '=', OBJECT_PROMPT_BACKFILL_POLICY_KEY)
      .executeTakeFirst()

    if (existing) {
      await this.db
        .updateTable('user_settings')
        .set({
          value: normalized,
          updated_at: now,
        })
        .where('id', '=', existing.id)
        .execute()
    } else {
      await this.db
        .insertInto('user_settings')
        .values({
          id: randomUUID(),
          tenant_id: input.tenantId,
          user_id: input.userId,
          key: OBJECT_PROMPT_BACKFILL_POLICY_KEY,
          value: normalized,
          is_encrypted: false,
          created_at: now,
          updated_at: now,
        })
        .execute()
    }

    return normalized
  }

  async buildEstimate(input: {
    tenantId: string
    userId: string
    effectivePolicy: EffectiveObjectPromptBackfillPolicySettings
  }): Promise<ObjectPromptBackfillEstimate> {
    const now = new Date()
    const rows: ObjectPromptBackfillEstimateRow[] = []

    for (const objectType of PROMPT_BACKFILL_OBJECT_FAMILY_KEYS) {
      const scope = input.effectivePolicy.object_scopes[objectType]
      const cutoff = monthsAgo(scope.lookback_months, now)
      const count = await this.countCandidates({
        tenantId: input.tenantId,
        userId: input.userId,
        objectType,
        cutoff,
      })

      rows.push({
        object_type: objectType,
        enabled: scope.enabled,
        tenant_enabled: scope.tenant_enabled,
        user_enabled: scope.user_enabled,
        user_configurable: scope.user_configurable,
        lookback_months: scope.lookback_months,
        tenant_max_lookback_months: scope.tenant_max_lookback_months,
        capped_by_tenant: scope.capped_by_tenant,
        cutoff_at: cutoff.toISOString(),
        estimated_candidates: count,
      })
    }

    const enabledRows = rows.filter((row) => row.enabled)
    return {
      generated_at: now.toISOString(),
      policy_enabled: input.effectivePolicy.enabled,
      enabled_scope_count: enabledRows.length,
      estimated_total_candidates: enabledRows.reduce(
        (sum, row) => sum + row.estimated_candidates,
        0
      ),
      by_object_type: rows,
      notes: [
        'Estimate is read-only and does not enqueue Prompt 1 or Prompt 2 jobs.',
        'Actual prompt jobs must still pass object eligibility, source policy, runtime flags, and review gates.',
        'Calendar occurrences keep per-event identity; unchanged recurring events may reuse series-level intelligence only.',
      ],
    }
  }

  async buildDryRunPlan(input: {
    tenantId: string
    effectivePolicy: EffectiveObjectPromptBackfillPolicySettings
    sampleLimitPerFamily?: number
    userId?: string
  }): Promise<ObjectPromptBackfillDryRunPlan> {
    const now = new Date()
    const sampleLimit = Math.min(Math.max(Math.trunc(input.sampleLimitPerFamily ?? 10), 1), 50)
    const groups: ObjectPromptBackfillDryRunGroup[] = []

    for (const objectType of PROMPT_BACKFILL_OBJECT_FAMILY_KEYS) {
      const scope = input.effectivePolicy.object_scopes[objectType]
      const cutoff = monthsAgo(scope.lookback_months, now)
      const estimatedCandidates = await this.countCandidates({
        tenantId: input.tenantId,
        userId: input.userId,
        objectType,
        cutoff,
      })
      const alreadyProcessedCount = await this.countAlreadyProcessedCandidates({
        tenantId: input.tenantId,
        userId: input.userId,
        objectType,
        cutoff,
      })
      const latestRun = await this.getLatestRunForObjectType({
        tenantId: input.tenantId,
        objectType,
      })
      const blockedReason = this.getEffectiveBlockedReason(input.effectivePolicy, scope)
      const candidates = await this.sampleObjectRefCandidates({
        tenantId: input.tenantId,
        userId: input.userId,
        objectType,
        cutoff,
        limit: sampleLimit,
        blockedReason,
        effectivePolicy: input.effectivePolicy,
      })

      groups.push({
        object_type: objectType,
        enabled: scope.enabled && !blockedReason,
        reason_codes: buildObjectPromptBackfillDryRunReasonCodes({
          policy: input.effectivePolicy,
          scope,
          blockedReason,
          objectType,
        }),
        lookback_months: scope.lookback_months,
        cutoff_at: cutoff.toISOString(),
        estimated_candidates: estimatedCandidates,
        new_candidate_count: Math.max(estimatedCandidates - alreadyProcessedCount, 0),
        already_processed_count: alreadyProcessedCount,
        selected_count:
          scope.enabled && !blockedReason
            ? Math.max(estimatedCandidates - alreadyProcessedCount, 0)
            : 0,
        blocked_count: scope.enabled && !blockedReason ? 0 : estimatedCandidates,
        blocked_reason: blockedReason,
        candidates,
        latest_run_status: latestRun?.status ?? null,
        latest_run_at: latestRun?.created_at ? toIso(latestRun.created_at) : null,
      })
    }

    const planHash = stableDigest({
      tenant_id: input.tenantId,
      user_scoped: Boolean(input.userId),
      effective_policy: input.effectivePolicy,
      groups: groups.map((group) => ({
        object_type: group.object_type,
        cutoff_at: group.cutoff_at,
        estimated_candidates: group.estimated_candidates,
        new_candidate_count: group.new_candidate_count,
        already_processed_count: group.already_processed_count,
        blocked_count: group.blocked_count,
        blocked_reason: group.blocked_reason,
      })),
    })

    return {
      schema_version: 'object_prompt_backfill_dry_run.v1',
      generated_at: now.toISOString(),
      plan_hash: planHash,
      prompt_execution_enabled: false,
      dry_run_only: true,
      effective_policy: input.effectivePolicy,
      totals: {
        estimated_candidates: groups.reduce((sum, group) => sum + group.estimated_candidates, 0),
        selected_count: groups.reduce((sum, group) => sum + group.selected_count, 0),
        blocked_count: groups.reduce((sum, group) => sum + group.blocked_count, 0),
        sampled_candidate_count: groups.reduce((sum, group) => sum + group.candidates.length, 0),
      },
      groups,
      notes: [
        'Dry-run only: this plan never enqueues Prompt 1 or Prompt 2 jobs.',
        'Candidates must still pass final prompt runtime policy, source policy, review gates, and canary acceptance before execution.',
        'Calendar events retain per-occurrence object identity; series-level reuse is represented only by the deterministic dataset key.',
      ],
    }
  }

  private getEffectiveBlockedReason(
    policy: EffectiveObjectPromptBackfillPolicySettings,
    scope: EffectivePromptBackfillScopeSetting
  ): string | null {
    if (!policy.tenant_enabled) return 'tenant_policy_disabled'
    if (!policy.user_enabled) return 'user_policy_disabled'
    if (!scope.tenant_enabled) return 'tenant_scope_disabled'
    if (!scope.user_enabled) return 'user_scope_disabled'
    if (!scope.enabled) return 'scope_disabled'
    return null
  }

  private async sampleObjectRefCandidates(input: {
    tenantId: string
    userId?: string
    objectType: PromptBackfillObjectFamilyKey
    cutoff: Date
    limit: number
    blockedReason: string | null
    effectivePolicy: EffectiveObjectPromptBackfillPolicySettings
  }): Promise<ObjectPromptBackfillDryRunCandidate[]> {
    let query = this.db
      .selectFrom('object_ref')
      .select([
        'id',
        'object_type',
        'object_id',
        'source_hash',
        'ai_enrichment_state',
        'owner_user_id',
        'creator_user_id',
        'updated_at',
        'created_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('object_type', '=', input.objectType)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)
      .orderBy('updated_at', 'desc')
      .limit(input.limit)

    if (input.userId) {
      query = query.where((eb) =>
        eb.or([
          eb('owner_user_id', '=', input.userId as string),
          eb('creator_user_id', '=', input.userId as string),
        ])
      )
    }

    const rows = await query.execute()
    const processedObjectRefIds = await this.listAlreadyProcessedObjectRefIds({
      tenantId: input.tenantId,
      objectRefIds: rows.map((row) => row.id),
    })
    const candidates: ObjectPromptBackfillDryRunCandidate[] = []

    for (const row of rows) {
      const alreadyProcessed = processedObjectRefIds.has(row.id)
      const calendarMetadata =
        input.objectType === 'calendar_event'
          ? await this.buildCalendarCandidateMetadata({
              tenantId: input.tenantId,
              objectRefId: row.id,
              objectId: row.object_id,
              sourceHash: row.source_hash,
              effectivePolicy: input.effectivePolicy,
            })
          : {}

      candidates.push({
        object_ref_id: row.id,
        object_type: input.objectType,
        object_id: row.object_id,
        source_age_at: toIso(row.updated_at) ?? toIso(row.created_at) ?? new Date(0).toISOString(),
        reason_codes: [
          ...buildObjectPromptBackfillDryRunReasonCodes({
            policy: input.effectivePolicy,
            scope: input.effectivePolicy.object_scopes[input.objectType],
            blockedReason: input.blockedReason,
            objectType: input.objectType,
          }),
          ...(alreadyProcessed ? ['already_processed_for_current_source'] : []),
        ],
        already_processed: alreadyProcessed,
        recommended_prompt_phase: recommendedPromptPhase(input.objectType),
        context_pack_recipe: contextPackRecipeForObjectType(input.objectType),
        eligibility_reason: alreadyProcessed
          ? 'already_processed_for_current_source'
          : input.blockedReason
            ? 'blocked_by_effective_policy'
            : 'eligible_for_future_prompt_backfill_planning',
        blocked_reason: input.blockedReason,
        ...calendarMetadata,
      })
    }

    return candidates
  }

  private async buildCalendarCandidateMetadata(input: {
    tenantId: string
    objectRefId: string
    objectId: string
    sourceHash: string
    effectivePolicy: EffectiveObjectPromptBackfillPolicySettings
  }): Promise<
    Pick<
      ObjectPromptBackfillDryRunCandidate,
      | 'calendar_prompt_dataset_key'
      | 'calendar_series_key'
      | 'calendar_fingerprint'
      | 'calendar_reuse_policy'
    >
  > {
    const event = await this.db
      .selectFrom('calendar_event')
      .select([
        'id',
        'source_provider',
        'source_account_id',
        'source_object_id',
        'title',
        'description',
        'location',
        'status',
        'start_time',
        'end_time',
        'recurrence_rule',
        'series_master_source_object_id',
        'recurrence_id',
        'updated_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.objectId)
      .executeTakeFirst()

    if (!event) {
      const fallbackFingerprint = stableDigest({
        object_ref_id: input.objectRefId,
        source_hash: input.sourceHash,
      })
      return {
        calendar_prompt_dataset_key: `calendar:${input.objectRefId}:${fallbackFingerprint.slice(
          0,
          16
        )}`,
        calendar_series_key: input.objectRefId,
        calendar_fingerprint: fallbackFingerprint,
        calendar_reuse_policy: input.effectivePolicy.calendar.recurrence_metadata_policy,
      }
    }

    const attendees = input.effectivePolicy.calendar.create_new_dataset_on.includes(
      'attendees_changed'
    )
      ? await this.db
          .selectFrom('calendar_attendee')
          .select(['email', 'name', 'response_status', 'is_organizer'])
          .where('calendar_event_id', '=', input.objectId)
          .orderBy('email', 'asc')
          .execute()
      : []

    const seriesKey = [
      event.source_provider,
      event.source_account_id,
      event.series_master_source_object_id || event.source_object_id || event.id,
    ]
      .filter(Boolean)
      .join(':')
    const triggers = input.effectivePolicy.calendar.create_new_dataset_on
    const fingerprint = stableDigest({
      title: triggers.includes('title_changed') ? event.title : null,
      description: triggers.includes('description_changed') ? event.description : null,
      attendees: triggers.includes('attendees_changed') ? attendees : null,
      time: triggers.includes('time_changed')
        ? {
            start_time: toIso(event.start_time),
            end_time: toIso(event.end_time),
            recurrence_id: event.recurrence_id,
          }
        : null,
      location: triggers.includes('location_changed') ? event.location : null,
      status: triggers.includes('status_changed') ? event.status : null,
      source_hash: triggers.includes('source_hash_changed') ? input.sourceHash : null,
      recurrence_rule: event.recurrence_rule,
    })
    const datasetBase =
      input.effectivePolicy.calendar.recurrence_metadata_policy ===
        'per_occurrence_with_series_cache' &&
      input.effectivePolicy.calendar.reuse_when_fingerprint_unchanged
        ? seriesKey
        : input.objectRefId

    return {
      calendar_prompt_dataset_key: `calendar:${datasetBase}:${fingerprint.slice(0, 16)}`,
      calendar_series_key: seriesKey || input.objectRefId,
      calendar_fingerprint: fingerprint,
      calendar_reuse_policy: input.effectivePolicy.calendar.recurrence_metadata_policy,
    }
  }

  private async countCandidates(input: {
    tenantId: string
    userId?: string
    objectType: PromptBackfillObjectFamilyKey
    cutoff: Date
  }): Promise<number> {
    switch (input.objectType) {
      case 'task':
        return this.countTasks(input)
      case 'note':
        return this.countNotes(input)
      case 'contact':
        return this.countContacts(input)
      case 'company':
        return this.countCompanies(input)
      case 'initiative':
        return this.countInitiatives(input)
      case 'initiative_goal':
        return this.countInitiativeGoals(input)
      case 'initiative_deliverable':
        return this.countInitiativeDeliverables(input)
      case 'ai_proposal':
        return this.countAiProposals(input)
      case 'agent_todo':
        return this.countAgentTodos(input)
      case 'calendar_event':
        return this.countCalendarEvents(input)
      case 'email_message':
        return this.countEmailMessages(input)
      case 'email_thread':
        return this.countEmailThreads(input)
      case 'asset':
        return this.countAssets(input)
      default:
        return 0
    }
  }

  private async countAlreadyProcessedCandidates(input: {
    tenantId: string
    userId?: string
    objectType: PromptBackfillObjectFamilyKey
    cutoff: Date
  }): Promise<number> {
    try {
      let query = this.db
        .selectFrom('object_ref as ref')
        .innerJoin('object_prompt_processing_ledger as ledger', 'ledger.object_ref_id', 'ref.id')
        .select(({ fn }) => fn.count<string>('ref.id').distinct().as('count'))
        .where('ref.tenant_id', '=', input.tenantId)
        .where('ledger.tenant_id', '=', input.tenantId)
        .where('ref.object_type', '=', input.objectType)
        .where('ref.deleted_at', 'is', null)
        .where('ref.no_ai_usage', '=', false)
        .where(sql`COALESCE(ref.updated_at, ref.created_at)`, '>=', input.cutoff)
        .whereRef('ledger.source_hash', '=', 'ref.source_hash')
        .where('ledger.status', 'in', ['queued', 'running', 'completed', 'skipped'])

      if (input.userId) {
        query = query.where((eb) =>
          eb.or([
            eb('ref.owner_user_id', '=', input.userId as string),
            eb('ref.creator_user_id', '=', input.userId as string),
          ])
        )
      }

      const row = await query.executeTakeFirst()
      return Number(row?.count ?? 0)
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('object_prompt_processing_ledger') ||
          error.message.includes('does not exist'))
      ) {
        return 0
      }
      throw error
    }
  }

  private async listAlreadyProcessedObjectRefIds(input: {
    tenantId: string
    objectRefIds: string[]
  }): Promise<Set<string>> {
    if (!input.objectRefIds.length) return new Set()
    try {
      const rows = await this.db
        .selectFrom('object_prompt_processing_ledger')
        .select(['object_ref_id'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_ref_id', 'in', input.objectRefIds)
        .where('status', 'in', ['queued', 'running', 'completed', 'skipped'])
        .execute()
      return new Set(rows.map((row) => row.object_ref_id))
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('object_prompt_processing_ledger') ||
          error.message.includes('does not exist'))
      ) {
        return new Set()
      }
      throw error
    }
  }

  private async getLatestRunForObjectType(input: {
    tenantId: string
    objectType: PromptBackfillObjectFamilyKey
  }): Promise<{ status: string; created_at: Date } | null> {
    try {
      const row = await this.db
        .selectFrom('object_prompt_run')
        .select(['status', 'created_at'])
        .where('tenant_id', '=', input.tenantId)
        .where('object_type', '=', input.objectType)
        .orderBy('created_at', 'desc')
        .executeTakeFirst()
      return row ?? null
    } catch (error) {
      if (
        error instanceof Error &&
        (error.message.includes('object_prompt_run') || error.message.includes('does not exist'))
      ) {
        return null
      }
      throw error
    }
  }

  private async countContacts(input: { tenantId: string; cutoff: Date }): Promise<number> {
    const row = await this.db
      .selectFrom('contact')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)
      .executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countCompanies(input: { tenantId: string; cutoff: Date }): Promise<number> {
    const row = await this.db
      .selectFrom('company')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)
      .executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countInitiatives(input: { tenantId: string; cutoff: Date }): Promise<number> {
    const row = await this.db
      .selectFrom('initiative')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('archived_at', 'is', null)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)
      .executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countInitiativeGoals(input: { tenantId: string; cutoff: Date }): Promise<number> {
    const row = await this.db
      .selectFrom('initiative_goal')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('archived_at', 'is', null)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)
      .executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countInitiativeDeliverables(input: {
    tenantId: string
    cutoff: Date
  }): Promise<number> {
    const row = await this.db
      .selectFrom('initiative_deliverable')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)
      .executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countAiProposals(input: { tenantId: string; cutoff: Date }): Promise<number> {
    const row = await this.db
      .selectFrom('ai_proposal')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)
      .executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countAgentTodos(input: { tenantId: string; cutoff: Date }): Promise<number> {
    const row = await this.db
      .selectFrom('agent_todos as todo')
      .innerJoin('agent_runs as run', 'run.id', 'todo.run_id')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('run.tenant_id', '=', input.tenantId)
      .where(sql`COALESCE(todo.updated_at, run.updated_at, run.created_at)`, '>=', input.cutoff)
      .executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countEmailMessages(input: {
    tenantId: string
    userId?: string
    cutoff: Date
  }): Promise<number> {
    let query = this.db
      .selectFrom('email_message')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .where(sql`COALESCE(received_at, sent_at, ingested_at, updated_at)`, '>=', input.cutoff)

    if (input.userId) {
      query = query.where('user_id', '=', input.userId)
    }

    const row = await query.executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countEmailThreads(input: {
    tenantId: string
    userId?: string
    cutoff: Date
  }): Promise<number> {
    let query = this.db
      .selectFrom('email_thread')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .where(
        sql`COALESCE(last_meaningful_message_at, last_message_at, updated_at)`,
        '>=',
        input.cutoff
      )

    if (input.userId) {
      query = query.where('user_id', '=', input.userId)
    }

    const row = await query.executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countCalendarEvents(input: {
    tenantId: string
    userId?: string
    cutoff: Date
  }): Promise<number> {
    let query = this.db
      .selectFrom('calendar_event')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .where(sql`COALESCE(start_time, updated_at, created_at)`, '>=', input.cutoff)

    if (input.userId) {
      query = query.where('user_id', '=', input.userId)
    }

    const row = await query.executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countAssets(input: {
    tenantId: string
    userId?: string
    cutoff: Date
  }): Promise<number> {
    let query = this.db
      .selectFrom('assets')
      .where('assets.work_capture_id', 'is', null)
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .where('no_ai_usage', '=', false)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)

    if (input.userId) {
      query = query.where('owner_id', '=', input.userId)
    }

    const row = await query.executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countNotes(input: {
    tenantId: string
    userId?: string
    cutoff: Date
  }): Promise<number> {
    let query = this.db
      .selectFrom('notes')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)

    if (input.userId) {
      query = query.where('owner_id', '=', input.userId)
    }

    const row = await query.executeTakeFirst()

    return Number(row?.count ?? 0)
  }

  private async countTasks(input: {
    tenantId: string
    userId?: string
    cutoff: Date
  }): Promise<number> {
    let query = this.db
      .selectFrom('task')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', input.tenantId)
      .where('deleted_at', 'is', null)
      .where(sql`COALESCE(updated_at, created_at)`, '>=', input.cutoff)

    if (input.userId) {
      query = query.where((eb) =>
        eb.or([
          eb('assignee_user_profile_id', '=', input.userId as string),
          eb('created_by_user_profile_id', '=', input.userId as string),
        ])
      )
    }

    const row = await query.executeTakeFirst()

    return Number(row?.count ?? 0)
  }
}

export const objectPromptBackfillPolicyService = new ObjectPromptBackfillPolicyService()
