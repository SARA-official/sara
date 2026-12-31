import { describe, expect, it } from 'vitest'
import { buildEntityHref } from '../lib/note-links'

describe('buildEntityHref', () => {
  it.each([
    ['contact', '/contacts/entity-id'],
    ['person', '/contacts/entity-id'],
    ['company', '/companies/entity-id'],
    ['project', '/projects/entity-id'],
    ['task', '/tasks?task=entity-id'],
    ['calendar_event', '/calendar?eventId=entity-id'],
    ['asset', '/dam?asset=entity-id'],
    ['email_message', '/emails?message=entity-id&timeframe=all'],
    ['email_thread', '/emails?thread=entity-id&timeframe=all'],
  ] as const)('maps %s to its route', (entityType, expected) => {
    expect(buildEntityHref(entityType, 'entity-id')).toBe(expected)
  })

  it('returns null for unsupported entity types', () => {
    expect(buildEntityHref('unknown', 'entity-id')).toBeNull()
  })
})
