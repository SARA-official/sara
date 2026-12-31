import type { Kysely } from 'kysely'
import type { SemanticSourceAdmissionDatabase } from '../../services/semantic-memory/admission/SemanticSourceAdmissionRuleContracts'
import type { EffectiveSetting } from '../paretoRegistry'
import {
  SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
  semanticMemoryScopeModes,
  semanticMemoryEffectiveSettingsResponseSchema,
  semanticMemorySettingsMutationSchema,
  semanticMemorySourceSettingsSchema,
  type SemanticMemoryEffectiveSettingsResponse,
  type SemanticMemorySettingsMutation,
  type SemanticMemorySourceSettings,
} from './contracts'

export interface SemanticMemoryEffectiveSettingsResolver {
  resolve(input: {
    tenantId: string
    key: string
    editable: boolean
  }): Promise<EffectiveSetting<unknown>>
}

export interface SemanticMemoryTenantSettingsMutator {
  upsertSetting(input: {
    tenantId: string
    key: string
    value: Record<string, unknown>
    actorId: string
    expectedRevision: number
    reason: string
    requestId: string
    idempotencyKey: string
  }): Promise<Record<string, unknown>>
}

export interface SemanticMemorySettingsRuntimePort {
  atomicUpdate?(input: { tenantId: string; actorId: string; requestId: string; idempotencyKey: string; mutation: SemanticMemorySettingsMutation }): Promise<void>
  syncTenant(tenantId: string): Promise<unknown>
  readPermission?(tenantId: string, editable: boolean): Promise<{ allowed: boolean; revision: number | null; editable: boolean }>
  updatePermission?(input: { tenantId: string; actorId: string; allowed: boolean; expectedRevision: number; requestId: string; idempotencyKey: string }): Promise<void>
  readTenant(input: {
    tenantId: string
    settings: SemanticMemorySourceSettings
  }): Promise<SemanticMemoryEffectiveSettingsResponse['runtime_activation']>
}

export class SemanticMemorySettingsService {
  constructor(
    private readonly resolver: SemanticMemoryEffectiveSettingsResolver,
    private readonly mutator: SemanticMemoryTenantSettingsMutator,
    private readonly runtime?: SemanticMemorySettingsRuntimePort
  ) {}

  async getEffective(
    tenantId: string,
    editable = false
  ): Promise<SemanticMemoryEffectiveSettingsResponse> {
    if (!tenantId) throw new Error('Tenant context is required')

    const resolved = await this.resolver.resolve({
      tenantId,
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      editable,
    })
    if (resolved.key !== SEMANTIC_MEMORY_SOURCES_SETTING_KEY || resolved.definitionVersion !== 1) {
      throw new Error('Semantic memory settings definition mismatch')
    }

    const effectiveSettings = semanticMemorySourceSettingsSchema.parse(resolved.value)
    const requestedSettings =
      resolved.configuredValue === null
        ? null
        : semanticMemorySourceSettingsSchema.parse(resolved.configuredValue)
    if (
      effectiveSettings.scope.effectiveKind !== 'tenant' ||
      effectiveSettings.scope.preparedKinds.join('|') !== 'workspace|user|user_workspace'
    ) {
      throw new Error('Semantic memory settings scope is not supported')
    }

    return semanticMemoryEffectiveSettingsResponseSchema.parse({
      schema: SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      definition_version: 1,
      source: resolved.source,
      revision: resolved.revision,
      editable,
      effective_settings: effectiveSettings,
      requested_settings: requestedSettings,
      mail_processing_permission: await this.runtime?.readPermission?.(tenantId, editable)
        ?? { allowed: false, revision: null, editable: false },
      runtime_activation: this.runtime
        ? await this.runtime.readTenant({ tenantId, settings: effectiveSettings })
        : { state: 'inactive', reason_code: 'release_gate_not_passed' },
      scope_modes: semanticMemoryScopeModes(editable),
    })
  }

  /** Worker startup/tick and PUT use the same durable settings consumer. */
  async syncTenant(tenantId: string): Promise<void> {
    await this.runtime?.syncTenant(tenantId)
  }

  /** Existing audited settings operator; also used by the source-settings PUT envelope. */
  async updateMailProcessingPermission(input: {
    tenantId: string; actorId: string; allowed: boolean; expectedRevision: number
    requestId: string; idempotencyKey: string
  }): Promise<void> {
    if (!this.runtime?.updatePermission) throw new Error('SEMANTIC_MEMORY_PERMISSION_UNAVAILABLE')
    await this.runtime.updatePermission(input)
  }

