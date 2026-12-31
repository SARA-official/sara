import type { ObjectType } from '../../atomic-units/AtomicUnitTypes'
import type { SemanticSourceFamily } from '../admission/SemanticSourceAdmissionContracts'

export type SemanticSourceAdapterRegistrationState =
  | 'existing_compatibility'
  | 'registered'
  | 'reserved_disabled'

export interface SemanticSourceAdapterRegistration {
  readonly source_family: SemanticSourceFamily
  readonly canonical_object_type: ObjectType
  readonly state: SemanticSourceAdapterRegistrationState
  readonly owner_module: string
  readonly preparation_reuse_owner: string
}

const definitions = [
  {
    source_family: 'chat',
    canonical_object_type: 'chat_message',
    state: 'existing_compatibility',
    owner_module: 'apps/core/src/services/chat/ChatAtomicUnitSourceRegistrationService.ts',
    preparation_reuse_owner:
      'apps/core/src/services/prepared-work/PreparationLaneRegistry.ts#prepared.atomic_unit',
  },
  {
    source_family: 'email_message',
    canonical_object_type: 'email_message',
    state: 'registered',
    owner_module:
      'apps/core/src/services/semantic-memory/sources/EmailMessageSemanticSourceAdapter.ts',
    preparation_reuse_owner:
      'apps/core/src/services/prepared-metadata/PreparedEmailLaneBridgeService.ts',
  },
  {
    source_family: 'email_thread',
    canonical_object_type: 'email_thread',
    state: 'registered',
    owner_module:
      'apps/core/src/services/semantic-memory/sources/EmailThreadSemanticSourceAdapter.ts',
    preparation_reuse_owner:
      'apps/core/src/services/prepared-metadata/PreparedEmailLaneBridgeService.ts',
  },
  {
    source_family: 'email_attachment',
    canonical_object_type: 'email_attachment',
    state: 'registered',
    owner_module:
      'apps/core/src/services/semantic-memory/sources/EmailAttachmentSemanticSourceAdapter.ts',
    preparation_reuse_owner:
      'apps/core/src/services/prepared-work/PreparedAssetReadinessService.ts',
  },
] as const satisfies readonly SemanticSourceAdapterRegistration[]

export const semanticSourceAdapterRegistry: readonly SemanticSourceAdapterRegistration[] =
  Object.freeze(definitions.map((definition) => Object.freeze({ ...definition })))

const registrationsByFamily: ReadonlyMap<string, SemanticSourceAdapterRegistration> = new Map(
  semanticSourceAdapterRegistry.map((registration) => [registration.source_family, registration])
)

export function assertSemanticSourceAdapterRegistry(): void {
  if (registrationsByFamily.size !== semanticSourceAdapterRegistry.length) {
    throw new Error('Duplicate Semantic Memory source-adapter registration.')
  }
}

export function listSemanticSourceAdapterRegistrations(): readonly SemanticSourceAdapterRegistration[] {
  return semanticSourceAdapterRegistry
}

export function getSemanticSourceAdapterRegistration(
  family: string
): SemanticSourceAdapterRegistration | null {
  return registrationsByFamily.get(family) ?? null
}

assertSemanticSourceAdapterRegistry()
