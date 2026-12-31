import { describe, expect, it } from 'vitest'
import { migrationSql, rollbackSql } from '../migrations/20260711_uconnector_connection_health_v1'

describe('uConnector connection health migration', () => {
  it('adds revisioned protected-read verification state without storing secrets', () => {
    expect(migrationSql).toMatch(/auth_state TEXT NOT NULL DEFAULT 'missing'/i)
    expect(migrationSql).toMatch(/credential_revision INTEGER NOT NULL DEFAULT 0/i)
    expect(migrationSql).toMatch(/auth_verified_revision INTEGER NULL/i)
    expect(migrationSql).toMatch(/auth_config_fingerprint TEXT NULL/i)
    expect(migrationSql).toMatch(/auth_verified_config_fingerprint TEXT NULL/i)
    expect(migrationSql).toMatch(/health_probe_json JSONB NOT NULL DEFAULT '\{\}'::jsonb/i)
    expect(migrationSql).not.toMatch(/api_key\s+(?:TEXT|JSONB|BYTEA)/i)
  })

  it('invalidates legacy connected labels during the one-time backfill', () => {
    expect(migrationSql).toMatch(
      /status = CASE WHEN status = 'paused' THEN 'paused' ELSE 'draft' END/i
    )
    expect(migrationSql).toMatch(
      /auth_state = CASE WHEN credential_api_key_id IS NULL THEN 'missing' ELSE 'unverified' END/i
    )
  })

  it('removes all additive health fields on rollback', () => {
    for (const column of [
      'auth_value_template',
      'credential_revision',
      'auth_state',
      'auth_verified_revision',
      'auth_config_fingerprint',
      'auth_verified_config_fingerprint',
      'auth_verified_at',
      'auth_stale_at',
      'health_checked_at',
      'health_probe_json',
      'health_error_json',
    ]) {
      expect(rollbackSql).toMatch(new RegExp(`DROP COLUMN IF EXISTS ${column}`, 'i'))
    }
  })
})
