import { describe, expect, it } from 'vitest'

import { MocoInvoiceAdapter } from '../adapters/MocoInvoiceAdapter'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../../services/semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import {
  internalToolBrokerCapabilityRefs,
  reservedDisabledSemanticCapabilityRefs,
} from '../capabilities/InternalCapabilityCards'
import { loadToolBrokerBaselinePack } from '../rollout/BaselineReplayRegistry'
import { ATOMIC_UNIT_AU5_CAPABILITIES } from '../../services/atomic-units/AtomicUnitAu5Routing'
import {
  assertToolBrokerCapabilityOwnershipRegistry,
  getToolBrokerCapabilityOwner,
  listToolBrokerCapabilityOwners,
} from './CapabilityOwnershipRegistry'

describe('Tool Broker canonical capability ownership registry', () => {
  it('owns disabled semantic reservations without runtime entrypoints or exposure', () => {
    for (const capability of reservedDisabledSemanticCapabilityRefs) {
      expect(
        getToolBrokerCapabilityOwner(capability.capability_id, capability.capability_version)
      ).toMatchObject({
        capability_id: capability.capability_id,
        capability_version: '1.0.0',
        owner_module: 'apps/core/src/toolbroker/capabilities/InternalCapabilityCards.ts',
        execution_entrypoints: [],
        governance: 'rollout_gated',
        authorization: 'governed_rollout',
        exposure: 'fixture_only',
      })
    }
  })

  it('has one valid canonical owner for every declared registry entry', () => {
    expect(() => assertToolBrokerCapabilityOwnershipRegistry()).not.toThrow()

    const identities = listToolBrokerCapabilityOwners().map(
      (owner) => `${owner.capability_id}@${owner.capability_version}`
    )
    expect(new Set(identities).size).toBe(identities.length)
  })

  it('owns every current runtime capability card and its Canonical-agent entrypoint', () => {
    const moco = new MocoInvoiceAdapter().capability_card
    const expected = [
      { capability_id: moco.id, capability_version: moco.version, tool: 'connected_system_read' },
      ...internalToolBrokerCapabilityRefs.map((capability) => ({
        ...capability,
        tool: undefined,
      })),
    ]

    for (const capability of expected) {
      const owner = getToolBrokerCapabilityOwner(
        capability.capability_id,
        capability.capability_version
      )
      expect(owner).not.toBeNull()
      expect(owner?.exposure).toBe('runtime')
      if (capability.tool) expect(owner?.execution_entrypoints).toContain(capability.tool)
    }
  })

  it('registers the promoted semantics.context.read capability with its atomic-context.read compatibility alias (AU4.context-read C5)', () => {
    const primary = getToolBrokerCapabilityOwner('semantics.context.read', '1.0.0')
    expect(primary).toMatchObject({
      capability_id: 'semantics.context.read',
      capability_version: '1.0.0',
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      execution_entrypoints: ['item_open_questions_read'],
    })
    expect(
      reservedDisabledSemanticCapabilityRefs.some(
        (capability) => capability.capability_id === 'semantics.context.read'
      )
    ).toBe(false)

    const alias = getToolBrokerCapabilityOwner('atomic-context.read', '1.0.0')
    expect(alias).toMatchObject({
      capability_id: 'atomic-context.read',
      capability_version: '1.0.0',
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      execution_entrypoints: ['item_open_questions_read'],
    })
  })

  it('registers the chat-context tier-3 Atomic capability as a rollout-gated Broker-owned read (AU5 C11)', () => {
    const owner = getToolBrokerCapabilityOwner('atomic-units.chat-context-tier3', '1.0.0')
    expect(owner).not.toBeNull()
    expect(owner).toMatchObject({
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
      owner_module: 'apps/core/src/services/atomic-units/AtomicUnitChatContextSemanticSource.ts',
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      execution_entrypoints: ['Chat context tier-3 semantic resolution'],
    })
  })

  it('registers the C10 RetrievalGateway Atomic branch as governed runtime ownership without bypasses', () => {
    const capability = ATOMIC_UNIT_AU5_CAPABILITIES.retrieval
    const owner = getToolBrokerCapabilityOwner(capability.id, capability.version)

    expect(owner).toMatchObject({
      capability_id: capability.id,
      capability_version: capability.version,
      owner_module: 'apps/core/src/services/atomic-units/AtomicUnitRetrievalBranchService.ts',
      execution_entrypoints: ['retrieval-gateway.atomic-unit-branch'],
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      fixture_keys: [],
      baseline_exception:
        'AU5 retrieval uses the server-owned au5.c9.retrieval-gateway.v1 route and focused AtomicUnitRetrievalBranchService tests. The locked M0 provider replay pack does not execute this internal retrieval branch. Registration grants no execution; an exact tenant/version rollout decision, route revision fence, and gateway coverage still govern reads.',
    })
    expect(owner).not.toHaveProperty('direct_canary_allowed')
    expect(owner).not.toHaveProperty('operator_activation')
  })

  it('registers AU5 C12 compaction as a governed canonical chat consumer', () => {
    const owner = getToolBrokerCapabilityOwner(
      'atomic-units.chat-assertion-delta-compaction',
      '1.0.0'
    )

    expect(owner).not.toBeNull()
    expect(owner).toMatchObject({
      capability_id: 'atomic-units.chat-assertion-delta-compaction',
      capability_version: '1.0.0',
      owner_module:
        'apps/core/src/services/atomic-units/AtomicUnitAssertionDeltaCompactionService.ts',
      execution_entrypoints: ['canonical-agent.chat-compactor'],
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      fixture_keys: [],
      baseline_exception: expect.stringContaining('locked Tool Broker M0 replay fixture'),
    })
    expect(owner).not.toHaveProperty('direct_canary_allowed')
    expect(owner).not.toHaveProperty('operator_activation')
  })

  it('registers the Memory Firewall shadow as a governed runtime capability without bypasses', () => {
    const owner = getToolBrokerCapabilityOwner('atomic-units.memory-firewall-shadow', '1.0.0')

    expect(owner).toMatchObject({
      capability_id: 'atomic-units.memory-firewall-shadow',
      capability_version: '1.0.0',
      owner_module: 'apps/core/src/services/atomic-units/AtomicUnitMemoryFirewallPilotService.ts',
      execution_entrypoints: ['Memory Firewall reviewed dual-write hook'],
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      fixture_keys: [],
      baseline_exception:
        'AU2 reviewed-memory dual-write shadow; the existing Memory Firewall write remains primary.',
    })
    expect(owner).not.toHaveProperty('direct_canary_allowed')
    expect(owner).not.toHaveProperty('operator_activation')
  })

  it('assigns the provider-neutral controlled-write capability to CoreEngine governance', () => {
    expect(getToolBrokerCapabilityOwner('uconnector.governed-write', '1.0.0')).toMatchObject({
      authorization: 'governed_write',
      governance: 'rollout_gated',
      exposure: 'runtime',
      execution_entrypoints: ['tool_broker_controlled_write'],
    })
  })

  it('allows explicit operator activation only for the reviewed read-only Demo capabilities', () => {
    for (const capabilityId of [
      'sara.document.retrieval',
      'sara.note.retrieval',
      'sara.task.retrieval',
      'sara.web.research',
    ]) {
      expect(getToolBrokerCapabilityOwner(capabilityId, '1.0.0')).toMatchObject({
        governance: 'rollout_gated',
        authorization: 'governed_rollout',
        exposure: 'runtime',
        operator_activation: { target_stage: 'default', scorecard_required: false },
      })
    }
  })

  it('limits first-party YouTube operator activation to canary without claiming a scorecard', () => {
    const owner = getToolBrokerCapabilityOwner('sara.youtube.transcript', '1.0.0')

    expect(owner).toMatchObject({
      capability_id: 'sara.youtube.transcript',
      capability_version: '1.0.0',
      owner_module: 'apps/core/src/youtube/host/BrokerService.ts',
      execution_entrypoints: ['connected_system_read'],
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
      exposure: 'runtime',
      fixture_keys: [],
      operator_activation: { target_stage: 'canary', scorecard_required: false },
    })
    expect(owner?.baseline_exception).toContain(
      'does not claim a representative evaluation scorecard'
    )
    expect(owner?.operator_activation?.target_stage).not.toBe('default')
  })

  it('binds opportunity research to its exact locked fixture', () => {
    expect(getToolBrokerCapabilityOwner('opportunity.research', '1.0.0')).toMatchObject({
      fixture_keys: ['missed-email-opportunity'],
    })
  })

  it('registers semantics.wiki.edit as an operator-activated governed write with no runtime card', () => {
    const owner = getToolBrokerCapabilityOwner('semantics.wiki.edit', '1.0.0')
    expect(owner).toMatchObject({
      owner_module: 'apps/core/src/services/semantic-memory/wiki/ObjectWikiItemActionService.ts',
      execution_entrypoints: ['object_wiki_item_action'],
      governance: 'rollout_gated',
      authorization: 'governed_write',
      exposure: 'runtime',
      operator_activation: { target_stage: 'default', scorecard_required: false },
    })
    // It left the reserved-disabled class, and it did not enter the model-visible card list.
    expect(
      reservedDisabledSemanticCapabilityRefs.some(
        (capability) => capability.capability_id === 'semantics.wiki.edit'
      )
    ).toBe(false)
    expect(internalToolBrokerCapabilityRefs).not.toContainEqual({
      capability_id: 'semantics.wiki.edit',
      capability_version: '1.0.0',
    })
  })

  it('requires scorecard-governed ownership for every email materialization family', () => {
    for (const [family, capabilityId] of Object.entries(
      EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY
    )) {
      const owner = getToolBrokerCapabilityOwner(
        capabilityId,
        EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION
      )
      expect(owner).toMatchObject({
        owner_module:
          'apps/core/src/services/prepared-work/PreparedAtomicUnitEmailProductionFactory.ts',
        execution_entrypoints: ['prepared.atomic_unit'],
        governance: 'rollout_gated',
        authorization: 'governed_rollout',
        exposure: 'runtime',
      })
      if (family === 'email_message') {
        // Owner-authorized scoped waiver (ledger decision,
        // 2026-09-01): canary activation without a scorecard is allowed for email_message only,
        // and the extractor confines execution to the registered scoped-activation allowlist
        // (`atomicUnitEmailExtractionScopedActivationWaivers`). Reverting the waiver restores
        // `toBeUndefined()` here.
        expect(owner?.operator_activation).toEqual({
          target_stage: 'canary',
          scorecard_required: false,
        })
        expect(owner?.baseline_exception).toContain('evt_eed983f34b284e41a8f0d590fec66f1c')
      } else {
        expect(owner?.operator_activation).toBeUndefined()
      }
    }
  })

  it('maps every locked M0 fixture to a canonical owner with baseline evidence or an explicit exception', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    for (const fixture of pack.fixtures) {
      const owner = getToolBrokerCapabilityOwner(fixture.capability_id, fixture.capability_version)
      expect(owner).not.toBeNull()
      expect(
        owner?.fixture_keys.includes(fixture.fixture_key) || Boolean(owner?.baseline_exception)
      ).toBe(true)
    }
  })
})
