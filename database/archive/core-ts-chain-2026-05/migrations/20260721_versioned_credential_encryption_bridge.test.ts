import { describe, expect, it } from 'vitest'

import { migrationSql, rollbackSql } from './20260721_versioned_credential_encryption_bridge'

describe('versioned credential encryption bridge migration', () => {
  it('adds explicit API-key versions without rewriting legacy rows', () => {
    expect(migrationSql).toContain('ALTER TABLE public.user_api_keys')
    expect(migrationSql).toContain('ALTER TABLE public.tenant_api_keys')
    expect(migrationSql).toContain('ADD COLUMN IF NOT EXISTS key_version TEXT NULL')
    expect(migrationSql).not.toMatch(/UPDATE\s+public\.(user_api_keys|tenant_api_keys)/iu)
  })

  it('creates a value-free resumable ledger and quarantine', () => {
    expect(migrationSql).toContain('CREATE TABLE IF NOT EXISTS public.credential_reencryption_run')
    expect(migrationSql).toContain('cursor_json JSONB')
    expect(migrationSql).toContain('inventory_checksum TEXT NULL')
    expect(migrationSql).toContain('lease_token UUID NULL')
    expect(migrationSql).toContain('change_ref TEXT NOT NULL')
    expect(migrationSql).toContain('credential_reencryption_run_lease_shape')
    expect(migrationSql).toContain(
      'CREATE TABLE IF NOT EXISTS public.credential_reencryption_quarantine'
    )
    expect(migrationSql).not.toMatch(
      /\b(plaintext|ciphertext|secret_value|key_material)\s+(?:TEXT|BYTEA|JSONB)\b/iu
    )
  })

  it('restricts the evidence tables to platform administrators', () => {
    expect(migrationSql).toContain('FORCE ROW LEVEL SECURITY')
    expect(migrationSql).toContain('public.app_is_platform_admin()')
    expect(migrationSql).toContain('REVOKE ALL ON public.credential_reencryption_run')
  })

  it('retains bridge evidence during rollback', () => {
    expect(rollbackSql).toBe('SELECT 1;')
  })
})
