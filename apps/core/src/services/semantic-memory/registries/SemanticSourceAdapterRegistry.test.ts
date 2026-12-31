import { describe, expect, it } from 'vitest'

import {
  assertSemanticSourceAdapterRegistry,
  getSemanticSourceAdapterRegistration,
  listSemanticSourceAdapterRegistrations,
} from './SemanticSourceAdapterRegistry'

describe('Semantic Source Adapter registry', () => {
  it('preserves Chat as an existing compatibility owner', () => {
    expect(getSemanticSourceAdapterRegistration('chat')).toEqual({
      source_family: 'chat',
      canonical_object_type: 'chat_message',
      state: 'existing_compatibility',
      owner_module: 'apps/core/src/services/chat/ChatAtomicUnitSourceRegistrationService.ts',
      preparation_reuse_owner:
        'apps/core/src/services/prepared-work/PreparationLaneRegistry.ts#prepared.atomic_unit',
    })
  })

  it('registers email adapters against canonical sources and preparation owners', () => {
    expect(
      listSemanticSourceAdapterRegistrations()
        .filter((registration) => registration.state === 'registered')
        .map((registration) => ({
          source_family: registration.source_family,
          canonical_object_type: registration.canonical_object_type,
          preparation_reuse_owner: registration.preparation_reuse_owner,
        }))
    ).toEqual([
      {
        source_family: 'email_message',
        canonical_object_type: 'email_message',
        preparation_reuse_owner:
          'apps/core/src/services/prepared-metadata/PreparedEmailLaneBridgeService.ts',
      },
      {
        source_family: 'email_thread',
        canonical_object_type: 'email_thread',
        preparation_reuse_owner:
          'apps/core/src/services/prepared-metadata/PreparedEmailLaneBridgeService.ts',
      },
      {
        source_family: 'email_attachment',
        canonical_object_type: 'email_attachment',
        preparation_reuse_owner:
          'apps/core/src/services/prepared-work/PreparedAssetReadinessService.ts',
      },
    ])
  })

  it('is immutable, unique, and does not invent unregistered family owners', () => {
    const registrations = listSemanticSourceAdapterRegistrations()

    expect(() => assertSemanticSourceAdapterRegistry()).not.toThrow()
    expect(Object.isFrozen(registrations)).toBe(true)
    expect(registrations.every((registration) => Object.isFrozen(registration))).toBe(true)
    expect(new Set(registrations.map((registration) => registration.source_family)).size).toBe(
      registrations.length
    )
    expect(getSemanticSourceAdapterRegistration('task')).toBeNull()
  })
})
