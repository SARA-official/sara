import type { Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../../config/database'
import { EffectiveSettingsService } from '../../../settings/EffectiveSettingsService'
import { SEMANTIC_MEMORY_SOURCES_SETTING_KEY, semanticMemorySourceSettingsSchema, type SemanticMemorySourceSettings } from '../../../settings/semantic-memory/contracts'
import {
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionOverrides,
  type SemanticSourceAdmissionRule,
  type SemanticSourceAdmissionSelector,
} from './SemanticSourceAdmissionContracts'
import type {
  PersistedSemanticSourceAdmissionRevision,
  SemanticSourceAdmissionAuditReason,
  SemanticSourceAdmissionDatabase,
} from './SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from './SemanticSourceAdmissionRuleService'

export const SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA =
  'sara.semantic-source-admission-control-plane.v1' as const

const RULE_KEY_PATTERN = /^rule[.]sha256:[a-f0-9]{64}$/
const NIL_UUID = '00000000-0000-0000-0000-000000000000'
export const SEMANTIC_SOURCE_ADMISSION_CONTROL_PRIORITY = 0 as const
export const SEMANTIC_SOURCE_ADMISSION_CONTROL_MAX_WINDOW_MS = 24 * 60 * 60 * 1_000
export const SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS = 5 * 60 * 1_000

const AuthoritySchema = z
  .object({
    tenantId: z
      .string()
      .uuid()
      .refine((value) => value.toLowerCase() !== NIL_UUID),
    actorId: z
      .string()
      .uuid()
      .refine((value) => value.toLowerCase() !== NIL_UUID),
    operationId: z
      .string()
      .uuid()
      .refine((value) => value.toLowerCase() !== NIL_UUID),
    requestId: z.string().trim().min(1).max(200),
  })
  .strict()

const ReadInputSchema = z
  .object({
    tenantId: z
      .string()
      .uuid()
      .refine((value) => value.toLowerCase() !== NIL_UUID),
  })
  .strict()

const EmailSourceFamilySchema = z.enum(['email_message', 'email_thread'])
const DirectionSchema = z.enum(['inbound', 'outbound'])
const NonNilUuidSchema = z
  .string()
  .uuid()
  .refine((value) => value.toLowerCase() !== NIL_UUID)
  .transform((value) => value.toLowerCase())
const OffsetDateTimeSchema = z.string().datetime({ offset: true })

export const SemanticSourceAdmissionControlPlaneAdmitRequestSchema = z
  .object({
    action: z.literal('admit'),
    expected_revision: z.number().int().nonnegative(),
    source_family: EmailSourceFamilySchema,
    source_account_id: NonNilUuidSchema,
    external_container_id: NonNilUuidSchema.nullable().optional(),
    direction: DirectionSchema,
    history_start_at: OffsetDateTimeSchema,
    history_end_at: OffsetDateTimeSchema,
    include_thread_context: z.boolean(),
    reason: z.literal('source_admission_rule_create_or_replace'),
  })
  .strict()
  .superRefine((value, context) => {
    const startAt = Date.parse(value.history_start_at)
    const endAt = Date.parse(value.history_end_at)
    if (startAt >= endAt) {
      context.addIssue({
        code: 'custom',
        path: ['history_end_at'],
        message: 'history end must be after history start',
      })
    }
    if (endAt - startAt > SEMANTIC_SOURCE_ADMISSION_CONTROL_MAX_WINDOW_MS) {
      context.addIssue({
        code: 'custom',
        path: ['history_end_at'],
        message: 'history window exceeds the control-plane bound',
      })
    }
  })

export const SemanticSourceAdmissionControlPlaneRetireRequestSchema = z
  .object({
    action: z.literal('retire'),
    rule_key: z.string().regex(RULE_KEY_PATTERN),
    expected_revision: z.number().int().positive(),
    reason: z.literal('source_admission_rule_retire'),
  })
  .strict()

export const SemanticSourceAdmissionControlPlaneMutationRequestSchema = z.discriminatedUnion(
  'action',
  [
    SemanticSourceAdmissionControlPlaneAdmitRequestSchema,
    SemanticSourceAdmissionControlPlaneRetireRequestSchema,
  ]
)

export type SemanticSourceAdmissionControlPlaneMutationRequest = z.infer<
  typeof SemanticSourceAdmissionControlPlaneMutationRequestSchema
>

export interface SemanticSourceAdmissionControlPlaneRuleSummary {
  readonly source_family: 'email_message' | 'email_thread'
  readonly rule_id: string
  readonly rule_key: string
  readonly operation_id: string
  readonly selector_hash: string
  readonly revision: number
  readonly is_current: boolean
  readonly enabled: boolean
}

export interface SemanticSourceAdmissionControlPlaneRead {
  readonly schema: typeof SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA
  readonly plan: SemanticSourceAdmissionControlPlanePlan
  readonly rules: readonly SemanticSourceAdmissionControlPlaneRuleSummary[]
}

export interface SemanticSourceAdmissionControlPlanePlan {
  readonly source_families: readonly ['email_message', 'email_thread']
  readonly directions: readonly ['inbound', 'outbound']
  readonly max_window_ms: number
  readonly bounded_start_skew_ms: number
  readonly future_end_required: true
  readonly source_account_required: true
  readonly external_container_optional: true
  readonly admission_action: 'include'
  readonly include_thread_context_explicit: true
  readonly include_attachments: boolean
  readonly processing_policy: SemanticMemorySourceSettings['email']['defaultProcessingPolicy']
  readonly priority: typeof SEMANTIC_SOURCE_ADMISSION_CONTROL_PRIORITY
}

// Explicit bounded-canary fallback for tenants without a saved source setting. These defaults
// never override configured production intake; the settings consumer derives that policy.
export const SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_PLAN = Object.freeze({
  source_families: Object.freeze(['email_message', 'email_thread']) as readonly [
    'email_message',
    'email_thread',
  ],
  directions: Object.freeze(['inbound', 'outbound']) as readonly ['inbound', 'outbound'],
  max_window_ms: SEMANTIC_SOURCE_ADMISSION_CONTROL_MAX_WINDOW_MS,
  bounded_start_skew_ms: SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS,
  future_end_required: true,
  source_account_required: true,
  external_container_optional: true,
  admission_action: 'include',
  include_thread_context_explicit: true,
  include_attachments: false,
  processing_policy: 'remote_allowed',
  priority: SEMANTIC_SOURCE_ADMISSION_CONTROL_PRIORITY,
}) satisfies SemanticSourceAdmissionControlPlanePlan

export interface SemanticSourceAdmissionControlPlaneMutationResult {
  readonly schema: typeof SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA
  readonly action: 'admit' | 'retire'
  readonly exact_retry: boolean
  readonly rule: SemanticSourceAdmissionControlPlaneRuleSummary
}

export type SemanticSourceAdmissionControlPlaneErrorCode =
  | 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID'
  | 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_FOUND'
  | 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE'
  | 'SEMANTIC_SOURCE_ADMISSION_CONTROL_STALE_REVISION'
  | 'SEMANTIC_SOURCE_ADMISSION_CONTROL_IDEMPOTENCY_CONFLICT'
  | 'SEMANTIC_SOURCE_ADMISSION_CONTROL_ACTIVE_SCOPE_CONFLICT'
  | 'SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE'

export class SemanticSourceAdmissionControlPlaneError extends Error {
  constructor(readonly code: SemanticSourceAdmissionControlPlaneErrorCode) {
    super(code)
    this.name = 'SemanticSourceAdmissionControlPlaneError'
  }
}

/**
 * Narrow structural boundary to the canonical append-only and atomically audited rule owner.
 * Keeping this injectable makes transport tests independent from PostgreSQL without adding a
 * second persistence implementation.
 */
export interface SemanticSourceAdmissionControlPlaneRulePort {
  readCurrent(input: {
    tenantId: string
    ruleKey: string
  }): Promise<SemanticSourceAdmissionRule | null>
  readCurrentForTenant(input: { tenantId: string }): Promise<readonly SemanticSourceAdmissionRule[]>
  readByOperation(input: {
    tenantId: string
    operationId: string
  }): Promise<SemanticSourceAdmissionRule | null>
  persistAuditedRevision(
    authorityInput: unknown,
    requestInput: unknown,
    auditInput: unknown
  ): Promise<PersistedSemanticSourceAdmissionRevision>
}

export interface SemanticSourceAdmissionControlPlanePort {
  readCurrent(input: { tenantId: string }): Promise<SemanticSourceAdmissionControlPlaneRead>
  mutate(input: {
    tenantId: string
    actorId: string
    operationId: string
    requestId: string
    request: unknown
  }): Promise<SemanticSourceAdmissionControlPlaneMutationResult>
}

/**
 * Canonical Email canary source-admission control plane.
 *
 * Tenant, actor, request and operation identities are server inputs. Public payloads may choose
 * only the two model-origin Email families and their bounded live window. Every other selector and
 * policy field is derived here so a caller cannot widen scope, enable attachments, add party/object
 * selectors, create an exclude rule, or choose a different processing policy.
 */
export class SemanticSourceAdmissionControlPlaneService implements SemanticSourceAdmissionControlPlanePort {
  constructor(
    private readonly rules: SemanticSourceAdmissionControlPlaneRulePort,
    private readonly now: () => number = Date.now,
    private readonly readConfiguredSettings?: (tenantId: string) => Promise<SemanticMemorySourceSettings | null>
  ) {}

  async readCurrent(input: { tenantId: string }): Promise<SemanticSourceAdmissionControlPlaneRead> {
    const parsed = ReadInputSchema.safeParse(input)
    if (!parsed.success) fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID')
    try {
      const current = await this.rules.readCurrentForTenant({ tenantId: parsed.data.tenantId })
      const configured = await this.readConfiguredSettings?.(parsed.data.tenantId)
      return {
        schema: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
        plan: configured ? {
          ...SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_PLAN,
          include_attachments: configured.email.includeAttachments,
          processing_policy: configured.email.defaultProcessingPolicy,
        } : SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_PLAN,
        rules: current
          .filter((rule) => rule.isCurrent && isNarrowEmailCanaryRule(rule))
          .map(projectRule)
          .sort((left, right) => left.rule_key.localeCompare(right.rule_key)),
      }
    } catch (error) {
      throw mapOwnerError(error)
    }
  }

  async mutate(input: {
    tenantId: string
    actorId: string
    operationId: string
    requestId: string
    request: unknown
  }): Promise<SemanticSourceAdmissionControlPlaneMutationResult> {
    const authority = AuthoritySchema.safeParse({
      tenantId: input.tenantId,
      actorId: input.actorId,
      operationId: input.operationId,
      requestId: input.requestId,
    })
    const request = SemanticSourceAdmissionControlPlaneMutationRequestSchema.safeParse(
      input.request
    )
    if (!authority.success || !request.success) {
      fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID')
    }

    if (request.data.action === 'admit') {
      // Once configured, the settings PUT is the sole authority. The legacy bounded canary
      // payload cannot override local-only processing, attachments, dates or enabled state.
      try {
        if (await this.readConfiguredSettings?.(authority.data.tenantId)) {
          fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID')
        }
      } catch (error) {
        throw mapOwnerError(error)
      }
      const now = this.now()
      if (
        Date.parse(request.data.history_start_at) <
          now - SEMANTIC_SOURCE_ADMISSION_CONTROL_START_SKEW_MS ||
        Date.parse(request.data.history_end_at) <= now
      ) {
        let replay: SemanticSourceAdmissionRule | null
        try {
          replay = await this.rules.readByOperation({
            tenantId: authority.data.tenantId,
            operationId: authority.data.operationId,
          })
        } catch (error) {
          throw mapOwnerError(error)
        }
        // A stale window may only reach the canonical persistence owner when this tenant already
        // has the operation. That owner remains responsible for exact payload/actor/revision and
        // audit comparison, returning either an exact retry or an idempotency conflict. A new stale
        // operation is rejected before any mutation.
        if (!replay) fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID')
      }
      const selector = createAdmitSelector(request.data)
      const overrides = createAdmitOverrides(request.data)
      return this.persist({
        action: request.data.action,
        tenantId: authority.data.tenantId,
        actorId: authority.data.actorId,
        operationId: authority.data.operationId,
        requestId: authority.data.requestId,
        expectedRevision: request.data.expected_revision,
        selector,
        overrides,
        reason: request.data.reason,
      })
    }

    return this.retire({
      tenantId: authority.data.tenantId,
      actorId: authority.data.actorId,
      operationId: authority.data.operationId,
      requestId: authority.data.requestId,
      request: request.data,
    })
  }

  private async retire(input: {
    tenantId: string
    actorId: string
    operationId: string
    requestId: string
    request: z.infer<typeof SemanticSourceAdmissionControlPlaneRetireRequestSchema>
  }): Promise<SemanticSourceAdmissionControlPlaneMutationResult> {
    let current: SemanticSourceAdmissionRule | null
    try {
      current = await this.rules.readCurrent({
        tenantId: input.tenantId,
        ruleKey: input.request.rule_key,
      })
    } catch (error) {
      throw mapOwnerError(error)
    }
    if (!current) fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_FOUND')
    if (!current.isCurrent || !isNarrowEmailCanaryRule(current)) {
      fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE')
    }

    const exactRetry =
      !current.overrides.enabled &&
      current.operationId === input.operationId &&
      current.revision === input.request.expected_revision + 1
    if (current.revision !== input.request.expected_revision && !exactRetry) {
      fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_STALE_REVISION')
    }
    if (!current.overrides.enabled && !exactRetry) {
      fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE')
    }

    return this.persist({
      action: 'retire',
      tenantId: input.tenantId,
      actorId: input.actorId,
      operationId: input.operationId,
      requestId: input.requestId,
      expectedRevision: input.request.expected_revision,
      selector: current.selector,
      overrides: { ...current.overrides, enabled: false },
      reason: input.request.reason,
    })
  }

  private async persist(input: {
    action: 'admit' | 'retire'
    tenantId: string
    actorId: string
    operationId: string
    requestId: string
    expectedRevision: number
    selector: SemanticSourceAdmissionSelector
    overrides: SemanticSourceAdmissionOverrides
    reason: SemanticSourceAdmissionAuditReason
  }): Promise<SemanticSourceAdmissionControlPlaneMutationResult> {
    try {
      const persisted = await this.rules.persistAuditedRevision(
        { tenantId: input.tenantId, createdBy: input.actorId },
        {
          operationId: input.operationId,
          expectedRevision: input.expectedRevision,
          selector: input.selector,
          overrides: input.overrides,
        },
        {
          reason: input.reason,
          requestId: input.requestId,
          enforceSingleActiveEmailCanary: true,
        }
      )
      if (!persisted.rule.isCurrent || !isNarrowEmailCanaryRule(persisted.rule)) {
        fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE')
      }
      return {
        schema: SEMANTIC_SOURCE_ADMISSION_CONTROL_PLANE_SCHEMA,
        action: input.action,
        exact_retry: persisted.exactRetry,
        rule: projectRule(persisted.rule),
      }
    } catch (error) {
      throw mapOwnerError(error)
    }
  }
}

export function createSemanticSourceAdmissionControlPlaneService(
  db: Kysely<Database>
): SemanticSourceAdmissionControlPlaneService {
  return new SemanticSourceAdmissionControlPlaneService(
    new SemanticSourceAdmissionRuleService(db as unknown as Kysely<SemanticSourceAdmissionDatabase>),
    Date.now,
    async (tenantId) => {
      const stored = await db.selectFrom('tenant_settings').select('revision')
        .where('tenant_id', '=', tenantId).where('key', '=', SEMANTIC_MEMORY_SOURCES_SETTING_KEY)
        .executeTakeFirst()
      if (!stored) return null
      const resolved = await new EffectiveSettingsService(db).resolve({
        tenantId, key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      })
      return semanticMemorySourceSettingsSchema.parse(resolved.value)
    }
  )
}

function createAdmitSelector(
  input: z.infer<typeof SemanticSourceAdmissionControlPlaneAdmitRequestSchema>
): SemanticSourceAdmissionSelector {
  return normalizeSemanticSourceSelector({
    sourceFamily: input.source_family,
    sourceObjectRefId: null,
    sourceAccountId: input.source_account_id,
    externalContainerId: input.external_container_id ?? null,
    partyRole: 'any',
    partyMatchType: null,
    partyMatchValue: null,
    direction: input.direction,
  })
}

/** Legacy canary only. Configured tenants are rejected before reaching these defaults. */
function createAdmitOverrides(
  input: z.infer<typeof SemanticSourceAdmissionControlPlaneAdmitRequestSchema>
): SemanticSourceAdmissionOverrides {
  return normalizeSemanticSourceAdmissionOverrides({
    enabled: true,
    admissionAction: 'include',
    processingPolicy: 'remote_allowed',
    historyStartAt: input.history_start_at,
    historyEndAt: input.history_end_at,
    includeThreadContext: input.include_thread_context,
    includeAttachments: false,
    attachmentMimeAllowlist: null,
    maxAttachmentBytes: null,
    priority: SEMANTIC_SOURCE_ADMISSION_CONTROL_PRIORITY,
  })
}

/** Identifies only legacy canaries for read/retire; settings-derived policy is not bounded here. */
function isNarrowEmailCanaryRule(rule: SemanticSourceAdmissionRule): boolean {
  const selector = rule.selector
  const overrides = rule.overrides
  const historyStartAt = overrides.historyStartAt
  const historyEndAt = overrides.historyEndAt
  const historyWindowMs =
    historyStartAt === null || historyEndAt === null
      ? Number.NaN
      : Date.parse(historyEndAt) - Date.parse(historyStartAt)
  return (
    (selector.sourceFamily === 'email_message' || selector.sourceFamily === 'email_thread') &&
    selector.sourceObjectRefId === null &&
    isNonNilUuid(selector.sourceAccountId) &&
    (selector.externalContainerId === null || isNonNilUuid(selector.externalContainerId)) &&
    selector.partyRole === 'any' &&
    selector.partyMatchType === null &&
    selector.partyMatchValueNorm === null &&
    (selector.direction === 'inbound' || selector.direction === 'outbound') &&
    overrides.admissionAction === 'include' &&
    overrides.processingPolicy === 'remote_allowed' &&
    historyWindowMs > 0 &&
    historyWindowMs <= SEMANTIC_SOURCE_ADMISSION_CONTROL_MAX_WINDOW_MS &&
    typeof overrides.includeThreadContext === 'boolean' &&
    overrides.includeAttachments === false &&
    overrides.attachmentMimeAllowlist === null &&
    overrides.maxAttachmentBytes === null &&
    overrides.priority === SEMANTIC_SOURCE_ADMISSION_CONTROL_PRIORITY
  )
}

function isNonNilUuid(value: string | null): value is string {
  return value !== null && NonNilUuidSchema.safeParse(value).success
}

function projectRule(
  rule: SemanticSourceAdmissionRule
): SemanticSourceAdmissionControlPlaneRuleSummary {
  if (
    rule.selector.sourceFamily !== 'email_message' &&
    rule.selector.sourceFamily !== 'email_thread'
  ) {
    fail('SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE')
  }
  return {
    source_family: rule.selector.sourceFamily,
    rule_id: rule.id,
    rule_key: rule.ruleKey,
    operation_id: rule.operationId,
    selector_hash: rule.selectorHash,
    revision: rule.revision,
    is_current: rule.isCurrent,
    enabled: rule.overrides.enabled,
  }
}

function mapOwnerError(error: unknown): SemanticSourceAdmissionControlPlaneError {
  if (error instanceof SemanticSourceAdmissionControlPlaneError) return error
  const code = objectErrorCode(error)
  if (code === 'SOURCE_ADMISSION_STALE_REVISION') {
    return new SemanticSourceAdmissionControlPlaneError(
      'SEMANTIC_SOURCE_ADMISSION_CONTROL_STALE_REVISION'
    )
  }
  if (code === 'SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT') {
    return new SemanticSourceAdmissionControlPlaneError(
      'SEMANTIC_SOURCE_ADMISSION_CONTROL_IDEMPOTENCY_CONFLICT'
    )
  }
  if (code === 'SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT') {
    return new SemanticSourceAdmissionControlPlaneError(
      'SEMANTIC_SOURCE_ADMISSION_CONTROL_ACTIVE_SCOPE_CONFLICT'
    )
  }
  if (code === 'SOURCE_ADMISSION_MUTATION_INVALID') {
    return new SemanticSourceAdmissionControlPlaneError('SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID')
  }
  return new SemanticSourceAdmissionControlPlaneError(
    'SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE'
  )
}

function objectErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : null
}

function fail(code: SemanticSourceAdmissionControlPlaneErrorCode): never {
  throw new SemanticSourceAdmissionControlPlaneError(code)
}
