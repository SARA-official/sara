import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import { defaultSemanticConnectorAdapters } from '../../src/toolbroker/adapters/SemanticConnectorAdapters'
import { getToolBrokerCapabilityOwner } from '../../src/toolbroker/governance/CapabilityOwnershipRegistry'
import { loadToolBrokerWave1PromotionFixtures } from './Wave1PromotionFixtureRegistry'

const CRM_CAPABILITIES = [
  'crm.contact.search',
  'crm.contact.read',
  'crm.interaction.search',
  'crm.activity.search',
  'crm.deal.search',
  'crm.deal.read',
] as const

describe('reviewed CRM read fixtures', () => {
  it('locks one exact executable Pipedrive fixture to each current CRM owner', async () => {
    const root = join(__dirname, 'fixtures', 'tool-broker-crm.v1')
    const loaded = await loadToolBrokerWave1PromotionFixtures({
      packPath: `${root}.json`,
      lockPath: `${root}.lock.json`,
      executionPackPath: `${root}.execution.json`,
      executionLockPath: `${root}.execution.lock.json`,
    })
    const fixtures = new Map(
      loaded.pack.fixtures.map((fixture) => [fixture.fixture_key, fixture] as const)
    )
    const executions = new Map(
      loaded.execution_pack.fixtures.map((fixture) => [fixture.fixture_key, fixture] as const)
    )
    const adapters = defaultSemanticConnectorAdapters()

    expect(loaded.pack.pack_key).toBe('tool-broker-crm')
    expect(fixtures.size).toBe(CRM_CAPABILITIES.length)
    expect(executions.size).toBe(CRM_CAPABILITIES.length)

    for (const capabilityId of CRM_CAPABILITIES) {
      const owner = getToolBrokerCapabilityOwner(capabilityId, '1.0.0')
      expect(owner?.fixture_keys).toHaveLength(1)
      const fixture = fixtures.get(owner!.fixture_keys[0]!)
      const execution = executions.get(owner!.fixture_keys[0]!)

      expect(fixture).toMatchObject({
        capability_id: capabilityId,
        capability_version: '1.0.0',
        provenance: { source: 'synthetic_redacted', mutable_history_dependency: false },
      })
      expect(execution).toMatchObject({
        tool_name: 'connected_system_read',
        observation: {
          selected: { capability_id: capabilityId, capability_version: '1.0.0' },
          policy: { mutation_allowed: false },
          provider_call_count: 0,
        },
      })
      expect(execution?.tool_payload.provider).toBe('pipedrive')
      expect(
        adapters.some(
          (adapter) =>
            adapter.capability_card.id === capabilityId &&
            adapter.capability_card.version === '1.0.0' &&
            adapter.adapter_id === execution?.observation.selected.adapter_id &&
            adapter.canHandle(execution.tool_payload)
        )
      ).toBe(true)
    }

    expect(loaded.pack_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(loaded.execution_pack_hash).toMatch(/^[a-f0-9]{64}$/)
  })
})
