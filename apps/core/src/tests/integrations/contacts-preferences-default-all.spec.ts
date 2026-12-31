/**
 * Contacts import every contact unless a user explicitly chose a numeric cap.
 *
 * The legacy column default `{"limit_mode":"number","limit":500}` was written for every profile and
 * silently capped every contacts import at 500 (measured on Demo 2026-10-01: external_contact held
 * exactly 500 rows for the owner's Google account).
 */
import { describe, it, expect, vi } from 'vitest'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))

import {
  integrationSyncProfileService,
  normalizeContactsPreferences,
} from '../../services/IntegrationSyncProfileService'

/** The service writes JSONB through kysely's `sql` template; read the bound JSON string back. */
function jsonParam(raw: any): unknown {
  const node = raw.toOperationNode()
  const value = node.parameters?.find((p: any) => p.kind === 'ValueNode')?.value
  return JSON.parse(String(value))
}

describe('contacts preferences default to all', () => {
  it('a new profile imports all contacts', () => {
    const profile = integrationSyncProfileService.buildDefaultProfile('t', 'u', 'google')
    expect(profile.contacts_preferences).toEqual({ limit_mode: 'all', limit: null })
  })

  it('the legacy stored default (number/500) reads as all', () => {
    expect(normalizeContactsPreferences({ limit_mode: 'number', limit: 500 })).toEqual({
      limit_mode: 'all',
      limit: null,
    })
    expect(normalizeContactsPreferences({})).toEqual({ limit_mode: 'all', limit: null })
    expect(normalizeContactsPreferences(null)).toEqual({ limit_mode: 'all', limit: null })
  })

  it('an explicit user choice of 500 is kept', () => {
    expect(
      normalizeContactsPreferences({ limit_mode: 'number', limit: 500, limit_source: 'user' })
    ).toEqual({ limit_mode: 'number', limit: 500, limit_source: 'user' })
  })

  it('a stored non-default number is kept (it can only have been chosen)', () => {
    expect(normalizeContactsPreferences({ limit_mode: 'number', limit: 2000 })).toEqual({
      limit_mode: 'number',
      limit: 2000,
    })
  })

  it('saving a numeric limit through upsertProfile marks it as the user choice', async () => {
    const written: any[] = []
    const builder: any = {
      values: (v: any) => {
        written.push(v)
        return builder
      },
      onConflict: () => builder,
      returningAll: () => builder,
      executeTakeFirstOrThrow: async () => ({
        id: 'p1',
        default_account_scope: 'primary',
        initial_sync_products: [],
        periodic_sync_products: ['calendar'],
        calendar_preferences: {},
        contacts_preferences: jsonParam(written[0].contacts_preferences),
        email_preferences: {},
        created_at: new Date(),
        updated_at: new Date(),
      }),
    }
    const service: any = integrationSyncProfileService
    const originalDb = service.db
    const originalGet = service.getProfile
    service.db = { insertInto: () => builder }
    service.getProfile = async () =>
      integrationSyncProfileService.buildDefaultProfile('t', 'u', 'google')
    try {
      const saved = await integrationSyncProfileService.upsertProfile('t', 'u', 'google', {
        contacts_preferences: { limit_mode: 'number', limit: 500 },
      })
      expect(saved.contacts_preferences).toEqual({
        limit_mode: 'number',
        limit: 500,
        limit_source: 'user',
      })
    } finally {
      service.db = originalDb
      service.getProfile = originalGet
    }
  })
})
