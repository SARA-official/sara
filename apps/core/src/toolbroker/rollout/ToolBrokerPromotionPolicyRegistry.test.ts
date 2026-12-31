import { describe, expect, it } from 'vitest'

import {
  TOOL_BROKER_PROMOTION_POLICY_REGISTRY_HASH,
  assertToolBrokerPromotionPolicyIdentity,
  getToolBrokerPromotionPolicy,
  listToolBrokerPromotionPolicies,
} from './ToolBrokerPromotionPolicyRegistry'

describe('ToolBrokerPromotionPolicyRegistry', () => {
  it('provides frozen exact-version policies with immutable identities', () => {
    const policy = getToolBrokerPromotionPolicy('moco.invoice.latest_n', '1.0.0')

    expect(policy.identity.policy_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(TOOL_BROKER_PROMOTION_POLICY_REGISTRY_HASH).toMatch(/^[a-f0-9]{64}$/)
    expect(Object.isFrozen(policy)).toBe(true)
    expect(Object.isFrozen(policy.thresholds.queue_slo)).toBe(true)
    expect(policy.required_window_count).toBe(2)
    expect(policy.human_review.required_for_ambiguous_diffs).toBe(true)
  })

  it('fails closed for unknown capabilities and operator-supplied policy identities', () => {
    expect(() => getToolBrokerPromotionPolicy('unknown.capability', '1.0.0')).toThrow(
      /no prelocked/i
    )

    const policy = getToolBrokerPromotionPolicy('moco.invoice.latest_n', '1.0.0')
    expect(() =>
      assertToolBrokerPromotionPolicyIdentity('moco.invoice.latest_n', '1.0.0', {
        ...policy.identity,
        policy_hash: '0'.repeat(64),
      })
    ).toThrow(/does not match/i)
  })

  it('keeps policies capability-local even when versions share thresholds', () => {
    const policies = listToolBrokerPromotionPolicies()
    const identities = policies.map((entry) => entry.identity.policy_hash)
    expect(new Set(identities).size).toBe(identities.length)
    expect(policies.map((entry) => `${entry.capability.id}@${entry.capability.version}`)).toEqual(
      expect.arrayContaining([
        'moco.invoice.latest_n@1.0.0',
        'moco.invoice.semantic@2.0.0',
        'dolibarr.invoice.semantic@1.0.0',
        'dolibarr.customer.semantic@1.0.0',
        'pipedrive.interaction.semantic@1.0.0',
        'pipedrive.contact.semantic@1.0.0',
        'opportunity.research@1.0.0',
        'sara.email_intelligence.signals@1.0.0',
        'sara.source_chain.trace@1.0.0',
        'case.research@1.0.0',
        'toolbroker.brief@1.0.0',
      ])
    )
    expect(
      getToolBrokerPromotionPolicy('moco.invoice.latest_n', '1.0.0').identity.policy_hash
    ).not.toBe(getToolBrokerPromotionPolicy('moco.invoice.semantic', '2.0.0').identity.policy_hash)
  })
})
