import { describe, expect, it } from 'vitest'

import { listToolBrokerReadCoreCapabilityIds } from '../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { listToolBrokerCapabilityOwners } from '../../../toolbroker/governance/CapabilityOwnershipRegistry'
import {
  defaultToolBrokerCapabilityAdapters,
  defaultToolBrokerRuntimeAdapters,
} from '../../../toolbroker/adapters/MocoInvoiceAdapter'
import {
  canonicalAgentToolSchemas,
  TOOL_BROKER_READ_ADDRESSABLE_CAPABILITY_IDS,
} from './schemas'

/**
 * The enum on `connected_system_read.capability_id` has to be a literal tuple for the JSON Schema the
 * model reads, so it cannot be computed from its sources at definition time. These checks are what
 * make the hand-written tuple safe: an id that becomes addressable and is not added here is a read
 * the model can no longer express, which is the one failure mode a closed enum introduces.
 *
 * Two sources, deliberately, because they disagree. The registry records governance; the call
 * shapes record what the manifest tells the model to type. `sara.email_intelligence.signals` is in
 * the second and not the first, and an enum built from the registry alone silently dropped it.
 */
const declared = TOOL_BROKER_READ_ADDRESSABLE_CAPABILITY_IDS as readonly string[]

const registryAddressableIds = [
  ...new Set(
    listToolBrokerCapabilityOwners()
      .filter(
        (owner) =>
          owner.exposure === 'runtime' && owner.execution_entrypoints.includes('connected_system_read')
      )
      .map((owner) => owner.capability_id)
  ),
].sort()

const disclosedCallShapeIds = [...listToolBrokerReadCoreCapabilityIds()].sort()

/**
 * Addressable through `connected_system_read` without appearing in either source. `atomic-context.read`
 * is registered against the `item_open_questions_read` entrypoint while
 * `SaraAtomicContextInternalExecutor.canHandle` accepts it from a `connected_system_read` intent and
 * `object_ref` names it in its own description.
 */
const addressableOutsideBothSources = ['atomic-context.read']
const intentionallyWithheldLegacyIds = ['moco.invoice.latest_n']

describe('connected_system_read addressable capability ids', () => {
  it('accepts the typed YouTube request and keeps its nested input strict', () => {
    expect(
      canonicalAgentToolSchemas.connected_system_read.safeParse({
        capability_id: 'sara.youtube.transcript',
        capability_version: '1.0.0',
        provider: 'sara',
        entity: 'video',
        mode: 'import',
        url: 'https://www.youtube.com/watch?v=abcdefghijk',
        youtube_request: { outputs: ['summary'] },
      }).success
    ).toBe(true)
    expect(
      canonicalAgentToolSchemas.connected_system_read.safeParse({
        capability_id: 'sara.youtube.transcript',
        entity: 'video',
        mode: 'import',
        youtube_request: { tenant_id: 'caller-controlled' },
      }).success
    ).toBe(false)
  })

  it('covers every capability the registry says this tool executes', () => {
    expect(
      registryAddressableIds.filter(
        (id) => !declared.includes(id) && !intentionallyWithheldLegacyIds.includes(id)
      )
    ).toEqual([])
  })

  it('covers every capability the manifest teaches as a connected_system_read call shape', () => {
    // The failure this catches for real: the call shape is what the model copies out of
    // `<tool_broker_capabilities>`, so a disclosed id the schema rejects is a contradiction
    // delivered inside one turn.
    expect(disclosedCallShapeIds.filter((id) => !declared.includes(id))).toEqual([])
  })

  it('lists nothing beyond those two sources and the measured exception', () => {
    const allowed = new Set([
      ...registryAddressableIds,
      ...disclosedCallShapeIds,
      ...addressableOutsideBothSources,
      ...intentionallyWithheldLegacyIds,
    ])

    expect(declared.filter((id) => !allowed.has(id))).toEqual([])
  })

  it('does not make workspace.read addressable through this tool', () => {
    // The whole point of D3. `workspace.read` declares `workspace_read` as its only entrypoint and
    // its call shape names that tool, so both sources already exclude it; this asserts the
    // conclusion directly, so a future edit that re-adds the id by hand fails here rather than in
    // a chat turn.
    expect(registryAddressableIds).not.toContain('workspace.read')
    expect(disclosedCallShapeIds).not.toContain('workspace.read')
    expect(declared).not.toContain('workspace.read')
  })

  it('exposes Evidence Research only through its exact canonical owner and call shape', () => {
    expect(registryAddressableIds).toContain('workspace.evidence-research')
    expect(disclosedCallShapeIds).toContain('workspace.evidence-research')
    expect(declared).toContain('workspace.evidence-research')
    const owner = listToolBrokerCapabilityOwners().find(
      (candidate) => candidate.capability_id === 'workspace.evidence-research'
    )
    expect(owner).toMatchObject({
      capability_version: '2.0.0',
      owner_module: 'apps/core/src/toolbroker/EvidenceResearchBrokerService.ts',
      execution_entrypoints: ['connected_system_read'],
      exposure: 'runtime',
    })
  })

  it('withholds the legacy Moco card from model advertisement but retains exact runtime dispatch', () => {
    expect(declared).not.toContain('moco.invoice.latest_n')
    expect(
      defaultToolBrokerCapabilityAdapters().some(
        (adapter) => adapter.capability_card.id === 'moco.invoice.latest_n'
      )
    ).toBe(false)
    expect(
      defaultToolBrokerRuntimeAdapters().some(
        (adapter) =>
          adapter.capability_card.id === 'moco.invoice.latest_n' &&
          adapter.capability_card.version === '1.0.0'
      )
    ).toBe(true)
  })
})
