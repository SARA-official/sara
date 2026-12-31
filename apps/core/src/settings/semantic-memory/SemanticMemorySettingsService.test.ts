import { describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
  SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
  SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
  SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
} from './contracts'
import {
  SemanticMemorySettingsService,
  type SemanticMemoryEffectiveSettingsResolver,
  type SemanticMemoryTenantSettingsMutator,
} from './SemanticMemorySettingsService'

function resolverWithValue(value: unknown): SemanticMemoryEffectiveSettingsResolver {
  const resolve = vi.fn<
    Parameters<SemanticMemoryEffectiveSettingsResolver['resolve']>,
    ReturnType<SemanticMemoryEffectiveSettingsResolver['resolve']>
  >(async () => ({
    key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
    definitionVersion: 1,
    value,
    configuredValue: null,
    source: 'product_default',
    revision: null,
    editable: false,
    editCapability: 'workspace.ai_runtime.manage',
    reload: 'request',
  }))
  return {
    resolve,
  }
}

function mutator(): SemanticMemoryTenantSettingsMutator {
  return {
    upsertSetting: vi.fn(async ({ value }) => value),
  }
}

describe('SemanticMemorySettingsService', () => {
  it('delegates effective resolution and returns the truthful inactive scope contract', async () => {
    const resolver = resolverWithValue(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    const service = new SemanticMemorySettingsService(resolver, mutator())

    await expect(service.getEffective('tenant-1')).resolves.toEqual({
      schema: SEMANTIC_MEMORY_EFFECTIVE_SETTINGS_SCHEMA,
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      definition_version: 1,
      source: 'product_default',
      revision: null,
      editable: false,
      effective_settings: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      requested_settings: null,
      runtime_activation: {
        state: 'inactive',
        reason_code: 'release_gate_not_passed',
      },
      scope_modes: [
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
      ],
    })
    expect(resolver.resolve).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      editable: false,
    })
  })

  it('fails closed for malformed settings and unknown future scope values', async () => {
    const malformed = structuredClone(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    Object.assign(malformed.scope, { effectiveKind: 'workspace' })
    const service = new SemanticMemorySettingsService(resolverWithValue(malformed), mutator())

    await expect(service.getEffective('tenant-1')).rejects.toThrow()
  })

  it('fails closed when the canonical resolver returns another definition', async () => {
    const resolver = resolverWithValue(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    vi.mocked(resolver.resolve).mockResolvedValueOnce({
      key: 'semantic_memory.other',
      definitionVersion: 1,
      value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      configuredValue: null,
      source: 'product_default',
      revision: null,
      editable: false,
      editCapability: 'workspace.ai_runtime.manage',
      reload: 'request',
    })

    await expect(
      new SemanticMemorySettingsService(resolver, mutator()).getEffective('tenant-1')
    ).rejects.toThrow('definition mismatch')
  })

  it('keeps the requested tenant override distinct from the effective settings', async () => {
    const effective = structuredClone(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    effective.email.enabled = true
    const requested = structuredClone(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    requested.chat.nextTurnWaitMs = 7_500
    const resolver = resolverWithValue(effective)
    vi.mocked(resolver.resolve).mockResolvedValueOnce({
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      definitionVersion: 1,
      value: effective,
      configuredValue: requested,
      source: 'tenant_override',
      revision: 4,
      editable: true,
      editCapability: 'workspace.ai_runtime.manage',
      reload: 'request',
    })

    await expect(
      new SemanticMemorySettingsService(resolver, mutator()).getEffective('tenant-1', true)
    ).resolves.toMatchObject({
      effective_settings: effective,
      requested_settings: requested,
    })
  })

  it('fails closed instead of returning a malformed requested tenant override', async () => {
    const resolver = resolverWithValue(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    vi.mocked(resolver.resolve).mockResolvedValueOnce({
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      definitionVersion: 1,
      value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      configuredValue: { schema: 'malformed' },
      source: 'tenant_override',
      revision: 4,
      editable: true,
      editCapability: 'workspace.ai_runtime.manage',
      reload: 'request',
    })

    await expect(
      new SemanticMemorySettingsService(resolver, mutator()).getEffective('tenant-1', true)
    ).rejects.toThrow()
  })

  it('writes a validated tenant setting through the canonical audited mutator', async () => {
    const value = structuredClone(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)
    value.email.enabled = true
    const resolver = resolverWithValue(value)
    vi.mocked(resolver.resolve).mockResolvedValue({
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      definitionVersion: 1,
      value,
      configuredValue: value,
      source: 'tenant_override',
      revision: 4,
      editable: true,
      editCapability: 'workspace.ai_runtime.manage',
      reload: 'request',
    })
    const tenantMutator = mutator()
    const service = new SemanticMemorySettingsService(resolver, tenantMutator)

    const result = await service.update({
      tenantId: 'tenant-1',
      actorId: 'user-1',
      requestId: 'request-1',
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
      mutation: {
        schema: SEMANTIC_MEMORY_SETTINGS_MUTATION_SCHEMA,
        expected_revision: 3,
        value,
      },
    })

    expect(tenantMutator.upsertSetting).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      key: SEMANTIC_MEMORY_SOURCES_SETTING_KEY,
      value,
      actorId: 'user-1',
      expectedRevision: 3,
      reason: 'semantic_memory_source_settings_update',
      requestId: 'request-1',
      idempotencyKey: '11111111-1111-4111-8111-111111111111',
    })
    expect(result).toMatchObject({
      source: 'tenant_override',
      revision: 4,
      editable: true,
      effective_settings: value,
      requested_settings: value,
      runtime_activation: { state: 'inactive' },
    })
    expect(result.scope_modes[0].mutation_available).toBe(true)
    expect(result.scope_modes.slice(1).every((mode) => !mode.mutation_available)).toBe(true)
  })

  it('publishes a recursively frozen validated product default', () => {
    expect(Object.isFrozen(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS)).toBe(true)
    expect(Object.isFrozen(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.scope)).toBe(true)
    expect(Object.isFrozen(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.scope.preparedKinds)).toBe(true)
    expect(DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.chat.nextTurnWaitMs).toBe(2_000)
  })
})
