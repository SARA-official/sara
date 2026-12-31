import type { ColumnType, Selectable } from 'kysely'
import { z } from 'zod'

import type { SemanticSourceAdmissionCheckpointTable } from '../../../config/database'
import {
  SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA,
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionRule,
} from './SemanticSourceAdmissionContracts'

/**
 * Persistence-shaped declarations behind `SemanticSourceAdmissionRuleService`: the append-versioned
 * rule row, the Kysely database slice the service is constructed over, the request/audit schemas it
 * validates against, its error taxonomy, and the pure row/audit translations those imply.
 *
 * Split out of the service module so the service stays inside the <600-line bound the semantic
 * memory F0 architecture spec enforces on every module in its frozen inventory. Nothing here is
 * new: every declaration moved verbatim, and the ones the service consumes are exported for it.
 */

interface SemanticSourceAdmissionRuleRow {
  id: string
  tenant_id: string
  workspace_key: string
  scope_kind: 'tenant'
  owner_user_id: string | null
  rule_key: string
  revision: number
  is_current: boolean
  enabled: boolean
  source_family: string
  source_object_ref_id: string | null
  source_account_id: string | null
  external_container_id: string | null
  party_role: string
  party_match_type: string | null
  party_match_value_norm: string | null
  direction: string
  admission_action: string
  processing_policy: string
  history_start_at: Date | null
  history_end_at: Date | null
  include_thread_context: boolean | null
  include_attachments: boolean | null
  attachment_mime_allowlist: string[] | null
  max_attachment_bytes: ColumnType<string | null, number | null, number | null>
  priority: number
  selector_hash: string
  supersedes_rule_id: string | null
  operation_id: string
  created_by: string
  created_at: Date
  retired_at: Date | null
}

export type SemanticSourceAdmissionDatabase = {
  semantic_source_admission_rule: SemanticSourceAdmissionRuleRow
  semantic_source_admission_checkpoint: SemanticSourceAdmissionCheckpointTable
}

export const AuthoritySchema = z
  .object({
    tenantId: z.string().uuid(),
    createdBy: z.string().uuid(),
  })
  .strict()
export const RevisionRequestSchema = z
  .object({
    operationId: z.string().uuid(),
    expectedRevision: z.number().int().nonnegative(),
    selector: z.unknown(),
    overrides: z.unknown(),
  })
  .strict()
export const SEMANTIC_SOURCE_ADMISSION_AUDIT_REASONS = [
  'source_admission_rule_create_or_replace',
  'source_admission_rule_retire',
] as const
export type SemanticSourceAdmissionAuditReason =
  (typeof SEMANTIC_SOURCE_ADMISSION_AUDIT_REASONS)[number]
export const AuditInputSchema = z
  .object({
    reason: z.enum(SEMANTIC_SOURCE_ADMISSION_AUDIT_REASONS),
    requestId: z
      .string()
      .trim()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:-]+$/)
      .nullable()
      .optional(),
    enforceSingleActiveEmailCanary: z.literal(true),
  })
  .strict()

export const SEMANTIC_SOURCE_ADMISSION_AUDIT_CAPABILITY = 'workspace.ai_runtime.manage' as const
export const SEMANTIC_SOURCE_ADMISSION_AUDIT_VALUE_SCHEMA =
  'sara.semantic-source-admission-audit-value.v1' as const
export const SEMANTIC_SOURCE_ADMISSION_AUDIT_SETTING_PREFIX = 'semantic_source_admission:'
export const SEMANTIC_SOURCE_ADMISSION_AUDIT_IDEMPOTENCY_PREFIX = 'semantic-source-admission-rule:'
const AuditValueSchema = z
  .object({
    schema: z.literal(SEMANTIC_SOURCE_ADMISSION_AUDIT_VALUE_SCHEMA),
    rule_key: z.string().regex(/^rule[.]sha256:[a-f0-9]{64}$/),
    revision: z.number().int().positive(),
    selector_hash: z.string().regex(/^[a-f0-9]{64}$/),
    source_family: z.enum(['chat', 'email_message', 'email_thread', 'email_attachment']),
    enabled: z.boolean(),
    admission_action: z.enum(['include', 'exclude']),
    processing_policy: z.enum(['inherit', 'deterministic_only', 'local_only', 'remote_allowed']),
  })
  .strict()

