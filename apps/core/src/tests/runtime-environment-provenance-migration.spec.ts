import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const migration = readFileSync(
  resolve(
    process.cwd(),
    '../../database/forward/migrations/20260724010000_runtime_environment_provenance.sql'
  ),
  'utf8'
)

describe('runtime environment provenance forward migration', () => {
  it.each(['chat_turn', 'agent_session_run', 'tool_broker_run'])(
    'targets the existing tenant-scoped %s table',
    (table) => {
      expect(migration).toContain(`'${table}'`)
    }
  )

  it.each([
    'ingress_environment',
    'ingress_release_sha',
    'last_worker_environment',
    'last_worker_release_sha',
  ])('adds nullable historical provenance column %s', (column) => {
    expect(migration).toMatch(new RegExp(`ADD COLUMN IF NOT EXISTS ${column} TEXT`, 'i'))
    expect(migration).not.toMatch(new RegExp(`${column} TEXT NOT NULL`, 'i'))
  })

  it('constrains trusted environments and exact release SHAs without replacing RLS policy', () => {
    expect(migration).toContain("IN (''production'', ''dev'')")
    expect(migration).toContain("~ ''^[0-9a-f]{40}$''")
    expect(migration).not.toMatch(/DISABLE ROW LEVEL SECURITY/i)
    expect(migration).not.toMatch(/DROP POLICY/i)
  })
})