  async update(input: {
    tenantId: string
    actorId: string
    requestId: string
    idempotencyKey: string
    mutation: SemanticMemorySettingsMutation
  }): Promise<SemanticMemoryEffectiveSettingsResponse> {
    if (!input.tenantId) throw new Error('Tenant context is required')
    if (!input.actorId) throw new Error('Actor context is required')
    const mutation = semanticMemorySettingsMutationSchema.parse(input.mutation)
    const value = semanticMemorySourceSettingsSchema.parse(mutation.value)
    if (this.runtime?.atomicUpdate) {
      await this.runtime.atomicUpdate({ ...input, mutation })
      return this.getEffective(input.tenantId, true)
    }
    if (mutation.mail_processing_permission) {
      await this.updateMailProcessingPermission({
        tenantId: input.tenantId, actorId: input.actorId,
        allowed: mutation.mail_processing_permission.allowed,
        expectedRevision: mutation.mail_processing_permission.expected_revision,
        requestId: input.requestId, idempotencyKey: `${input.idempotencyKey}:mail-permission`,
      })
    }
    await this.mutator.upsertSetting({
      tenantId: input.tenantId,
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      value,
      actorId: input.actorId,
      expectedRevision: mutation.expected_revision,
      reason: 'semantic_memory_source_settings_update',
      requestId: input.requestId,
      idempotencyKey: input.idempotencyKey,
    })
    await this.syncTenant(input.tenantId)
    return this.getEffective(input.tenantId, true)
  }
}

const canonicalResolver: SemanticMemoryEffectiveSettingsResolver = {
  async resolve(input) {
    const { effectiveSettingsService } = await import('../EffectiveSettingsService')
    return effectiveSettingsService.resolve<unknown>(input)
  },
}

const canonicalMutator: SemanticMemoryTenantSettingsMutator = {
  async upsertSetting(input) {
    const { tenantSettingsService } = await import('../../services/TenantSettingsService')
    return tenantSettingsService.upsertSetting(input)
  },
}

