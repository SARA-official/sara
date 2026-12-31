import { describe, expect, it } from 'vitest'

import {
  findToolBrokerWave1PromotionFixture,
  loadToolBrokerWave1PromotionFixtures,
} from './Wave1PromotionFixtureRegistry'

describe('Wave 1 Tool Broker promotion fixture registry', () => {
  it('loads the independently locked redacted semantic-read fixture set', async () => {
    const loaded = await loadToolBrokerWave1PromotionFixtures()

    expect(loaded.pack.pack_key).toBe('tool-broker-wave1-promotion')
    expect(loaded.pack.pack_version).toBe('1.0.1')
    expect(loaded.execution_pack.pack_version).toBe('1.0.1')
    expect(loaded.execution_pack.baseline_pack_version).toBe('1.0.1')
    expect(loaded.pack.fixtures.map((fixture) => fixture.fixture_key)).toEqual([
      'wave1-moco-invoice-latest',
      'wave1-moco-invoice-search',
      'wave1-dolibarr-invoice-latest',
      'wave1-dolibarr-customer-search',
      'wave1-pipedrive-interaction-search',
    ])
    expect(loaded.execution_pack.fixtures).toHaveLength(loaded.pack.fixtures.length)
    expect(loaded.pack_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(loaded.execution_pack_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.isFrozen(loaded.pack)).toBe(true)
    expect(Object.isFrozen(loaded.execution_pack)).toBe(true)
  })

  it('keeps every default-run fixture identity disjoint from deployed pack 1.0.0 metadata', async () => {
    const loaded = await loadToolBrokerWave1PromotionFixtures()
    const historicalIdentities = new Set(
      loaded.pack.fixtures.map((fixture) => `${fixture.fixture_key}@1.0.0`)
    )
    const currentIdentities = loaded.pack.fixtures.map(
      (fixture) => `${fixture.fixture_key}@${fixture.fixture_version}`
    )

    expect(currentIdentities).toHaveLength(5)
    expect(currentIdentities.every((identity) => identity.endsWith('@1.0.1'))).toBe(true)
    expect(currentIdentities.filter((identity) => historicalIdentities.has(identity))).toEqual([])
  })

  it('returns only validated semantic read intent from a locked fixture', async () => {
    const loaded = await loadToolBrokerWave1PromotionFixtures()
    const resolved = findToolBrokerWave1PromotionFixture(
      loaded,
      'wave1-dolibarr-invoice-latest',
      '1.0.1'
    )

    expect(resolved).toMatchObject({
      fixture: {
        capability_id: 'dolibarr.invoice.semantic',
        capability_version: '1.0.0',
      },
      intent: {
        operation: 'read',
        provider: 'dolibarr',
        entity: 'invoice',
        mode: 'latest_n',
        count: 1,
        result_level: 'preview',
      },
    })
  })

})
