import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

const missingPolicyTables = [
  'agent_model_config',
  'agent_team_membership',
  'chat_source_space_registry',
  'company_hats',
  'external_contact_point_link',
  'initiative_goal_current',
  'initiative_stakeholder',
  'initiative_tag',
  'interaction_participant',
  'team_routing',
]

const pg = vi.hoisted(() => {
  const state = { policyGapRows: [] as Array<{ table_name: string }> }

  return {
    state,
    connect: vi.fn(async () => undefined),
    end: vi.fn(async () => undefined),
    query: vi.fn(async (sql: string) => {
      if (sql.includes("WHERE rolname = 'sara_app'")) {
        return {
          rowCount: 1,
          rows: [{ rolname: 'sara_app', rolsuper: false, rolbypassrls: false, rolcanlogin: true }],
        }
      }

      if (sql.includes('FROM pg_policies privileged')) {
        return {
          rowCount: state.policyGapRows.length,
          rows: state.policyGapRows,
        }
      }

      return { rowCount: 0, rows: [] }
    }),
  }
})

vi.mock('pg', () => ({
  Client: class {
    connect = pg.connect
    end = pg.end
    query = pg.query
  },
}))

vi.mock('../config/env', () => ({
  env: { DATABASE_URL: 'postgresql://audit-test.invalid/sara' },
}))

const source = readFileSync(resolve(__dirname, 'audit-db-isolation.ts'), 'utf8')
const policyCheckStart = source.indexOf('const privilegedOnlyPolicyTargets')
const policyCheckEnd = source.indexOf('const sensitiveGlobals')
const policyCheck = source.slice(policyCheckStart, policyCheckEnd)

afterEach(() => {
  process.exitCode = undefined
  pg.state.policyGapRows = []
  vi.restoreAllMocks()
  vi.clearAllMocks()
  vi.resetModules()
})

describe('audit-db-isolation privileged-only policy coverage', () => {
  it('discovers every privileged_only table from the PostgreSQL catalog instead of an allowlist', () => {
    expect(policyCheckStart).toBeGreaterThan(-1)
    expect(policyCheckEnd).toBeGreaterThan(policyCheckStart)
    expect(policyCheck).toContain('FROM pg_policies privileged')
    expect(policyCheck).toContain("privileged.policyname = 'privileged_only'")
    expect(policyCheck).toContain('AND NOT EXISTS')
    expect(policyCheck).not.toContain('WITH target(table_name)')
    expect(policyCheck).not.toContain('VALUES')
  })

  it('requires the discovered table to have a policy applicable to sara_app', () => {
    expect(policyCheck).toContain("app_policy.roles::text[] && ARRAY['sara_app', 'public']")
    expect(policyCheck).toContain("app_policy.policyname LIKE 'sara_app_%'")
    expect(policyCheck).toContain("check: 'privileged-only-sara-app-policy'")
    expect(policyCheck).toContain("severity: 'critical'")
  })

  it('fails critically and names every policy gap returned by the catalog query', async () => {
    pg.state.policyGapRows = missingPolicyTables.map((table_name) => ({ table_name }))
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    await import('./audit-db-isolation')
    await vi.waitFor(() => expect(pg.end).toHaveBeenCalledOnce())

    expect(process.exitCode).toBe(1)
    expect(log.mock.calls.map(([message]) => message)).toEqual(
      missingPolicyTables.map(
        (table) =>
          `[critical] privileged-only-sara-app-policy ${table}: table has privileged_only but no matching sara_app policy`
      )
    )
  })

  it('passes when every privileged_only table has a matching sara_app policy', async () => {
    pg.state.policyGapRows = []
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)

    await import('./audit-db-isolation')
    await vi.waitFor(() => expect(pg.end).toHaveBeenCalledOnce())

    expect(process.exitCode).toBeUndefined()
    expect(log).toHaveBeenCalledOnce()
    expect(log).toHaveBeenCalledWith('DB isolation audit passed.')
  })
})
