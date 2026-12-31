import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { EffectiveSettingsService } from '../EffectiveSettingsService'
import {
  deriveSemanticSourceRuleKey,
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
  type SemanticSourceAdmissionRule,
} from '../../services/semantic-memory/admission/SemanticSourceAdmissionContracts'
import { SemanticSourceAdmissionRuleService } from '../../services/semantic-memory/admission/SemanticSourceAdmissionRuleService'
import {
  MAX_TRANSACTION_ATTEMPTS,
  RETRYABLE_POSTGRES_CODES,
  postgresErrorCode,
  type SemanticSourceAdmissionDatabase,
} from '../../services/semantic-memory/admission/SemanticSourceAdmissionRuleContracts'
import {
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  semanticMemorySourceSettingsSchema,
  type SemanticMemorySourceSettings,
} from './contracts'

// The existing attachment text formats (B-05 §4.2), not a new configurable capability.
const ATTACHMENT_TEXT_MIME_TYPES = [
  'application/pdf',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  'text/plain',
]

export function semanticMemorySettingsMailRules(settings: SemanticMemorySourceSettings, processingAllowed = false) {
  const result = []
  for (const sourceFamily of ['email_message', 'email_attachment'] as const) {
    for (const direction of ['inbound', 'outbound'] as const) {
      const selector = normalizeSemanticSourceSelector({
        sourceFamily,
        sourceObjectRefId: null,
        sourceAccountId: null,
        externalContainerId: null,
        partyRole: 'any',
        partyMatchType: null,
        partyMatchValue: null,
        direction,
      })
      const overrides = normalizeSemanticSourceAdmissionOverrides({
        enabled: processingAllowed && settings.enabled && settings.email.enabled &&
          (sourceFamily !== 'email_attachment' || settings.email.includeAttachments),
        admissionAction: 'include',
        processingPolicy: settings.email.defaultProcessingPolicy,
        historyStartAt: settings.email.defaultHistoryStartAt,
        historyEndAt: null,
        includeThreadContext: settings.email.includeThreadContext,
        includeAttachments: settings.email.includeAttachments,
        attachmentMimeAllowlist: settings.email.includeAttachments ? ATTACHMENT_TEXT_MIME_TYPES : null,
        // The existing attachment preparation/extraction limits remain in force.
        maxAttachmentBytes: null,
        priority: 0,
      })
      result.push({ ruleKey: deriveSemanticSourceRuleKey(selector), selector, overrides })
    }
  }
  return result
}

export function semanticMemorySettingsMailRulesApplied(
  settings: SemanticMemorySourceSettings,
  current: readonly SemanticSourceAdmissionRule[],
  processingAllowed = false
): boolean {
  const expected = semanticMemorySettingsMailRules(settings, processingAllowed)
  const keys = new Set(expected.map((rule) => rule.ruleKey))
  if (current.some((rule) => rule.selector.sourceFamily.startsWith('email_') &&
      rule.overrides.enabled && !keys.has(rule.ruleKey))) return false
  return expected.every((rule) => {
    const actual = current.find((candidate) => candidate.ruleKey === rule.ruleKey)
    return actual ? isDeepStrictEqual(actual.overrides, rule.overrides) : !rule.overrides.enabled
  })
}

/**
 * Applies one persisted tenant setting through the existing revision/audit owner. No source read,
 * provider call, job replay, or source deletion occurs here. PUT and the existing worker tick share
 * this consumer, so a failed sync is retried from the durable setting rather than a second queue.
 */
export class SemanticMemorySettingsAdmissionSync {
  constructor(private readonly db: Kysely<Database>) {}

  async syncTenant(tenantId: string): Promise<{ applied: boolean; revision: number | null }> {
    const caller = getDatabaseTenantContext()
    if (caller?.tenantId && caller.tenantId !== tenantId && caller.tenantRole !== 'platform_worker') {
      throw new Error('SEMANTIC_MEMORY_SETTINGS_TENANT_CONTEXT_MISMATCH')
    }
    // The audited rule mutation is one tenant operation, even when a worker tick spans tenants.
    // The existing connection wrapper applies these GUCs before BEGIN and every data query.
    return runWithDatabaseTenantContext({
      tenantId, userId: caller?.userId ?? null,
      tenantRole: caller?.tenantRole ?? 'platform_worker', isPlatformAdmin: false,
    }, () => this.syncScopedTenant(tenantId))
  }

