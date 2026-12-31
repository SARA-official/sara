import { describe, expect, it } from 'vitest'

import { getToolBrokerCapabilityOwner } from '../governance/CapabilityOwnershipRegistry'
import { TOOL_BROKER_CORE_CAPABILITY_IDS } from './CapabilityGraphSnapshotService'

describe('email door sequencing', () => {
  it('pins workspace.read as the only canonical mail door', () => {
    expect(getToolBrokerCapabilityOwner('workspace.read', '2.0.0')).toMatchObject({
      governance: 'rollout_gated',
      authorization: 'governed_rollout',
    })
    expect(TOOL_BROKER_CORE_CAPABILITY_IDS).toContain('workspace.read')
    expect(TOOL_BROKER_CORE_CAPABILITY_IDS).not.toContain('sara.email.retrieval')
    expect(getToolBrokerCapabilityOwner('sara.email.retrieval', '1.0.0')).toBeNull()
  })
})
