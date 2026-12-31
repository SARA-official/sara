import { z } from 'zod'

export const SEMANTIC_MEMORY_SOURCES_SETTING_KEY = 'semantic_memory.sources.v1' as const
export const SEMANTIC_MEMORY_SOURCE_SETTINGS_SCHEMA =
  'sara.semantic-memory-source-settings.v1' as const
export const SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA =
  'sara.semantic-memory-effective-settings.v1' as const
export const SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA =
  'sara.semantic-memory-settings-mutation.v1' as const

export const DEFAULT_SEMANTIC_MEMORY_LEARNING = {
  chat_statements: 'always', research_results: 'always', documents: 'on',
  mail_new: 'on', mail_before_start: 'without_model', corrections: 'on',
} as const

export const semanticMemoryLearningSchema = z.object({
  chat_statements: z.enum(['always', 'ask', 'off']),
  research_results: z.enum(['always', 'ask', 'off']),
  documents: z.enum(['on', 'off']),
  mail_new: z.enum(['on', 'off']),
  mail_before_start: z.enum(['without_model', 'off']),
  corrections: z.enum(['on', 'off']).default('on'),
}).strict()

export const semanticMemorySourceSettingsSchema = z
  .object({
    schema: z.literal(SEMANTIC_MEMORY_SOURCE_SETTINGS_SCHEMA),
    enabled: z.boolean(),
    learning: semanticMemoryLearningSchema.default(DEFAULT_SEMANTIC_MEMORY_LEARNING),
    scope: z
      .object({
        effectiveKind: z.literal('tenant'),
        preparedKinds: z.tuple([
          z.literal('workspace'),
          z.literal('user'),
          z.literal('user_workspace'),
        ]),
      })
      .strict(),
    chat: z
      .object({
        enabled: z.boolean(),
        postTerminalProcessing: z.boolean(),
        nextTurnWaitMs: z.number().int().min(0).max(30_000),
      })
      .strict(),
    email: z
      .object({
        enabled: z.boolean(),
        defaultHistoryStartAt: z.string().datetime().nullable(),
        includeThreadContext: z.boolean(),
        includeAttachments: z.boolean(),
        defaultProcessingPolicy: z.enum(['deterministic_only', 'local_only', 'remote_allowed']),
        defaultExcludedContainers: z.array(z.string().trim().min(1).max(100)).max(32),
      })
      .strict(),
    processing: z
      .object({
        autoReprocessOnMaterialProfileChange: z.boolean(),
        retryFailedRetryable: z.boolean(),
      })
      .strict(),
  })
  .strict()

export type SemanticMemorySourceSettings = z.infer<typeof semanticMemorySourceSettingsSchema>

export const semanticMemorySettingsMutationSchema = z
  .object({
    schema: z.literal(SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA),
    expected_revision: z.number().int().nonnegative(),
    value: semanticMemorySourceSettingsSchema,
    mail_processing_permission: z.object({
      allowed: z.boolean(), expected_revision: z.number().int().nonnegative(),
    }).strict().optional(),
  })
  .strict()

export type SemanticMemorySettingsMutation = z.infer<typeof semanticMemorySettingsMutationSchema>

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const nested of Object.values(value)) deepFreeze(nested)
  }
  return value
}

export const DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS = deepFreeze(
  semanticMemorySourceSettingsSchema.parse({
    schema: SEMANTIC_MEMORY_SOURCE_SETTINGS_SCHEMA,
    enabled: true,
    scope: {
      effectiveKind: 'tenant',
      preparedKinds: ['workspace', 'user', 'user_workspace'],
    },
    chat: {
      enabled: true,
      postTerminalProcessing: true,
      nextTurnWaitMs: 2_000,
    },
    email: {
      enabled: false,
      defaultHistoryStartAt: null,
      includeThreadContext: true,
      includeAttachments: true,
      defaultProcessingPolicy: 'remote_allowed',
      defaultExcludedContainers: ['spam', 'trash', 'junk'],
    },
    processing: {
      autoReprocessOnMaterialProfileChange: true,
      retryFailedRetryable: true,
    },
  })
)

export const semanticMemoryScopeModeSchema = z
  .object({
    kind: z.enum(['tenant', 'workspace', 'user', 'user_workspace']),
    status: z.enum(['effective', 'prepared_inactive']),
    label: z.string().min(1).max(100),
    mutation_available: z.boolean(),
    reason_code: z.enum(['tenant_scope_effective', 'scope_mode_not_activated']),
  })
  .strict()

export type SemanticMemoryScopeMode = z.infer<typeof semanticMemoryScopeModeSchema>
export type SemanticMemoryScopeKind = SemanticMemoryScopeMode['kind']
export type SemanticMemorySettingSource = 'tenant_override' | 'platform_default' | 'product_default'

