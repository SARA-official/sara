import type { ObjectType } from '../../atomic-units/AtomicUnitTypes'

/**
 * `enabled`: the wiki input path consults the provider for this object type
 * (`ObjectWikiVirtualUnits`). `reserved_disabled`: the key is reserved and nothing reads it.
 * Enabling a provider adds no capability version and no rollout cell — it runs behind the page's
 * own `atomic-units.wiki-projection@1.0.0` decision.
 */
export type VirtualUnitProviderState = 'reserved_disabled' | 'enabled'

export interface VirtualUnitProviderRegistration {
  readonly object_type: Extract<ObjectType, 'initiative' | 'contact' | 'company'>
  readonly provider_key: string
  readonly state: VirtualUnitProviderState
  readonly owner_module: string
}

export const INITIATIVE_VIRTUAL_UNIT_PROVIDER_KEY = 'virtual_unit.initiative.v1' as const

const definitions = [
  {
    object_type: 'initiative',
    provider_key: INITIATIVE_VIRTUAL_UNIT_PROVIDER_KEY,
    // Initiative unit supply v1 (AU6.initiative-wiki, Wave-1 spec §12.2): computed from the
    // canonical initiative tables by `services/atomic-units/InitiativeWikiVirtualUnitProvider`.
    state: 'enabled',
    owner_module: 'apps/core/src/services/atomic-units/InitiativeWikiVirtualUnitProvider.ts',
  },
  {
    object_type: 'contact',
    provider_key: 'virtual_unit.contact.v1',
    state: 'reserved_disabled',
    owner_module:
      'apps/core/src/services/semantic-memory/registries/VirtualUnitProviderRegistry.ts',
  },
  {
    // Plan item AU6.company-wiki: the key is reserved on the same terms as the contact key above —
    // nothing reads it, and enabling it runs behind the same `atomic-units.wiki-projection@1.0.0`
    // decision. A company page is fed by stored units only until then.
    object_type: 'company',
    provider_key: 'virtual_unit.company.v1',
    state: 'reserved_disabled',
    owner_module:
      'apps/core/src/services/semantic-memory/registries/VirtualUnitProviderRegistry.ts',
  },
] as const satisfies readonly VirtualUnitProviderRegistration[]

export const virtualUnitProviderRegistry: readonly VirtualUnitProviderRegistration[] =
  Object.freeze(definitions.map((definition) => Object.freeze({ ...definition })))

const registrationsByObjectType = new Map(
  virtualUnitProviderRegistry.map((registration) => [registration.object_type, registration])
)

export function assertVirtualUnitProviderRegistry(): void {
  if (registrationsByObjectType.size !== virtualUnitProviderRegistry.length) {
    throw new Error('Duplicate Semantic Memory virtual-unit provider registration.')
  }
}

export function listVirtualUnitProviderRegistrations(): readonly VirtualUnitProviderRegistration[] {
  return virtualUnitProviderRegistry
}

export function getVirtualUnitProviderRegistration(
  objectType: ObjectType
): VirtualUnitProviderRegistration | null {
  return (
    registrationsByObjectType.get(objectType as VirtualUnitProviderRegistration['object_type']) ??
    null
  )
}

assertVirtualUnitProviderRegistry()
