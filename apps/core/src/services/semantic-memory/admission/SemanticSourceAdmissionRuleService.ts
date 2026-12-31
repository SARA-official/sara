import { applySettingsAdmissionCoverage } from './SemanticSourceAdmissionSettingsCoverage'
import { isDeepStrictEqual } from 'node:util'
import { randomUUID } from 'node:crypto'

import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'

import { writeSettingsMutationAudit } from '../../../settings/SettingsAuditService'
import {
  TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
  deriveSemanticSourceRuleKey,
  deriveSemanticSourceSelectorHash,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionRule,
  type SemanticSourceAdmissionSelector,
} from './SemanticSourceAdmissionContracts'
import {
  classifySemanticSourceAdmissionPolicyChange,
  deriveSemanticSourceAdmissionPolicyIdentity,
  type SemanticSourceAdmissionPolicyChangeKind,
} from './SemanticSourceAdmissionPolicyIdentity'
import {
  AuditInputSchema,
  AuthoritySchema,
  MAX_TRANSACTION_ATTEMPTS,
  RETRYABLE_POSTGRES_CODES,
  RevisionRequestSchema,
  SEMANTIC_SOURCE_ADMISSION_AUDIT_CAPABILITY,
  SEMANTIC_SOURCE_ADMISSION_AUDIT_IDEMPOTENCY_PREFIX,
  SEMANTIC_SOURCE_ADMISSION_AUDIT_SETTING_PREFIX,
  SemanticSourceAdmissionRuleServiceError,
  auditValue,
  fail,
  postgresErrorCode,
  rowToRule,
  type PersistedSemanticSourceAdmissionRevision,
  type SemanticSourceAdmissionAuditReason,
  type SemanticSourceAdmissionDatabase,
} from './SemanticSourceAdmissionRuleContracts'
import {
  findById,
  findByOperation,
  findCurrent,
  listCurrent,
} from './SemanticSourceAdmissionRuleQueries'

/**
 * Inactive persistence boundary for append-versioned source-admission rules.
 *
 * Authenticated tenant/actor authority remains a route/control-plane concern. This service owns
 * deterministic normalization, idempotency, revision fencing, one-transaction predecessor
 * retirement, and the canonical audited mutation variant. It registers no source object and
 * activates no runtime consumer.
 */
export class SemanticSourceAdmissionRuleService {
  constructor(private readonly db: Kysely<SemanticSourceAdmissionDatabase>) {}

  async persistRevision(
    authorityInput: unknown,
    requestInput: unknown
  ): Promise<PersistedSemanticSourceAdmissionRevision> {
    return this.persistRevisionInternal(authorityInput, requestInput, null)
  }

  /**
   * Canonical control-plane mutation. The immutable revision, predecessor retirement, coverage
   * transition and content-free settings audit are committed or rolled back as one serializable
   * transaction.
   */
  async persistAuditedRevision(
    authorityInput: unknown,
    requestInput: unknown,
    auditInput: unknown
  ): Promise<PersistedSemanticSourceAdmissionRevision> {
    const audit = AuditInputSchema.safeParse(auditInput)
    if (!audit.success) fail('SOURCE_ADMISSION_MUTATION_INVALID')
    return this.persistRevisionInternal(authorityInput, requestInput, audit.data)
  }

