import { describe, expect, it } from 'vitest'
import { PARETO_SETTINGS } from './paretoRegistry'
import { EffectiveSettingError, resolveEffectiveSetting } from './EffectiveSettingsService'

describe('resolveEffectiveSetting', () => {
  it('uses tenant, platform, then product precedence and reports source', () => {
    const definition = PARETO_SETTINGS.searchProvider
    expect(resolveEffectiveSetting({ definition, tenantOverride: 'brave' }).source).toBe(
      'tenant_override'
    )
    expect(resolveEffectiveSetting({ definition, platformDefault: 'serper' }).source).toBe(
      'platform_default'
    )
    expect(resolveEffectiveSetting({ definition }).value).toBe('auto')
  })

  it('treats null as inherit for adopted non-secret settings', () => {
    const resolved = resolveEffectiveSetting({
      definition: PARETO_SETTINGS.searchProvider,
      tenantOverride: null,
      platformDefault: 'brave',
    })
    expect(resolved.value).toBe('brave')
    expect(resolved.source).toBe('platform_default')
  })

  it('applies the strictest hard/platform ceiling and platform floor', () => {
    const definition = {
      ...PARETO_SETTINGS.searchProvider,
      key: 'test.limit',
      kind: 'number' as const,
      productDefault: 25,
    }
    expect(
      resolveEffectiveSetting({
        definition,
        tenantOverride: 100,
        hardCeiling: 80,
        platformCeiling: 50,
      }).value
    ).toBe(50)
    expect(resolveEffectiveSetting({ definition, tenantOverride: 1, platformFloor: 5 }).value).toBe(
      5
    )
  })

  it('fails closed for invalid relationships and values', () => {
    const definition = {
      ...PARETO_SETTINGS.searchProvider,
      key: 'test.limit',
      kind: 'number' as const,
      productDefault: 10,
    }
    expect(() =>
      resolveEffectiveSetting({ definition, platformFloor: 11, hardCeiling: 10 })
    ).toThrow(EffectiveSettingError)
    expect(() =>
      resolveEffectiveSetting({
        definition: PARETO_SETTINGS.searchProvider,
        tenantOverride: 'bad',
        allowedValues: ['auto', 'brave'],
      })
    ).toThrow(EffectiveSettingError)
  })
})
