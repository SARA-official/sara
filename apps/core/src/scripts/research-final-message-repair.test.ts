import { describe, expect, it } from 'vitest'
import { assertResearchLinkRepairDemoTarget, parseResearchLinkRepairArgs } from './research-final-message-repair'

const tenant = '00000000-0000-4000-8000-000000000001'
const before = '2026-10-23T17:14:06.708Z'
const now = Date.parse('2026-10-23T18:00:00.000Z')
const args = ['--tenant', tenant, '--created-before', before]

describe('scoped Research back-link operator repair', () => {
  it('defaults to read-only and pins the exact tenant and existing cohort', () => {
    expect(parseResearchLinkRepairArgs(args, now)).toEqual({ tenantId: tenant, createdBefore: new Date(before), apply: false })
    expect(parseResearchLinkRepairArgs([...args, '--apply'], now).apply).toBe(true)
  })

  it.each([
    [], ['--tenant', tenant], ['--created-before', before],
    [...args, '--tenant', tenant], [...args, '--all-tenants'], [...args, '--apply', '--apply'],
    ['--tenant', 'not-a-tenant', '--created-before', before],
    ['--tenant', tenant, '--created-before', '2026-10-24T00:00:00Z'],
    ['--tenant', tenant, '--created-before', '2026-02-30T00:00:00Z'],
  ].map(bad => ({ bad })))('refuses missing or ambiguous operator scope: $bad', ({ bad }) => {
    expect(() => parseResearchLinkRepairArgs(bad, now)).toThrow()
  })

  it('accepts the actual governed Demo identity', () => {
    expect(() => assertResearchLinkRepairDemoTarget('demo', 'postgresql://127.0.0.1:55322/postgres')).not.toThrow()
  })

  it.each([
    ['production', 'postgresql://127.0.0.1:55322/postgres'],
    ['dev', 'postgresql://127.0.0.1:55322/postgres'],
    ['demo', 'postgresql://127.0.0.1:54322/postgres'],
    ['demo', 'postgresql://127.0.0.1:55322/other'],
    ['demo', 'postgresql://example.com:55322/postgres'],
  ])('refuses another environment or endpoint', (runtime, url) => {
    expect(() => assertResearchLinkRepairDemoTarget(runtime, url)).toThrow('governed Demo')
  })
})