  /** Internal settings consumer. Requires the enclosing settings transaction and its author. */
  async persistSettingsDerivedRevision(
    authorityInput: { tenantId: string; createdBy: string },
    requestInput: z.infer<typeof RevisionRequestSchema>,
    settingsRevision: number,
    settingsChangeKind?: Exclude<SemanticSourceAdmissionPolicyChangeKind, 'none'>
  ): Promise<PersistedSemanticSourceAdmissionRevision> {
    if (!this.db.isTransaction) fail('SOURCE_ADMISSION_MUTATION_INVALID')
    const stored = await sql<{ revision: number; author: string | null }>`
      SELECT revision, COALESCE(updated_by, created_by)::text AS author
      FROM public.tenant_settings
      WHERE tenant_id = ${authorityInput.tenantId}::uuid
        AND key = 'semantic_memory.sources.v1'
      FOR UPDATE
    `.execute(this.db)
    if (stored.rows.length !== 1 || Number(stored.rows[0]?.revision) !== settingsRevision ||
        stored.rows[0]?.author !== authorityInput.createdBy) {
      fail('SOURCE_ADMISSION_STALE_REVISION')
    }
    const overrides = normalizeSemanticSourceAdmissionOverrides(requestInput.overrides)
    return this.persistRevisionInternal(authorityInput, requestInput, {
      reason: overrides.enabled ? 'source_admission_rule_create_or_replace' : 'source_admission_rule_retire',
      requestId: `semantic-memory-settings:${settingsRevision}`,
      actorKind: 'service', settingsAdmissionOnly: true, settingsChangeKind,
    })
  }

