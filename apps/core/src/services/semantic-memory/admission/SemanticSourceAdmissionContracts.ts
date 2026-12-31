import { createHash } from 'node:crypto'

import { z } from 'zod'

export const TENANT_WIDE_SEMANTIC_WORKSPACE_KEY = '00000000-0000-0000-0000-000000000000'
export const SEMANTIC_SOURCE_ADMISSION_SELECTOR_SCHEMA =
  'sara.semantic-source-admission-selector.v1'
export const SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA = 'sara.semantic-source-admission-rule.v1'

const UUID_PATTERN = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const HASH_PATTERN = /^[a-f0-9]{64}$/
const RULE_KEY_PATTERN = /^rule[.]sha256:[a-f0-9]{64}$/

const NonNilUuidSchema = z
  .string()
  .regex(UUID_PATTERN)
  .refine((value) => value.toLowerCase() !== TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
  .transform((value) => value.toLowerCase())

const NullableNonNilUuidSchema = NonNilUuidSchema.nullable()

export const SemanticSourceFamilySchema = z.enum([
  'chat',
  'email_message',
  'email_thread',
  'email_attachment',
])
export type SemanticSourceFamily = z.infer<typeof SemanticSourceFamilySchema>

export const SemanticSourcePartyRoleSchema = z.enum(['any', 'sender', 'recipient', 'counterparty'])
export type SemanticSourcePartyRole = z.infer<typeof SemanticSourcePartyRoleSchema>

export const SemanticSourcePartyMatchTypeSchema = z.enum(['exact_email', 'domain'])
export type SemanticSourcePartyMatchType = z.infer<typeof SemanticSourcePartyMatchTypeSchema>

export const SemanticSourceDirectionSchema = z.enum(['any', 'inbound', 'outbound'])
export type SemanticSourceDirection = z.infer<typeof SemanticSourceDirectionSchema>

export const SemanticSourceAdmissionActionSchema = z.enum(['include', 'exclude'])
export type SemanticSourceAdmissionAction = z.infer<typeof SemanticSourceAdmissionActionSchema>

export const SemanticSourceProcessingPolicySchema = z.enum([
  'inherit',
  'deterministic_only',
  'local_only',
  'remote_allowed',
])
export type SemanticSourceProcessingPolicy = z.infer<typeof SemanticSourceProcessingPolicySchema>

const SemanticSourceSelectorInputSchema = z
  .object({
    sourceFamily: SemanticSourceFamilySchema,
    sourceObjectRefId: NullableNonNilUuidSchema,
    sourceAccountId: NullableNonNilUuidSchema,
    externalContainerId: NullableNonNilUuidSchema,
    partyRole: SemanticSourcePartyRoleSchema,
    partyMatchType: SemanticSourcePartyMatchTypeSchema.nullable(),
    partyMatchValue: z.string().trim().min(1).max(320).nullable().optional(),
    partyMatchValueNorm: z.string().trim().min(1).max(320).nullable().optional(),
    direction: SemanticSourceDirectionSchema,
  })
  .strict()

export interface SemanticSourceAdmissionSelector {
  readonly sourceFamily: SemanticSourceFamily
  readonly sourceObjectRefId: string | null
  readonly sourceAccountId: string | null
  readonly externalContainerId: string | null
  readonly partyRole: SemanticSourcePartyRole
  readonly partyMatchType: SemanticSourcePartyMatchType | null
  readonly partyMatchValueNorm: string | null
  readonly direction: SemanticSourceDirection
}

export const SemanticSourceAdmissionOverridesSchema = z
  .object({
    enabled: z.boolean(),
    admissionAction: SemanticSourceAdmissionActionSchema,
    processingPolicy: SemanticSourceProcessingPolicySchema,
    historyStartAt: z.string().datetime({ offset: true }).nullable(),
    historyEndAt: z.string().datetime({ offset: true }).nullable(),
    includeThreadContext: z.boolean().nullable(),
    includeAttachments: z.boolean().nullable(),
    attachmentMimeAllowlist: z
      .array(
        z
          .string()
          .trim()
          .min(1)
          .max(255)
          .transform((value) => value.toLowerCase())
      )
      .min(1)
      .max(100)
      .nullable(),
    maxAttachmentBytes: z.number().int().positive().safe().nullable(),
    priority: z.number().int().min(-100_000).max(100_000),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      value.historyStartAt !== null &&
      value.historyEndAt !== null &&
      Date.parse(value.historyStartAt) > Date.parse(value.historyEndAt)
    ) {
      context.addIssue({
        code: 'custom',
        path: ['historyEndAt'],
        message: 'history end must not precede history start',
      })
    }
  })

export type SemanticSourceAdmissionOverrides = z.infer<
  typeof SemanticSourceAdmissionOverridesSchema
>

export const SemanticSourceAdmissionRuleSchema = z
  .object({
    schema: z.literal(SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA),
    id: NonNilUuidSchema,
    tenantId: NonNilUuidSchema,
    workspaceKey: z.literal(TENANT_WIDE_SEMANTIC_WORKSPACE_KEY),
    scopeKind: z.literal('tenant'),
    ownerUserId: z.null(),
    ruleKey: z.string().regex(RULE_KEY_PATTERN),
    revision: z.number().int().positive(),
    isCurrent: z.boolean(),
    selector: z.custom<SemanticSourceAdmissionSelector>(),
    overrides: SemanticSourceAdmissionOverridesSchema,
    selectorHash: z.string().regex(HASH_PATTERN),
    supersedesRuleId: NullableNonNilUuidSchema,
    operationId: NonNilUuidSchema,
    createdBy: NonNilUuidSchema,
    createdAt: z.date(),
    retiredAt: z.date().nullable(),
  })
  .strict()