export const RETRYABLE_POSTGRES_CODES = new Set(['40001', '40P01', '55P03'])
export const MAX_TRANSACTION_ATTEMPTS = 5

export type SemanticSourceAdmissionRuleServiceErrorCode =
  | 'SOURCE_ADMISSION_MUTATION_INVALID'
  | 'SOURCE_ADMISSION_STALE_REVISION'
  | 'SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT'
  | 'SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT'
  | 'SOURCE_ADMISSION_TRANSACTION_RETRY_EXHAUSTED'
  | 'SOURCE_ADMISSION_PERSISTED_ROW_INVALID'

export class SemanticSourceAdmissionRuleServiceError extends Error {
  constructor(readonly code: SemanticSourceAdmissionRuleServiceErrorCode) {
    super(code)
    this.name = 'SemanticSourceAdmissionRuleServiceError'
  }
}

export interface PersistedSemanticSourceAdmissionRevision {
  readonly rule: SemanticSourceAdmissionRule
  readonly exactRetry: boolean
}

export function rowToRule(
  row: Selectable<SemanticSourceAdmissionRuleRow>
): SemanticSourceAdmissionRule {
  try {
    const selector = normalizeSemanticSourceSelector({
      sourceFamily: row.source_family,
      sourceObjectRefId: row.source_object_ref_id,
      sourceAccountId: row.source_account_id,
      externalContainerId: row.external_container_id,
      partyRole: row.party_role,
      partyMatchType: row.party_match_type,
      partyMatchValue: row.party_match_value_norm,
      direction: row.direction,
    })
    const overrides = normalizeSemanticSourceAdmissionOverrides({
      enabled: row.enabled,
      admissionAction: row.admission_action,
      processingPolicy: row.processing_policy,
      historyStartAt: row.history_start_at?.toISOString() ?? null,
      historyEndAt: row.history_end_at?.toISOString() ?? null,
      includeThreadContext: row.include_thread_context,
      includeAttachments: row.include_attachments,
      attachmentMimeAllowlist: row.attachment_mime_allowlist,
      maxAttachmentBytes:
        row.max_attachment_bytes === null ? null : Number(row.max_attachment_bytes),
      priority: row.priority,
    })
    return {
      schema: SEMANTIC_SOURCE_ADMISSION_RULE_SCHEMA,
      id: row.id,
      tenantId: row.tenant_id,
      workspaceKey: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
      scopeKind: 'tenant',
      ownerUserId: null,
      ruleKey: row.rule_key,
      revision: row.revision,
      isCurrent: row.is_current,
      selector,
      overrides,
      selectorHash: row.selector_hash,
      supersedesRuleId: row.supersedes_rule_id,
      operationId: row.operation_id,
      createdBy: row.created_by,
      createdAt: row.created_at,
      retiredAt: row.retired_at,
    }
  } catch {
    fail('SOURCE_ADMISSION_PERSISTED_ROW_INVALID')
  }
}

export function auditValue(rule: SemanticSourceAdmissionRule): z.infer<typeof AuditValueSchema> {
  return AuditValueSchema.parse({
    schema: SEMANTIC_SOURCE_ADMISSION_AUDIT_VALUE_SCHEMA,
    rule_key: rule.ruleKey,
    revision: rule.revision,
    selector_hash: rule.selectorHash,
    source_family: rule.selector.sourceFamily,
    enabled: rule.overrides.enabled,
    admission_action: rule.overrides.admissionAction,
    processing_policy: rule.overrides.processingPolicy,
  })
}

export function postgresErrorCode(error: unknown): string | null {
  if (!error || typeof error !== 'object') return null
  const code = Reflect.get(error, 'code')
  return typeof code === 'string' ? code : null
}

export function fail(code: SemanticSourceAdmissionRuleServiceErrorCode): never {
  throw new SemanticSourceAdmissionRuleServiceError(code)
}
