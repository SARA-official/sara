import type { Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import {
  getParetoSettingDefinition,
  type EffectiveSetting,
  type ParetoSettingDefinition,
  type ParetoSettingKey,
} from './paretoRegistry'

export class EffectiveSettingError extends Error {
  constructor(
    message: string,
    public readonly code:
      | 'SETTING_NOT_REGISTERED'
      | 'TENANT_REQUIRED'
      | 'INVALID_SETTING_RELATIONSHIP'
      | 'STALE_SETTING_REVISION'
  ) {
    super(message)
    this.name = 'EffectiveSettingError'
  }
}

export interface EffectiveResolutionInput<T> {
  definition: ParetoSettingDefinition<T>
  tenantOverride?: T | null
  tenantRevision?: number | null
  platformDefault?: T | null
  hardCeiling?: number | null
  platformCeiling?: number | null
  platformFloor?: number | null
  allowedValues?: readonly T[]
  editable?: boolean
}

export function resolveEffectiveSetting<T>(
  input: EffectiveResolutionInput<T>
): EffectiveSetting<T> {
  const { definition } = input
  const hasTenantOverride = input.tenantOverride !== undefined && input.tenantOverride !== null
  const hasPlatformDefault = input.platformDefault !== undefined && input.platformDefault !== null
  let configuredValue = hasTenantOverride
    ? input.tenantOverride!
    : hasPlatformDefault
      ? input.platformDefault!
      : definition.productDefault
  let source: EffectiveSetting<T>['source'] = hasTenantOverride
    ? 'tenant_override'
    : hasPlatformDefault
      ? 'platform_default'
      : 'product_default'

  if (configuredValue === null && !definition.nullable && definition.productDefault === null) {
    throw new EffectiveSettingError(
      `No effective value is available for ${definition.key}`,
      'INVALID_SETTING_RELATIONSHIP'
    )
  }

  if (typeof configuredValue === 'number') {
    const ceilings = [input.hardCeiling, input.platformCeiling].filter(
      (value): value is number => typeof value === 'number'
    )
    const ceiling = ceilings.length ? Math.min(...ceilings) : null
    const floor = input.platformFloor ?? null
    if (ceiling !== null && floor !== null && floor > ceiling) {
      throw new EffectiveSettingError(
        `Invalid floor/ceiling relationship for ${definition.key}`,
        'INVALID_SETTING_RELATIONSHIP'
      )
    }
    configuredValue = Math.max(
      floor ?? -Infinity,
      Math.min(configuredValue, ceiling ?? Infinity)
    ) as T
  }

  if (
    configuredValue !== null &&
    input.allowedValues &&
    !input.allowedValues.some((candidate) => Object.is(candidate, configuredValue))
  ) {
    throw new EffectiveSettingError(
      `Value is outside the allowed set for ${definition.key}`,
      'INVALID_SETTING_RELATIONSHIP'
    )
  }

  return {
    key: definition.key,
    definitionVersion: definition.version,
    value: configuredValue,
    configuredValue: hasTenantOverride ? input.tenantOverride! : null,
    source,
    revision: hasTenantOverride ? (input.tenantRevision ?? null) : null,
    editable: input.editable ?? false,
    editCapability: definition.mutationCapability,
    reload: definition.reload,
  }
}

/** Request/job-scoped resolver. It deliberately has no process-global tenant cache. */
export class EffectiveSettingsService {
  constructor(private readonly db: Kysely<any> = getDatabase() as Kysely<any>) {}

  async resolve<T>(input: {
    tenantId: string
    key: ParetoSettingKey | string
    editable?: boolean
    platformDefault?: T | null
    hardCeiling?: number | null
    platformCeiling?: number | null
    platformFloor?: number | null
    allowedValues?: readonly T[]
  }): Promise<EffectiveSetting<T>> {
    if (!input.tenantId)
      throw new EffectiveSettingError('Tenant context is required', 'TENANT_REQUIRED')
    const definition = getParetoSettingDefinition(input.key) as ParetoSettingDefinition<T> | null
    if (!definition) {
      throw new EffectiveSettingError(
        `Setting is not registered: ${input.key}`,
        'SETTING_NOT_REGISTERED'
      )
    }
    if (!definition.scopes.includes('tenant')) {
      throw new EffectiveSettingError(
        `Setting is not tenant-scoped: ${definition.key}`,
        'TENANT_REQUIRED'
      )
    }

    const persistenceKey = definition.persistence.key
    const row = persistenceKey
      ? await this.db
          .selectFrom('tenant_settings')
          .select(['value', 'revision'])
          .where('tenant_id', '=', input.tenantId)
          .where('key', '=', persistenceKey)
          .executeTakeFirst()
      : null

    let tenantOverride = row?.value as T | null | undefined
    if (
      definition.key === 'search.provider' &&
      tenantOverride &&
      typeof tenantOverride === 'object'
    ) {
      tenantOverride = (tenantOverride as Record<string, unknown>).provider as T | undefined
    }

    return resolveEffectiveSetting({
      definition,
      tenantOverride,
      tenantRevision: row ? Number(row.revision ?? 1) : null,
      platformDefault: input.platformDefault,
      hardCeiling: input.hardCeiling,
      platformCeiling: input.platformCeiling,
      platformFloor: input.platformFloor,
      allowedValues: input.allowedValues,
      editable: input.editable,
    })
  }
}

export const effectiveSettingsService = new EffectiveSettingsService()
