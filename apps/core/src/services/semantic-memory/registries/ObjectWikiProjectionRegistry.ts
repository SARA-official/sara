import type { ObjectType } from '../../atomic-units/AtomicUnitTypes'

export interface ObjectWikiProjectionRegistration {
  readonly object_type: Extract<ObjectType, 'initiative' | 'contact' | 'company' | 'user'>
  readonly projection_schema:
    | 'object_wiki.initiative.v1'
    | 'object_wiki.contact.v1'
    | 'object_wiki.company.v1'
    | 'object_wiki.user.v1'
  /** `enabled`: the family has a runtime lane (routes/object-wiki.ts) and a vocabulary module. */
  readonly state: 'reserved_disabled' | 'enabled'
  readonly owner_module: string
}

const definitions = [
  {
    object_type: 'user',
    projection_schema: 'object_wiki.user.v1',
    state: 'enabled',
    owner_module: 'apps/core/src/services/semantic-memory/wiki/UserWikiProjection.ts',
  },
  {
    object_type: 'initiative',
    projection_schema: 'object_wiki.initiative.v1',
    state: 'enabled',
    owner_module: 'apps/core/src/services/semantic-memory/wiki/InitiativeWikiProjection.ts',
  },
  {
    object_type: 'contact',
    projection_schema: 'object_wiki.contact.v1',
    state: 'enabled',
    owner_module: 'apps/core/src/services/semantic-memory/wiki/ContactWikiProjection.ts',
  },
  {
    // Plan item AU6.company-wiki (added 2026-10-08 order; Wave-1 spec §3.3 names
    // initiative and contact as the FIRST families and a further family as a new vocabulary
    // module). Same runtime lane, same `atomic-units.wiki-projection@1.0.0` decision, same
    // encrypted projection store as the two families above; nothing family-specific is persisted
    // outside `object_projection`.
    object_type: 'company',
    projection_schema: 'object_wiki.company.v1',
    state: 'enabled',
    owner_module: 'apps/core/src/services/semantic-memory/wiki/CompanyWikiProjection.ts',
  },
] as const satisfies readonly ObjectWikiProjectionRegistration[]

export const objectWikiProjectionRegistry: readonly ObjectWikiProjectionRegistration[] =
  Object.freeze(definitions.map((definition) => Object.freeze({ ...definition })))

const registrationsByObjectType = new Map(
  objectWikiProjectionRegistry.map((registration) => [registration.object_type, registration])
)

export function assertObjectWikiProjectionRegistry(): void {
  if (registrationsByObjectType.size !== objectWikiProjectionRegistry.length) {
    throw new Error('Duplicate Semantic Memory object-Wiki projection registration.')
  }
}

export function listObjectWikiProjectionRegistrations(): readonly ObjectWikiProjectionRegistration[] {
  return objectWikiProjectionRegistry
}

export function getObjectWikiProjectionRegistration(
  objectType: ObjectType
): ObjectWikiProjectionRegistration | null {
  return (
    registrationsByObjectType.get(objectType as ObjectWikiProjectionRegistration['object_type']) ??
    null
  )
}

assertObjectWikiProjectionRegistry()
