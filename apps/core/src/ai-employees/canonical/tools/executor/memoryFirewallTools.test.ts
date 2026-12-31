import { beforeEach, describe, expect, it, vi } from 'vitest'

import { getDatabase } from '../../../../config/database'

const resolveIdentity = vi.hoisted(() => vi.fn())
const proposeIdentityCandidate = vi.hoisted(() => vi.fn())
const proposeMemoryCandidate = vi.hoisted(() => vi.fn())
const listReviewQueue = vi.hoisted(() => vi.fn())
const assertExecutionAllowed = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    static forTurn() { return new ToolBrokerRolloutService() }
    assertExecutionAllowed = assertExecutionAllowed
  },
}))

vi.mock('../../../../services/memory/ObjectIdentityResolverService', () => ({
  ObjectIdentityResolverService: class ObjectIdentityResolverService {
    resolve = resolveIdentity
  },
}))

vi.mock('../../../../services/memory/MemoryFirewallService', () => ({
  MemoryFirewallService: class MemoryFirewallService {
    proposeIdentityCandidate = proposeIdentityCandidate
    proposeMemoryCandidate = proposeMemoryCandidate
    listReviewQueue = listReviewQueue
  },
}))

import { executeCanonicalAgentTool } from './index'

const tenantId = '11111111-1111-4111-8111-111111111111'
const agentId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const sourceRefId = '22222222-2222-4222-8222-222222222222'
const targetRefId = '33333333-3333-4333-8333-333333333333'
const db = getDatabase()

describe('Canonical agent runtime Memory Firewall tools', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    assertExecutionAllowed.mockResolvedValue({ execution_allowed: true })
    resolveIdentity.mockResolvedValue({
      schema: 'sara.object-identity-resolution.v1',
      matches: [],
      ambiguous: false,
    })
    proposeIdentityCandidate.mockResolvedValue({
      candidate: { id: 'relation-candidate-1' },
      decision: { disposition: 'review', auto_accept: false },
    })
    proposeMemoryCandidate.mockResolvedValue({
      candidate: { id: 'memory-candidate-1', candidate_status: 'pending' },
      decision: { disposition: 'review', promotion_allowed: false },
    })
    listReviewQueue.mockResolvedValue({
      schema: 'sara.memory-firewall-review-queue.v1',
      relations: [],
      memories: [],
      total: 0,
    })
  })

  it('resolves identity without creating canonical state', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'item_find_by_name',
        payload: {
          object_type: 'contact',
          source_provider: 'pipedrive',
          source_external_id: '42',
        },
      },
      db
    )

    expect(resolveIdentity).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, objectType: 'contact', sourceExternalId: '42' })
    )
    expect(assertExecutionAllowed).toHaveBeenCalledWith(tenantId, 'memory.firewall', '1.0.0')
    expect(JSON.parse(raw)).toMatchObject({
      schema: 'sara.object-identity-resolution.v1',
      ambiguous: false,
    })
  })

  it('blocks stale direct calls before invoking a Memory Firewall owner', async () => {
    assertExecutionAllowed.mockRejectedValueOnce(new Error('Capability is disabled.'))

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'item_find_by_name',
        payload: { object_type: 'contact' },
      },
      db
    )

    expect(resolveIdentity).not.toHaveBeenCalled()
    expect(JSON.parse(raw)).toMatchObject({
      error_code: 'EXECUTION_ERROR',
      message: 'Capability is disabled.',
    })
  })

  it('creates relation and memory candidates through the firewall owner only', async () => {
    await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'relationship_propose',
        payload: {
          source_object_ref_id: sourceRefId,
          target_object_ref_id: targetRefId,
          relation_type: 'works_for',
          relation_label: 'Works for',
          evidence_refs: [`object_ref:${sourceRefId}`, `object_ref:${targetRefId}`],
        },
      },
      db
    )
    await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'knowledge_entry_propose',
        payload: {
          object_ref_id: sourceRefId,
          memory_type: 'working_context',
          memory_text: 'The contact owns the proposal review.',
          evidence_refs: [`object_ref:${sourceRefId}`],
        },
      },
      db
    )

    expect(proposeIdentityCandidate).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId,
        candidateSource: 'tool_lookup',
        resolutionTier: 'contextual_link',
        deterministicKey: null,
        conflictFlags: expect.arrayContaining(['model_relation_requires_policy_review']),
      })
    )
    expect(proposeMemoryCandidate).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId, candidateSource: 'tool_lookup' })
    )
  })

  it('rejects deterministic relation authority before invoking the firewall owner', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'relationship_propose',
        payload: {
          source_object_ref_id: sourceRefId,
          target_object_ref_id: targetRefId,
          relation_type: 'works_for',
          relation_label: 'Works for',
          resolution_tier: 'deterministic',
          deterministic_key: 'caller-asserted-key',
          evidence_refs: [`object_ref:${sourceRefId}`, `object_ref:${targetRefId}`],
        },
      },
      db
    )

    expect(JSON.parse(raw)).toMatchObject({ error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(proposeIdentityCandidate).not.toHaveBeenCalled()
  })

  it('requests an agent-redacted review projection and exposes no promotion action', async () => {
    await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'pending_proposals_read',
        payload: { kind: 'memory', limit: 10 },
      },
      db
    )

    expect(listReviewQueue).toHaveBeenCalledWith({
      tenantId,
      kind: 'memory',
      limit: 10,
      audience: 'agent',
    })
  })
})
