import { describe, expect, it } from 'vitest'

import {
  assertObjectWikiProjectionRegistry,
  getObjectWikiProjectionRegistration,
  listObjectWikiProjectionRegistrations,
} from './ObjectWikiProjectionRegistry'

describe('Object Wiki Projection registry', () => {
  it('registers the existing user object alongside the other wiki families', () => {
    expect(listObjectWikiProjectionRegistrations()).toEqual([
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
        object_type: 'company',
        projection_schema: 'object_wiki.company.v1',
        state: 'enabled',
        owner_module: 'apps/core/src/services/semantic-memory/wiki/CompanyWikiProjection.ts',
      },
    ])
  })

  it('is immutable and has one projection per object type', () => {
    const registrations = listObjectWikiProjectionRegistrations()

    expect(() => assertObjectWikiProjectionRegistry()).not.toThrow()
    expect(Object.isFrozen(registrations)).toBe(true)
    expect(registrations.every((registration) => Object.isFrozen(registration))).toBe(true)
    expect(new Set(registrations.map((registration) => registration.object_type)).size).toBe(
      registrations.length
    )
    expect(getObjectWikiProjectionRegistration('contact')?.projection_schema).toBe(
      'object_wiki.contact.v1'
    )
    expect(getObjectWikiProjectionRegistration('company')?.projection_schema).toBe(
      'object_wiki.company.v1'
    )
    expect(getObjectWikiProjectionRegistration('email_thread')).toBeNull()
  })
})