  private async persistRevisionInternal(
    authorityInput: unknown,
    requestInput: unknown,
    audit: (Omit<z.infer<typeof AuditInputSchema>, 'enforceSingleActiveEmailCanary'> & {
      enforceSingleActiveEmailCanary?: true
      actorKind?: 'service'
      settingsAdmissionOnly?: true
      settingsChangeKind?: Exclude<SemanticSourceAdmissionPolicyChangeKind, 'none'>
    }) | null
  ): Promise<PersistedSemanticSourceAdmissionRevision> {
    const authority = AuthoritySchema.safeParse(authorityInput)
    const request = RevisionRequestSchema.safeParse(requestInput)
    if (!authority.success || !request.success) {
      fail('SOURCE_ADMISSION_MUTATION_INVALID')
    }
    const selector = normalizeSemanticSourceSelector(request.data.selector)
    const overrides = normalizeSemanticSourceAdmissionOverrides(request.data.overrides)
    if (
      audit &&
      ((audit.reason === 'source_admission_rule_retire' && overrides.enabled) ||
        (audit.reason === 'source_admission_rule_create_or_replace' && !overrides.enabled))
    ) {
      fail('SOURCE_ADMISSION_MUTATION_INVALID')
    }
    const ruleKey = deriveSemanticSourceRuleKey(selector)
    const selectorHash = deriveSemanticSourceSelectorHash({ selector, overrides })

    for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
      try {
        const persist = async (transaction: Transaction<SemanticSourceAdmissionDatabase>) => {
            await sql.raw("SET LOCAL lock_timeout = '500ms'").execute(transaction)
            await sql.raw("SET LOCAL statement_timeout = '3000ms'").execute(transaction)
            if (audit?.enforceSingleActiveEmailCanary) {
              await sql`
                SELECT pg_advisory_xact_lock(
                  hashtextextended(
                    ${`semantic-source-admission-control:${authority.data.tenantId}`},
                    0
                  )
                )
              `.execute(transaction)
              if (audit.reason === 'source_admission_rule_create_or_replace') {
                // Same tenant lock as the settings consumer. A public bounded canary must not
                // create a temporary override after the tenant configured its source policy.
                const configured = await sql<{ configured: boolean }>`SELECT EXISTS (
                  SELECT 1 FROM public.tenant_settings
                  WHERE tenant_id = ${authority.data.tenantId}::uuid
                    AND key = 'semantic_memory.sources.v1'
                ) AS configured`.execute(transaction)
                if (configured.rows[0]?.configured) fail('SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT')
              }
            }
            await sql`
              SELECT pg_advisory_xact_lock(
                hashtextextended(
                  ${`semantic-source-operation:${authority.data.tenantId}:${request.data.operationId}`},
                  0
                )
              )
            `.execute(transaction)
            await sql`
              SELECT pg_advisory_xact_lock(
                hashtextextended(
                  ${`semantic-source-rule:${authority.data.tenantId}:${ruleKey}`},
                  0
                )
              )
            `.execute(transaction)

            if (audit?.enforceSingleActiveEmailCanary) {
              await this.assertSingleActiveEmailCanary({
                transaction,
                tenantId: authority.data.tenantId,
                ruleKey,
              })
            }

            const replay = await findByOperation(
              transaction,
              authority.data.tenantId,
              request.data.operationId
            )
            if (replay) {
              if (
                replay.ruleKey !== ruleKey ||
                replay.selectorHash !== selectorHash ||
                replay.createdBy !== authority.data.createdBy ||
                replay.revision - 1 !== request.data.expectedRevision
              ) {
                fail('SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT')
              }
              if (audit) {
                await this.ensureAudit({
                  transaction,
                  tenantId: authority.data.tenantId,
                  actorId: authority.data.createdBy,
                  rule: replay,
                  reason: audit.reason,
                  requestId: audit.requestId ?? null,
                  exactRetry: true,
                  actorKind: audit.actorKind,
                })
              }
              return { rule: replay, exactRetry: true }
            }

            const current = await findCurrent(transaction, authority.data.tenantId, ruleKey, true)
            const currentRevision = current?.revision ?? 0
            if (currentRevision !== request.data.expectedRevision) {
              fail('SOURCE_ADMISSION_STALE_REVISION')
            }
            if (audit?.reason === 'source_admission_rule_retire' && !current) {
              fail('SOURCE_ADMISSION_MUTATION_INVALID')
            }

            const createdAt = new Date()
            if (current) {
              await transaction
                .updateTable('semantic_source_admission_rule')
                .set({ is_current: false, retired_at: createdAt })
                .where('tenant_id', '=', authority.data.tenantId)
                .where('id', '=', current.id)
                .where('is_current', '=', true)
                .executeTakeFirstOrThrow()
            }

            const next = await transaction
              .insertInto('semantic_source_admission_rule')
              .values({
                id: randomUUID(),
                tenant_id: authority.data.tenantId,
                workspace_key: TENANT_WIDE_SEMANTIC_WORKSPACE_KEY,
                scope_kind: 'tenant',
                owner_user_id: null,
                rule_key: ruleKey,
                revision: currentRevision + 1,
                is_current: true,
                enabled: overrides.enabled,
                source_family: selector.sourceFamily,
                source_object_ref_id: selector.sourceObjectRefId,
                source_account_id: selector.sourceAccountId,
                external_container_id: selector.externalContainerId,
                party_role: selector.partyRole,
                party_match_type: selector.partyMatchType,
                party_match_value_norm: selector.partyMatchValueNorm,
                direction: selector.direction,
                admission_action: overrides.admissionAction,
                processing_policy: overrides.processingPolicy,
                history_start_at:
                  overrides.historyStartAt === null ? null : new Date(overrides.historyStartAt),
                history_end_at:
                  overrides.historyEndAt === null ? null : new Date(overrides.historyEndAt),
                include_thread_context: overrides.includeThreadContext,
                include_attachments: overrides.includeAttachments,
                attachment_mime_allowlist: overrides.attachmentMimeAllowlist,
                max_attachment_bytes: overrides.maxAttachmentBytes,
                priority: overrides.priority,
                selector_hash: selectorHash,
                supersedes_rule_id: current?.id ?? null,
                operation_id: request.data.operationId,
                created_by: authority.data.createdBy,
                created_at: createdAt,
                retired_at: null,
              })
              .returningAll()
              .executeTakeFirstOrThrow()
            const rule = rowToRule(next)
            if (
              !isDeepStrictEqual(rule.selector, selector) ||
              !isDeepStrictEqual(rule.overrides, overrides)
            ) {
              fail('SOURCE_ADMISSION_PERSISTED_ROW_INVALID')
            }
            const changeKind = audit?.settingsChangeKind ?? classifySemanticSourceAdmissionPolicyChange({
              current,
              next: overrides,
            })
            if (changeKind !== 'none') {
              const currentRules = await listCurrent(transaction, authority.data.tenantId)
              const identity = deriveSemanticSourceAdmissionPolicyIdentity(
                currentRules.filter(candidate => candidate.selector.sourceFamily === selector.sourceFamily))
              if (audit?.settingsAdmissionOnly) {
                await applySettingsAdmissionCoverage(transaction, {
                  tenantId: authority.data.tenantId, sourceFamily: selector.sourceFamily, identity, changeKind,
                })
              } else await this.markAffectedCoverage({
                transaction, tenantId: authority.data.tenantId, selector, changeKind, identity,
              })
            }
            if (audit) {
              await this.ensureAudit({
                transaction,
                tenantId: authority.data.tenantId,
                actorId: authority.data.createdBy,
                rule,
                reason: audit.reason,
                requestId: audit.requestId ?? null,
                predecessor: current,
                exactRetry: false,
                actorKind: audit.actorKind,
              })
            }
            return { rule, exactRetry: false }
        }
        // Settings synchronize all directions and retire their predecessors in one transaction.
        // Reuse that transaction instead of attempting a nested Kysely transaction.
        return this.db.isTransaction
          ? await persist(this.db as Transaction<SemanticSourceAdmissionDatabase>)
          : await this.db.transaction().setIsolationLevel('serializable').execute(persist)
      } catch (error) {
        if (this.db.isTransaction || error instanceof SemanticSourceAdmissionRuleServiceError) throw error
        if (!RETRYABLE_POSTGRES_CODES.has(postgresErrorCode(error) ?? '')) throw error
        if (attempt === MAX_TRANSACTION_ATTEMPTS - 1) {
          fail('SOURCE_ADMISSION_TRANSACTION_RETRY_EXHAUSTED')
        }
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
      }
    }
    fail('SOURCE_ADMISSION_TRANSACTION_RETRY_EXHAUSTED')
  }

  async readByOperation(input: {
    tenantId: string
    operationId: string
  }): Promise<SemanticSourceAdmissionRule | null> {
    const parsed = z
      .object({ tenantId: z.string().uuid(), operationId: z.string().uuid() })
      .strict()
      .safeParse(input)
    if (!parsed.success) fail('SOURCE_ADMISSION_MUTATION_INVALID')
    return findByOperation(this.db, parsed.data.tenantId, parsed.data.operationId)
  }

  async readCurrent(input: { tenantId: string; ruleKey: string }) {
    const tenantId = z.string().uuid().safeParse(input.tenantId)
    if (!tenantId.success || !/^rule[.]sha256:[a-f0-9]{64}$/.test(input.ruleKey)) {
      fail('SOURCE_ADMISSION_MUTATION_INVALID')
    }
    return findCurrent(this.db, tenantId.data, input.ruleKey)
  }

  async readCurrentForTenant(input: {
    tenantId: string
  }): Promise<readonly SemanticSourceAdmissionRule[]> {
    const tenantId = z.string().uuid().safeParse(input.tenantId)
    if (!tenantId.success) fail('SOURCE_ADMISSION_MUTATION_INVALID')
    return listCurrent(this.db, tenantId.data)
  }

  /**
   * Bounded policy-origin tenant scope for discovery. This reads rule metadata only and applies an
   * optional requested scope in SQL before any adapter can read a canonical source or checkpoint.
   */
  async listCurrentEnabledIncludeTenantIds(input: {
    sourceFamily: 'email_message' | 'email_thread' | 'email_attachment'
    tenantIds?: readonly string[] | null
    requireAttachments?: boolean
    limit: number
  }): Promise<readonly string[]> {
    const tenantIds = input.tenantIds == null ? null : [...new Set(input.tenantIds)].sort()
    const parsedTenantIds = z.array(z.string().uuid()).safeParse(tenantIds ?? [])
    if (
      !parsedTenantIds.success ||
      !Number.isSafeInteger(input.limit) ||
      input.limit < 1 ||
      input.limit > 100
    ) {
      fail('SOURCE_ADMISSION_MUTATION_INVALID')
    }
    if (tenantIds?.length === 0) return []

    let query = this.db
      .selectFrom('semantic_source_admission_rule')
      .select('tenant_id')
      .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
      .where('owner_user_id', 'is', null)
      .where('is_current', '=', true)
      .where('enabled', '=', true)
      .where('admission_action', '=', 'include')
      .where('source_family', '=', input.sourceFamily)
    if (input.requireAttachments === true) {
      query = query.where((expression) =>
        expression.or([
          expression('include_attachments', 'is', null),
          expression('include_attachments', '=', true),
        ])
      )
    }
    if (tenantIds !== null) query = query.where('tenant_id', 'in', tenantIds)
    const rows = await query.distinct().orderBy('tenant_id', 'asc').limit(input.limit).execute()
    return rows.map((row) => row.tenant_id)
  }

  private async ensureAudit(input: {
    transaction: Transaction<SemanticSourceAdmissionDatabase>
    tenantId: string
    actorId: string
    rule: SemanticSourceAdmissionRule
    predecessor?: SemanticSourceAdmissionRule | null
    reason: SemanticSourceAdmissionAuditReason
    requestId: string | null
    exactRetry: boolean
    actorKind?: 'service'
  }): Promise<void> {
    const predecessor =
      input.predecessor === undefined
        ? await findById(input.transaction, input.tenantId, input.rule.supersedesRuleId)
        : input.predecessor
    if (
      (input.rule.supersedesRuleId === null && predecessor !== null) ||
      (input.rule.supersedesRuleId !== null && predecessor?.id !== input.rule.supersedesRuleId)
    ) {
      fail('SOURCE_ADMISSION_PERSISTED_ROW_INVALID')
    }

    const beforeValue = predecessor ? auditValue(predecessor) : null
    const afterValue = auditValue(input.rule)
    const settingKey = `${SEMANTIC_SOURCE_ADMISSION_AUDIT_SETTING_PREFIX}${input.rule.ruleKey}`
    const idempotencyKey = `${SEMANTIC_SOURCE_ADMISSION_AUDIT_IDEMPOTENCY_PREFIX}${input.rule.operationId}`
    if (!input.exactRetry) {
      await writeSettingsMutationAudit(input.transaction, {
        tenantId: input.tenantId,
        scope: 'tenant',
        actorUserId: input.actorId,
        actorKind: input.actorKind ?? 'user',
        capability: SEMANTIC_SOURCE_ADMISSION_AUDIT_CAPABILITY,
        settingKey,
        operation: predecessor ? 'update' : 'create',
        beforeValue: beforeValue ?? undefined,
        afterValue,
        reason: input.reason,
        requestId: input.requestId,
        idempotencyKey,
        revision: input.rule.revision,
      })
    }

    const persisted = await sql<{
      tenant_id: string | null
      actor_user_id: string | null
      actor_kind: string
      scope: string
      capability: string
      setting_key: string
      operation: string
      before_value: unknown
      after_value: unknown
      secret_fingerprint: string | null
      reason: string
      request_id: string | null
      correlation_id: string | null
      idempotency_key: string | null
      revision: string | null
    }>`
      SELECT tenant_id::text, actor_user_id::text, actor_kind, scope, capability, setting_key,
             operation, before_value, after_value, secret_fingerprint, reason, request_id,
             correlation_id, idempotency_key, revision::text
      FROM public.settings_mutation_event
      WHERE tenant_id = ${input.tenantId}::uuid
        AND idempotency_key = ${idempotencyKey}
    `.execute(input.transaction)
    const expected = {
      tenant_id: input.tenantId,
      actor_user_id: input.actorId,
      actor_kind: input.actorKind ?? 'user',
      scope: 'tenant',
      capability: SEMANTIC_SOURCE_ADMISSION_AUDIT_CAPABILITY,
      setting_key: settingKey,
      operation: predecessor ? 'update' : 'create',
      before_value: beforeValue,
      after_value: afterValue,
      secret_fingerprint: null,
      reason: input.reason,
      request_id: input.exactRetry ? persisted.rows[0]?.request_id : input.requestId,
      correlation_id: null,
      idempotency_key: idempotencyKey,
      revision: String(input.rule.revision),
    }
    if (persisted.rows.length !== 1 || !isDeepStrictEqual(persisted.rows[0], expected)) {
      fail('SOURCE_ADMISSION_IDEMPOTENCY_CONFLICT')
    }
  }

  private async assertSingleActiveEmailCanary(input: {
    transaction: Transaction<SemanticSourceAdmissionDatabase>
    tenantId: string
    ruleKey: string
  }): Promise<void> {
    const active = await input.transaction
      .selectFrom('semantic_source_admission_rule')
      .select(['rule_key', 'revision'])
      .where('tenant_id', '=', input.tenantId)
      .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
      .where('owner_user_id', 'is', null)
      .where('is_current', '=', true)
      .where('enabled', '=', true)
      .where('admission_action', '=', 'include')
      .where('source_family', 'in', ['email_message', 'email_thread'])
      .orderBy('rule_key', 'asc')
      .orderBy('revision', 'asc')
      .execute()
    if (active.some((candidate) => candidate.rule_key !== input.ruleKey)) {
      fail('SOURCE_ADMISSION_ACTIVE_SCOPE_CONFLICT')
    }
  }

  private async markAffectedCoverage(input: {
    transaction: Transaction<SemanticSourceAdmissionDatabase>
    tenantId: string
    selector: SemanticSourceAdmissionSelector
    changeKind: Exclude<SemanticSourceAdmissionPolicyChangeKind, 'none'>
    identity: ReturnType<typeof deriveSemanticSourceAdmissionPolicyIdentity>
  }): Promise<void> {
    const nextCoverageState =
      input.changeKind === 'contraction'
        ? 'invalidating'
        : input.changeKind === 'expansion'
          ? 'coverage_expanding'
          : 'stale_reprocess_required'
    const expansionGapCodes = sql<string[]>`ARRAY(
      SELECT DISTINCT code
      FROM unnest(gap_codes || ARRAY['source_discovery_pending']::text[]) AS gap(code)
      ORDER BY code
    )`
    let query = input.transaction
      .updateTable('semantic_source_admission_checkpoint')
      .set({
        admission_policy_revision: input.identity.revision,
        admission_policy_hash: input.identity.hash,
        coverage_state: sql`
          CASE
            WHEN coverage_state = 'invalidating' AND ${input.changeKind} <> 'contraction'
              THEN 'invalidating'
            ELSE ${nextCoverageState}
          END
        `,
        policy_change_kind: sql`
          CASE
            WHEN coverage_state = 'invalidating' AND ${input.changeKind} <> 'contraction'
              THEN 'contraction'
            ELSE ${input.changeKind}
          END
        `,
        cursor_completed_at: input.changeKind === 'expansion' ? null : sql`cursor_completed_at`,
        cursor_source_id: input.changeKind === 'expansion' ? null : sql`cursor_source_id`,
        history_start_at: input.changeKind === 'expansion' ? null : sql`history_start_at`,
        history_end_at: input.changeKind === 'expansion' ? null : sql`history_end_at`,
        gap_codes: input.changeKind === 'expansion' ? expansionGapCodes : sql`gap_codes`,
        gap_count:
          input.changeKind === 'expansion'
            ? sql<string>`cardinality(${expansionGapCodes})`
            : sql`gap_count`,
        updated_at: sql`CURRENT_TIMESTAMP`,
      })
      .where('tenant_id', '=', input.tenantId)
      .where('workspace_key', '=', TENANT_WIDE_SEMANTIC_WORKSPACE_KEY)
      .where('owner_user_id', 'is', null)
      .where('source_family', '=', input.selector.sourceFamily)
    const sourceAccountId = input.selector.sourceAccountId
    if (sourceAccountId !== null) {
      query = query.where((expression) =>
        expression.or([
          expression('source_account_id', '=', sourceAccountId),
          expression('source_account_id', 'is', null),
        ])
      )
    }
    const externalContainerId = input.selector.externalContainerId
    if (externalContainerId !== null) {
      query = query.where((expression) =>
        expression.or([
          expression('external_container_id', '=', externalContainerId),
          expression('external_container_id', 'is', null),
        ])
      )
    }
    await query.execute()
  }
}
