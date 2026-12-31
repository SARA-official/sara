import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { loadToolBrokerWave1PromotionFixtures } from './Wave1PromotionFixtureRegistry'

describe('sevDesk reviewed invoice fixtures', () => {
  it('loads independent locked fixtures through the existing promotion loader without replacing the historical baseline', async () => {
    const root = join(__dirname, 'fixtures', 'tool-broker-sevdesk.v1')
    const result = await loadToolBrokerWave1PromotionFixtures({
      packPath: `${root}.json`, lockPath: `${root}.lock.json`,
      executionPackPath: `${root}.execution.json`, executionLockPath: `${root}.execution.lock.json`,
    })
    expect(result.pack.pack_key).toBe('tool-broker-sevdesk')
    expect(result.pack.fixtures.map((fixture) => fixture.fixture_key)).toEqual(['latest-sevdesk-invoices', 'sevdesk-invoice-search'])
    for (const fixture of result.execution_pack.fixtures) {
      expect(fixture.tool_name).toBe('connected_system_read')
      expect(fixture.tool_payload.provider).toBe('sevdesk')
      expect(fixture.observation.provider_call_count).toBe(0)
      expect(fixture.observation.policy.mutation_allowed).toBe(false)
    }
    expect(result.pack_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(result.execution_pack_hash).toMatch(/^[a-f0-9]{64}$/)
  })
})