  private async syncScopedTenant(tenantId: string): Promise<{ applied: boolean; revision: number | null }> {
    for (let attempt = 0; attempt < MAX_TRANSACTION_ATTEMPTS; attempt += 1) {
      try {
        const synchronize = async (tx: Kysely<Database>) => {
          await sql`SET LOCAL lock_timeout = '2s'`.execute(tx)
          await sql`SET LOCAL statement_timeout = '8s'`.execute(tx)
          // Same tenant-level lock as the canary control plane: no interleaved active generations.
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(
            ${`semantic-source-admission-control:${tenantId}`}, 0))`.execute(tx)
          const stored = await tx.selectFrom('tenant_settings')
            .select(['value', 'revision', 'updated_by', 'created_by'])
            .where('tenant_id', '=', tenantId)
            .where('key', '=', SEMANTIC_MEMORY_SOURCES_SETTING_KEY)
            .forUpdate().executeTakeFirst()
          // Product defaults are not an authorization to materialize a tenant's mail.
          if (!stored) return { applied: false, revision: null }
          const author = stored.updated_by ?? stored.created_by
          if (!author) throw new Error('SEMANTIC_MEMORY_SETTINGS_AUTHOR_REQUIRED')
          const resolved = await new EffectiveSettingsService(tx).resolve({
            tenantId, key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
          })
          const settings = semanticMemorySourceSettingsSchema.parse(resolved.value)
          const { atomicUnitEmailExtractionProcessingAllowed } = await import('../../services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry')
          const processingAllowed = await atomicUnitEmailExtractionProcessingAllowed(tx, tenantId)
          const revision = Number(stored.revision)
          const rules = new SemanticSourceAdmissionRuleService(
            tx as unknown as Kysely<SemanticSourceAdmissionDatabase>
          )
          const current = await rules.readCurrentForTenant({ tenantId })
          // Excluded folders live in the existing tenant setting, not in rule columns. Record
          // their admission revision once too, so removing an exclusion reopens only discovery.
          const mutation = await tx.selectFrom('settings_mutation_event').select('before_value')
            .where('tenant_id', '=', tenantId).where('setting_key', '=', SEMANTIC_MEMORY_SOURCES_SETTING_KEY)
            .where('revision', '=', revision).orderBy('created_at', 'desc').limit(1).executeTakeFirst()
          const previous = semanticMemorySourceSettingsSchema.safeParse(mutation?.before_value)
          const oldExcluded = previous.success ? previous.data.email.defaultExcludedContainers.map(v => v.toLowerCase()).sort() : []
          const newExcluded = settings.email.defaultExcludedContainers.map(v => v.toLowerCase()).sort()
          const foldersChanged = previous.success && !isDeepStrictEqual(oldExcluded, newExcluded)
          const marker = foldersChanged ? await tx.selectFrom('settings_mutation_event').select('id')
            .where('tenant_id', '=', tenantId).where('request_id', '=', `semantic-memory-settings:${revision}`)
            .where('actor_kind', '=', 'service').where('setting_key', 'like', 'semantic_source_admission:%')
            .limit(1).executeTakeFirst() : undefined
          const refreshFolders = foldersChanged && !marker
          const folderChange = refreshFolders
            ? oldExcluded.some(v => !newExcluded.includes(v)) ? 'expansion' as const : 'contraction' as const
            : undefined
          if (semanticMemorySettingsMailRulesApplied(settings, current, processingAllowed) && !refreshFolders) {
            return { applied: true, revision }
          }
          const expected = semanticMemorySettingsMailRules(settings, processingAllowed)
          const keys = new Set(expected.map((rule) => rule.ruleKey))
          // Legacy account/sender/window canaries must not override the saved global settings.
          // Their immutable rows remain; only a disabled successor is appended.
          for (const previous of current) {
            if (!previous.selector.sourceFamily.startsWith('email_') ||
                keys.has(previous.ruleKey) || !previous.overrides.enabled) continue
            await rules.persistSettingsDerivedRevision({ tenantId, createdBy: author }, {
              operationId: randomUUID(), expectedRevision: previous.revision,
              selector: previous.selector,
              overrides: { ...previous.overrides, enabled: false },
            }, revision)
          }
          for (const target of expected) {
            const previous = current.find((rule) => rule.ruleKey === target.ruleKey)
            if (previous && isDeepStrictEqual(previous.overrides, target.overrides) && !refreshFolders) continue
            // Do not create disabled rows for tenants that have never admitted this family.
            if (!previous && !target.overrides.enabled) continue
            await rules.persistSettingsDerivedRevision({ tenantId, createdBy: author }, {
              operationId: randomUUID(), expectedRevision: previous?.revision ?? 0,
              selector: target.selector, overrides: target.overrides,
            }, revision, folderChange)
          }
          return { applied: true, revision }
        }
        return this.db.isTransaction ? await synchronize(this.db)
          : await this.db.transaction().setIsolationLevel('serializable').execute(synchronize)
      } catch (error) {
        // An outer transaction must retry the whole settings + rules operation.
        if (this.db.isTransaction) throw error
        if (!RETRYABLE_POSTGRES_CODES.has(postgresErrorCode(error) ?? '') ||
            attempt === MAX_TRANSACTION_ATTEMPTS - 1) throw error
        await new Promise((resolve) => setTimeout(resolve, 10 * (attempt + 1)))
      }
    }
    throw new Error('SOURCE_ADMISSION_TRANSACTION_RETRY_EXHAUSTED')
  }
}
