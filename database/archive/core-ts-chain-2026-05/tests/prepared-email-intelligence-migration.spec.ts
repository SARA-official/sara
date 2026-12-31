import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260709_prepared_email_intelligence_v1'

describe('prepared email-intelligence migration', () => {
  it('adds generic, versioned prepared signals and explicit mailbox-role profiles', () => {
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.prepared_object_signal/i)
    expect(migrationSql).toMatch(/signal_version TEXT NOT NULL/i)
    expect(migrationSql).toMatch(/source_hash TEXT NOT NULL/i)
    expect(migrationSql).toMatch(
      /confidence_kind IN \('deterministic', 'model_hint', 'heuristic'\)/i
    )
    expect(migrationSql).toMatch(/prepared_object_signal_current_unique/i)
    expect(migrationSql).toMatch(/CREATE TABLE IF NOT EXISTS public\.mailbox_identity_profile/i)
    expect(migrationSql).toMatch(
      /'business', 'private', 'billing', 'shared_alias', 'unclassified'/i
    )
    expect(migrationSql).toMatch(/FORCE ROW LEVEL SECURITY/i)
    expect(migrationSql).toMatch(/app_can_access_tenant\(tenant_id\)/i)
    expect(rollbackSql).toMatch(/DROP TABLE IF EXISTS public\.prepared_object_signal/i)
  })
})