export type SemanticSourceAdmissionRule = z.infer<typeof SemanticSourceAdmissionRuleSchema>

export type SemanticSourceAdmissionContractErrorCode =
  | 'SOURCE_ADMISSION_SELECTOR_INVALID'
  | 'SOURCE_ADMISSION_OVERRIDES_INVALID'

export class SemanticSourceAdmissionContractError extends Error {
  constructor(readonly code: SemanticSourceAdmissionContractErrorCode) {
    super(code)
    this.name = 'SemanticSourceAdmissionContractError'
  }
}

export function normalizeSemanticSourceSelector(input: unknown): SemanticSourceAdmissionSelector {
  const parsed = SemanticSourceSelectorInputSchema.safeParse(input)
  if (!parsed.success) {
    throw new SemanticSourceAdmissionContractError('SOURCE_ADMISSION_SELECTOR_INVALID')
  }
  const value = parsed.data
  if (value.partyMatchValue !== undefined && value.partyMatchValueNorm !== undefined) {
    throw new SemanticSourceAdmissionContractError('SOURCE_ADMISSION_SELECTOR_INVALID')
  }
  const partyMatchValueNorm = normalizePartyValue(
    value.partyMatchType,
    value.partyMatchValueNorm ?? value.partyMatchValue ?? null
  )
  const hasParty = value.partyRole !== 'any'
  if (
    hasParty !== (value.partyMatchType !== null && partyMatchValueNorm !== null) ||
    (value.partyRole === 'any' &&
      (value.partyMatchType !== null || partyMatchValueNorm !== null)) ||
    (value.sourceObjectRefId !== null &&
      (value.sourceAccountId === null ||
        value.externalContainerId === null ||
        value.partyRole === 'any' ||
        value.partyMatchType !== 'exact_email'))
  ) {
    throw new SemanticSourceAdmissionContractError('SOURCE_ADMISSION_SELECTOR_INVALID')
  }
  return {
    sourceFamily: value.sourceFamily,
    sourceObjectRefId: value.sourceObjectRefId,
    sourceAccountId: value.sourceAccountId,
    externalContainerId: value.externalContainerId,
    partyRole: value.partyRole,
    partyMatchType: value.partyMatchType,
    partyMatchValueNorm,
    direction: value.direction,
  }
}

export function normalizeSemanticSourceAdmissionOverrides(
  input: unknown
): SemanticSourceAdmissionOverrides {
  const parsed = SemanticSourceAdmissionOverridesSchema.safeParse(input)
  if (!parsed.success) {
    throw new SemanticSourceAdmissionContractError('SOURCE_ADMISSION_OVERRIDES_INVALID')
  }
  return {
    ...parsed.data,
    historyStartAt:
      parsed.data.historyStartAt === null
        ? null
        : new Date(parsed.data.historyStartAt).toISOString(),
    historyEndAt:
      parsed.data.historyEndAt === null ? null : new Date(parsed.data.historyEndAt).toISOString(),
    attachmentMimeAllowlist:
      parsed.data.attachmentMimeAllowlist === null
        ? null
        : [...new Set(parsed.data.attachmentMimeAllowlist)].sort(),
  }
}

export function deriveSemanticSourceRuleKey(selector: SemanticSourceAdmissionSelector): string {
  return `rule.sha256:${hashCanonical({
    schema: SEMANTIC_SOURCE_ADMISSION_SELECTOR_SCHEMA,
    selector: selectorHashPayload(selector),
  })}`
}

export function deriveSemanticSourceSelectorHash(input: {
  selector: SemanticSourceAdmissionSelector
  overrides: SemanticSourceAdmissionOverrides
}): string {
  return hashCanonical({
    schema: SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA,
    selector: selectorHashPayload(input.selector),
    overrides: {
      enabled: input.overrides.enabled,
      admission_action: input.overrides.admissionAction,
      processing_policy: input.overrides.processingPolicy,
      history_start_at: input.overrides.historyStartAt,
      history_end_at: input.overrides.historyEndAt,
      include_thread_context: input.overrides.includeThreadContext,
      include_attachments: input.overrides.includeAttachments,
      attachment_mime_allowlist: input.overrides.attachmentMimeAllowlist,
      max_attachment_bytes: input.overrides.maxAttachmentBytes,
      priority: input.overrides.priority,
    },
  })
}

function selectorHashPayload(selector: SemanticSourceAdmissionSelector) {
  return {
    source_family: selector.sourceFamily,
    source_object_ref_id: selector.sourceObjectRefId,
    source_account_id: selector.sourceAccountId,
    external_container_id: selector.externalContainerId,
    party_role: selector.partyRole,
    party_match_type: selector.partyMatchType,
    party_match_value_norm: selector.partyMatchValueNorm,
    direction: selector.direction,
  }
}

function normalizePartyValue(
  matchType: SemanticSourcePartyMatchType | null,
  value: string | null
): string | null {
  if (matchType === null || value === null) return null
  const normalized = value.trim().toLowerCase()
  if (matchType === 'exact_email') {
    const parts = normalized.split('@')
    if (parts.length !== 2 || parts.some((part) => part.length === 0)) {
      throw new SemanticSourceAdmissionContractError('SOURCE_ADMISSION_SELECTOR_INVALID')
    }
    return normalized
  }
  const domain = normalized.replace(/^@/u, '')
  if (!domain.includes('.') || domain.includes('@') || domain.startsWith('.')) {
    throw new SemanticSourceAdmissionContractError('SOURCE_ADMISSION_SELECTOR_INVALID')
  }
  return domain
}

function hashCanonical(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  return `{${Object.entries(value as Record<string, unknown>)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([key, nested]) => `${JSON.stringify(key)}:${canonicalJson(nested)}`)
    .join(',')}}`
}
