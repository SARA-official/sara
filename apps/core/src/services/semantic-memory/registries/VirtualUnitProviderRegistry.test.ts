import { describe, expect, it } from 'vitest'

import {
  assertVirtualUnitProviderRegistry,
  getVirtualUnitProviderRegistration,
  listVirtualUnitProviderRegistrations,
} from './VirtualUnitProviderRegistry'

describe('Virtual Unit Provider registry', () => {
  it('enables the Initiative provider and keeps the Contact and Company providers reserved', () => {
    expect(listVirtualUnitProviderRegistrations()).toEqual([
      {
        object_type: 'initiative',
        provider_key: 'virtual_unit.initiative.v1',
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
        object_type: 'company',
        provider_key: 'virtual_unit.company.v1',
        state: 'reserved_disabled',
        owner_module:
          'apps/core/src/services/semantic-memory/registries/VirtualUnitProviderRegistry.ts',
      },
    ])
  })

  it('is immutable and has one provider per object type', () => {
    const registrations = listVirtualUnitProviderRegistrations()

    expect(() => assertVirtualUnitProviderRegistry()).not.toThrow()
    expect(Object.isFrozen(registrations)).toBe(true)
    expect(registrations.every((registration) => Object.isFrozen(registration))).toBe(true)
    expect(new Set(registrations.map((registration) => registration.object_type)).size).toBe(
      registrations.length
    )
    expect(getVirtualUnitProviderRegistration('initiative')?.state).toBe('enabled')
    expect(getVirtualUnitProviderRegistration('contact')?.state).toBe('reserved_disabled')
    expect(getVirtualUnitProviderRegistration('company')?.state).toBe('reserved_disabled')
    expect(getVirtualUnitProviderRegistration('email_message')).toBeNull()
  })
})