export const semanticMemoryEffectiveSettingsResponseSchema = z
  .object({
    schema: z.literal(SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA),
    key: z.literal(SEMANTIC_MEMORY_SOURCES_SETTING_KEY),
    definition_version: z.literal(1),
    source: z.enum(['tenant_override', 'platform_default', 'product_default']),
    revision: z.number().int().nonnegative().nullable(),
    editable: z.boolean(),
    effective_settings: semanticMemorySourceSettingsSchema,
    /**
     * The raw tenant override as stored, `null` when defaults apply. Additive on v1 and optional,
     * so responses from servers that do not send it yet keep parsing (C6-6: no v2 literal).
     */
    requested_settings: semanticMemorySourceSettingsSchema.nullable().optional(),
    mail_processing_permission: z.object({
      allowed: z.boolean(), revision: z.number().int().nonnegative().nullable(), editable: z.boolean(),
    }).strict().optional(),
    runtime_activation: z
      .object({
        state: z.enum(['inactive', 'active']),
        reason_code: z.enum(['release_gate_not_passed', 'settings_disabled', 'settings_applied']),
        last_unit_at: z.string().datetime().nullable().optional(),
        catch_up: z
          .object({
            since: z.string().datetime().nullable(),
            total: z.number().int().nonnegative(),
            completed: z.number().int().nonnegative(),
            failed: z.number().int().nonnegative(),
            admission_excluded_count: z.number().int().nonnegative().optional(),
            gate_counts: z
              .object({
                not_applicable: z.number().int().nonnegative(),
                pending: z.number().int().nonnegative(),
                drop: z.number().int().nonnegative(),
                quarantine: z.number().int().nonnegative(),
                review_fallback: z.number().int().nonnegative(),
                bulk: z.number().int().nonnegative(),
                keep: z.number().int().nonnegative(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
        limitations: z.array(z.string().min(1)).optional(),
        // Private settings display data, never a model-facing tool response.
        limitation_details: z.array(z.object({
          code: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
          count: z.number().int().nonnegative().optional(),
          source_family: z.enum(['email_message', 'email_attachment']).optional(),
        }).strict()).optional(),
      })
      .strict(),
    scope_modes: z.tuple([
      semanticMemoryScopeModeSchema.extend({
        kind: z.literal('tenant'),
        status: z.literal('effective'),
        label: z.literal('Tenant-wide'),
        mutation_available: z.boolean(),
        reason_code: z.literal('tenant_scope_effective'),
      }),
      semanticMemoryScopeModeSchema.extend({
        kind: z.literal('workspace'),
        status: z.literal('prepared_inactive'),
        label: z.literal('Workspace'),
        reason_code: z.literal('scope_mode_not_activated'),
      }),
      semanticMemoryScopeModeSchema.extend({
        kind: z.literal('user'),
        status: z.literal('prepared_inactive'),
        label: z.literal('User'),
        reason_code: z.literal('scope_mode_not_activated'),
      }),
      semanticMemoryScopeModeSchema.extend({
        kind: z.literal('user_workspace'),
        status: z.literal('prepared_inactive'),
        label: z.literal('User within workspace'),
        reason_code: z.literal('scope_mode_not_activated'),
      }),
    ]),
  })
  .strict()

export type SemanticMemoryEffectiveSettingsResponse = z.infer<
  typeof semanticMemoryEffectiveSettingsResponseSchema
>

export const SEMANTIC_MEMORY_SCOPE_MODES = deepFreeze([
  {
    kind: 'tenant',
    status: 'effective',
    label: 'Tenant-wide',
    mutation_available: false,
    reason_code: 'tenant_scope_effective',
  },
  {
    kind: 'workspace',
    status: 'prepared_inactive',
    label: 'Workspace',
    mutation_available: false,
    reason_code: 'scope_mode_not_activated',
  },
  {
    kind: 'user',
    status: 'prepared_inactive',
    label: 'User',
    mutation_available: false,
    reason_code: 'scope_mode_not_activated',
  },
  {
    kind: 'user_workspace',
    status: 'prepared_inactive',
    label: 'User within workspace',
    mutation_available: false,
    reason_code: 'scope_mode_not_activated',
  },
] as const)

export function semanticMemoryScopeModes(
  tenantMutationAvailable: boolean
): SemanticMemoryEffectiveSettingsResponse['scope_modes'] {
  return semanticMemoryEffectiveSettingsResponseSchema.shape.scope_modes.parse(
    SEMANTIC_MEMORY_SCOPE_MODES.map((mode) =>
      mode.kind === 'tenant' ? { ...mode, mutation_available: tenantMutationAvailable } : mode
    )
  )
}

/*
 * Content-safe source status (C6 groundwork).
 *
 * These vocabularies are copies of the runtime constants in
 * `apps/core/src/services/atomic-units/AtomicUnitSourceAdmissionCheckpointContract.ts` and
 * `apps/core/src/services/semantic-memory/registries/SemanticSourceAdapterRegistry.ts`
 * (C6-3: implement now, promote later — core keeps its own definition until promotion).
 * None of the shapes below carry counts, digests, or identifiers beyond the source-family
 * constant (C6-1, C6-2).
 */

/** Copy of `SEMANTIC_SOURCE_COVERAGE_STATES` in the admission checkpoint contract. */
export const SEMANTIC_SOURCE_COVERAGE_STATES = [
  'idle',
  'scanning',
  'current',
  'coverage_expanding',
  'stale_reprocess_required',
  'partial',
  'blocked',
  'failed',
  'invalidating',
  'paused',
  'cancelled',
] as const

export type SemanticSourceCoverageState = (typeof SEMANTIC_SOURCE_COVERAGE_STATES)[number]

/** Copy of `SEMANTIC_SOURCE_CONTROL_STATES` in the admission checkpoint contract. */
export const SEMANTIC_SOURCE_CONTROL_STATES = ['active', 'paused', 'cancel_requested'] as const

export type SemanticSourceControlState = (typeof SEMANTIC_SOURCE_CONTROL_STATES)[number]

/** Copy of `SemanticSourceAdapterRegistrationState` in the source-adapter registry. */
export const SEMANTIC_SOURCE_ADAPTER_STATES = [
  'existing_compatibility',
  'registered',
  'reserved_disabled',
] as const

export type SemanticSourceAdapterState = (typeof SEMANTIC_SOURCE_ADAPTER_STATES)[number]

/**
 * Every aggregate limitation code `SemanticSourceCoverageService.readTenant` can emit. The wire
 * shape stays a bounded string array so a new runtime code arrives raw instead of failing the
 * parse — the UI renders unknown codes verbatim rather than hiding them.
 */
export const SEMANTIC_SOURCE_COVERAGE_LIMITATION_CODES = [
  'SOURCE_COVERAGE_BLOCKED',
  'SOURCE_COVERAGE_CANCELLED',
  'SOURCE_COVERAGE_CANCEL_REQUESTED',
  'SOURCE_COVERAGE_EXPANDING',
  'SOURCE_COVERAGE_FAILED',
  'SOURCE_COVERAGE_IDLE',
  'SOURCE_COVERAGE_PARTIAL',
  'SOURCE_COVERAGE_PAUSED',
  'SOURCE_COVERAGE_SCANNING',
  'SOURCE_COVERAGE_UNKNOWN',
  'SOURCE_POLICY_INVALIDATING',
  'SOURCE_REPROCESS_REQUIRED',
] as const

export type SemanticSourceCoverageLimitationCode =
  (typeof SEMANTIC_SOURCE_COVERAGE_LIMITATION_CODES)[number]

const boundedLimitationCodesSchema = z.array(z.string().trim().min(1).max(100)).max(50)

/**
 * Aggregate coverage status as `GET /api/settings/semantic-memory/source-status` serves it today.
 * Coverage state only: bounded limitation codes, never source content, counts, or identifiers.
 */
export const semanticMemorySourceStatusAggregateSchema = z
  .object({
    force_partial: z.boolean(),
    stale: z.boolean(),
    limitations: boundedLimitationCodesSchema,
  })
  .strict()

export type SemanticMemorySourceStatusAggregate = z.infer<
  typeof semanticMemorySourceStatusAggregateSchema
>

/**
 * One per-family status entry for the upcoming
 * `GET /api/settings/semantic-memory/source-status/sources` endpoint. Timestamps only, no counts
 * (C6-1); no hash or digest exposure (C6-2); the source-family constant is the only identifier.
 */
export const semanticMemorySourceStatusEntrySchema = z
  .object({
    source_family: z.string().trim().min(1).max(100),
    adapter_state: z.enum(SEMANTIC_SOURCE_ADAPTER_STATES),
    admission_enabled: z.boolean(),
    coverage_state: z.enum(SEMANTIC_SOURCE_COVERAGE_STATES),
    control_state: z.enum(SEMANTIC_SOURCE_CONTROL_STATES),
    limitation_codes: boundedLimitationCodesSchema,
    history_start_at: z.string().datetime().nullable(),
    history_end_at: z.string().datetime().nullable(),
    updated_at: z.string().datetime().nullable(),
    admission_revision: z.number().int().nonnegative().nullable(),
  })
  .strict()

export type SemanticMemorySourceStatusEntry = z.infer<typeof semanticMemorySourceStatusEntrySchema>

export const SEMANTIC_MEMORY_SOURCE_STATUS_LIST_SCHEMA =
  'sara.semantic-memory-source-status-list.v1' as const

export const semanticMemorySourceStatusListResponseSchema = z
  .object({
    schema: z.literal(SEMANTIC_MEMORY_SOURCE_STATUS_LIST_SCHEMA),
    sources: z.array(semanticMemorySourceStatusEntrySchema).max(32),
  })
  .strict()

export type SemanticMemorySourceStatusListResponse = z.infer<
  typeof semanticMemorySourceStatusListResponseSchema
>