export const semanticMemorySettingsService = new SemanticMemorySettingsService(
  canonicalResolver,
  canonicalMutator,
  {
    async atomicUpdate(input) {
      const { getDatabase } = await import('../../config/database')
      const { sql } = await import('kysely')
      const { TenantSettingsService } = await import('../../services/TenantSettingsService')
      const { TenantAccessService } = await import('../../services/TenantAccessService')
      const { SemanticMemorySettingsAdmissionSync } = await import('./SemanticMemorySettingsAdmissionSync')
      const db = getDatabase()
      const permission = input.mutation.mail_processing_permission
      // Resolve authority before taking write locks; never elevate the tenant context.
      const access = permission ? await new TenantAccessService(db).resolveTenantContextFresh({
        userId: input.actorId, requestedTenantId: input.tenantId,
      }) : null
      if (permission && (access?.tenantId !== input.tenantId ||
          (!access.isPlatformAdmin && access.tenantRole !== 'admin'))) {
        throw Object.assign(new Error('Only the workspace owner or platform admin may change mail processing permission.'), { code: 'WORKSPACE_CAPABILITY_REQUIRED' })
      }
      await db.transaction().setIsolationLevel('serializable').execute(async tx => {
        await sql`SET LOCAL lock_timeout = '2s'`.execute(tx)
        await sql`SET LOCAL statement_timeout = '8s'`.execute(tx)
        // Same order as worker sync: admission control BEFORE any setting locks.
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(
          ${`semantic-source-admission-control:${input.tenantId}`}, 0))`.execute(tx)
        const mutator = new TenantSettingsService(tx)
        if (permission) await mutator.upsertSetting({
          tenantId: input.tenantId, key: 'semantic_memory.email_processing_allowed.v1',
          value: permission.allowed as unknown as Record<string, unknown>,
          actorId: input.actorId, actorKind: access?.isPlatformAdmin ? 'platform_admin' : 'user',
          expectedRevision: permission.expected_revision,
          reason: 'semantic_memory_email_processing_permission_update', requestId: input.requestId,
          idempotencyKey: `${input.idempotencyKey}:mail-permission`,
        })
        await mutator.upsertSetting({
          tenantId: input.tenantId, key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
          value: input.mutation.value, actorId: input.actorId,
          expectedRevision: input.mutation.expected_revision,
          reason: 'semantic_memory_source_settings_update', requestId: input.requestId,
          idempotencyKey: input.idempotencyKey,
        })
        await new SemanticMemorySettingsAdmissionSync(tx).syncTenant(input.tenantId)
      })
    },
    async readPermission(tenantId, editable) {
      const { effectiveSettingsService } = await import('../EffectiveSettingsService')
      const resolved = await effectiveSettingsService.resolve({
        tenantId, key: 'semantic_memory.email_processing_allowed.v1',
      })
      return { allowed: resolved.source === 'tenant_override' && resolved.value === true, revision: resolved.revision, editable }
    },
    async updatePermission(input) {
      const { getDatabase } = await import('../../config/database')
      const { TenantAccessService } = await import('../../services/TenantAccessService')
      const { tenantSettingsService } = await import('../../services/TenantSettingsService')
      const access = await new TenantAccessService(getDatabase()).resolveTenantContextFresh({
        userId: input.actorId, requestedTenantId: input.tenantId,
      })
      if (access.tenantId !== input.tenantId || (!access.isPlatformAdmin && access.tenantRole !== 'admin')) {
        throw Object.assign(new Error('Only the workspace owner or platform admin may change mail processing permission.'), {
          code: 'WORKSPACE_CAPABILITY_REQUIRED',
        })
      }
      await tenantSettingsService.upsertSetting({
        tenantId: input.tenantId, key: 'semantic_memory.email_processing_allowed.v1',
        value: input.allowed as unknown as Record<string, unknown>,
        actorId: input.actorId, actorKind: access.isPlatformAdmin ? 'platform_admin' : 'user',
        expectedRevision: input.expectedRevision, reason: 'semantic_memory_email_processing_permission_update',
        requestId: input.requestId, idempotencyKey: input.idempotencyKey,
      })
    },
    async syncTenant(tenantId) {
      const { getDatabase } = await import('../../config/database')
      const { SemanticMemorySettingsAdmissionSync } = await import('./SemanticMemorySettingsAdmissionSync')
      return new SemanticMemorySettingsAdmissionSync(getDatabase()).syncTenant(tenantId)
    },
    async readTenant({ tenantId, settings }) {
      const { getDatabase } = await import('../../config/database')
      const { createSemanticSourceCoverageService } = await import('../../services/semantic-memory/admission/SemanticSourceCoverageService')
      const { SemanticSourceAdmissionRuleService } = await import('../../services/semantic-memory/admission/SemanticSourceAdmissionRuleService')
      const { semanticMemorySettingsMailRulesApplied } = await import('./SemanticMemorySettingsAdmissionSync')
      const db = getDatabase()
      const rules = await new SemanticSourceAdmissionRuleService(db as unknown as Kysely<SemanticSourceAdmissionDatabase>).readCurrentForTenant({ tenantId })
      const { atomicUnitEmailExtractionProcessingAllowed } = await import('../../services/atomic-units/promotion/AtomicUnitEmailExtractionPolicyRegistry')
      const permission = await atomicUnitEmailExtractionProcessingAllowed(db, tenantId)
      const applied = semanticMemorySettingsMailRulesApplied(settings, rules, permission)
      const mailPermitted = !settings.email.enabled || permission
      const active = applied && mailPermitted &&
        (!settings.email.enabled || settings.email.defaultProcessingPolicy === 'remote_allowed') && settings.enabled && (settings.chat.enabled || settings.email.enabled)
      const status = await createSemanticSourceCoverageService(db).readSettingsRuntime({
        tenantId, historyStartAt: settings.email.defaultHistoryStartAt,
        excludedContainers: settings.email.defaultExcludedContainers,
      })
      const pendingCodes = [
        ...(!applied ? ['SEMANTIC_MEMORY_SETTINGS_NOT_APPLIED'] : []),
        ...(settings.email.defaultProcessingPolicy !== 'remote_allowed' ? ['EMAIL_PROCESSING_POLICY_NOT_SUPPORTED'] : []),
        ...(!mailPermitted ? ['EMAIL_PROCESSING_PERMISSION_MISSING'] : []),
        'CHAT_MEMORY_PASS_NOT_CONNECTED', 'CHAT_NEXT_TURN_WAIT_NOT_CONNECTED', 'SEMANTIC_MEMORY_AUTO_REPROCESS_NOT_CONNECTED',
      ]
      return {
        state: active ? 'active' : 'inactive',
        reason_code: !applied || !mailPermitted ? 'release_gate_not_passed'
          : !settings.enabled ? 'settings_disabled' : 'settings_applied',
        last_unit_at: status.lastUnitAt,
        catch_up: status.catchUp,
        limitations: [...status.limitations,...pendingCodes],
        limitation_details: [...(status.limitationDetails ?? status.limitations.map(code=>({code}))),
          ...pendingCodes.map(code=>({code}))],
      }
    },
  }
)
