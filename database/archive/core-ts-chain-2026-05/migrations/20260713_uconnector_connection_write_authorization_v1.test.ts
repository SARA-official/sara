import { describe, expect, it } from 'vitest'
import {
  down,
  migrationSql,
  rollbackSql,
  up,
} from './20260713_uconnector_connection_write_authorization_v1'

describe('uConnector connection write authorization migration', () => {
  it('adds default-off authorization with a monotonic revision and consistent actor metadata', () => {
    expect(migrationSql).toContain(
      'ADD COLUMN IF NOT EXISTS writes_enabled BOOLEAN NOT NULL DEFAULT FALSE'
    )
    expect(migrationSql).toContain(
      'ADD COLUMN IF NOT EXISTS write_authorization_revision INTEGER NOT NULL DEFAULT 0'
    )
    expect(migrationSql).toContain('write_authorization_revision >= 0')
    expect(migrationSql).toContain(
      '(writes_enabled = TRUE AND writes_enabled_at IS NOT NULL AND writes_enabled_by IS NOT NULL)'
    )
    expect(migrationSql).toContain('Reads do not depend on this flag.')
  })

  it('refuses a destructive rollback while any connection still authorizes writes', () => {
    expect(rollbackSql).toContain(
      'SELECT 1 FROM public.uconnector_connection WHERE writes_enabled = TRUE'
    )
    expect(rollbackSql).toContain(
      'Cannot remove uConnector write authorization while a connection has writes enabled'
    )
  })

  it('exports migration-runner compatible handlers', () => {
    expect(typeof up).toBe('function')
    expect(typeof down).toBe('function')
  })
})
