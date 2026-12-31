import { describe, expect, it } from 'vitest'
import {
  getParetoSettingDefinition,
  listParetoSettingDefinitions,
  validateParetoSettingRegistry,
  type ParetoSettingDefinition,
} from './paretoRegistry'

describe('Pareto settings registry', () => {
  it('is internally valid and has one owner per adopted setting', () => {
    expect(validateParetoSettingRegistry()).toEqual([])
    const entries = listParetoSettingDefinitions()
    expect(new Set(entries.map((entry) => entry.key)).size).toBe(entries.length)
  })

  it('resolves compatibility aliases without creating a second owner', () => {
    expect(getParetoSettingDefinition('search_provider')?.key).toBe('search.provider')
    expect(getParetoSettingDefinition('ai_runtime')?.key).toBe('ai.runtime')
  })

  it('registers search locale under the existing search settings owner and exact storage key', () => {
    const provider = getParetoSettingDefinition('search.provider')!
    const locale = getParetoSettingDefinition('search.locale')!
    expect(getParetoSettingDefinition('search_locale')).toBe(locale)
    expect(locale.owner).toEqual(provider.owner)
    expect(locale.persistence).toEqual({ kind: 'generic_key', table: 'tenant_settings', key: 'search_locale' })
    expect(validateParetoSettingRegistry([provider, locale])).toEqual([])
  })

  it('does not advertise runtime-only provider egress enforcement as an editable setting', () => {
    expect(
      listParetoSettingDefinitions().some(
        (definition) => definition.key === 'integration.provider_endpoint_policy'
      )
    ).toBe(false)
  })

  it('registers one canonical read-only Semantic Memory source owner', () => {
    expect(getParetoSettingDefinition('semantic_memory.sources.v1')).toMatchObject({
      key: 'semantic_memory.sources.v1',
      version: 1,
      domain: 'knowledge',
      owner: {
        route: '/settings/semantic-memory',
        api: '/api/settings/semantic-memory',
        service: 'SemanticMemorySettingsService',
      },
      scopes: ['tenant'],
      kind: 'object',
      sensitivity: 'internal',
      nullable: false,
      nullMeaning: 'inherit',
      readCapability: 'workspace.settings.read',
      mutationCapability: 'workspace.ai_runtime.manage',
      persistence: {
        kind: 'generic_key',
        table: 'tenant_settings',
        key: 'semantic_memory.sources.v1',
      },
      runtimeConsumers: ['SemanticMemorySettingsService'],
      reload: 'request',
      audit: 'redacted_value',
      compatibilityAliases: [],
      usedBy: ['semantic-memory-source-admission'],
    })
  })

  it('rejects secrets in the generic settings store', () => {
    const invalid: ParetoSettingDefinition = {
      ...listParetoSettingDefinitions()[0],
      key: 'test.secret',
      kind: 'secret',
      sensitivity: 'secret',
      persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'secret' },
    }
    expect(validateParetoSettingRegistry([invalid])).toContain(
      'secret cannot use generic settings store: test.secret'
    )
  })

  it('rejects duplicate canonical owners', () => {
    const first = listParetoSettingDefinitions()[0]
    const duplicate = { ...first, key: 'search.duplicate' }
    expect(validateParetoSettingRegistry([first, duplicate])).toContain(
      `duplicate canonical owner: ${first.key}, search.duplicate`
    )
  })

  it('rejects the same settings endpoint when a different service claims it', () => {
    const provider = getParetoSettingDefinition('search.provider')!
    const otherService = {
      ...getParetoSettingDefinition('search.locale')!,
      key: 'search.locale.other',
      owner: { ...provider.owner, service: 'AnotherSettingsService' },
      persistence: { kind: 'generic_key', table: 'tenant_settings', key: 'search_locale_other' },
    }
    expect(validateParetoSettingRegistry([provider, otherService])).toContain(
      'duplicate canonical owner: search.provider, search.locale.other'
    )
  })

  it('rejects a physical storage key cloned after another valid key shares the owner', () => {
    const provider = getParetoSettingDefinition('search.provider')!
    const locale = getParetoSettingDefinition('search.locale')!
    const clonedProvider = { ...provider, key: 'search.provider.clone' }
    expect(validateParetoSettingRegistry([provider, locale, clonedProvider])).toContain(
      'duplicate canonical owner: search.provider, search.provider.clone'
    )
  })
})
