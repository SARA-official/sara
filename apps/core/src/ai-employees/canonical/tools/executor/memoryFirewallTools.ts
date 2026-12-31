import { resolveAssetAccess } from './sourceDetailTools'
import { MemoryFirewallService } from '../../../../services/memory/MemoryFirewallService'
import { ObjectIdentityResolverService } from '../../../../services/memory/ObjectIdentityResolverService'
import { ToolBrokerRolloutService } from '../../../../toolbroker/rollout/ToolBrokerRolloutService'
import { isChatThreadTenantVisible, resultPayloadString, type CanonicalAgentExecutorContext } from './shared'

export async function executeCanonicalAgentMemoryFirewallTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const tenantId = ctx.input.tenantId
  const supportedTools = new Set([
    'item_find_by_name',
    'relationship_propose',
    'knowledge_entry_propose',
    'pending_proposals_read',
  ])
  if (!supportedTools.has(ctx.input.toolName)) return null

  await ToolBrokerRolloutService.forTurn(ctx.db as any).assertExecutionAllowed(
    tenantId,
    'memory.firewall',
    '1.0.0'
  )

  if (ctx.input.toolName === 'item_find_by_name') {
    const payload = ctx.parsed.data as {
      object_type: string
      source_provider?: string | null
      source_external_id?: string | null
      structured_signals?: Array<{ key: string; value: string; weight?: number }>
      contextual_candidate_refs?: string[]
      limit?: number
    }
    return resultPayloadString(
      await new ObjectIdentityResolverService(ctx.db as any).resolve({
        tenantId,
        objectType: payload.object_type,
        mailboxAccess: await resolveAssetAccess(ctx),
        sourceProvider: payload.source_provider,
        sourceExternalId: payload.source_external_id,
        structuredSignals: payload.structured_signals,
        contextualCandidateRefs: payload.contextual_candidate_refs,
        limit: payload.limit,
      })
    )
  }

  const firewall = new MemoryFirewallService(ctx.db as any)
  const originThreadId = ctx.input.runtime?.chatThreadId
  if (ctx.input.toolName === 'relationship_propose') {
    const payload = ctx.parsed.data as {
      source_object_ref_id: string
      target_object_ref_id: string
      relation_type: string
      relation_label: string
      evidence_refs: string[]
      confidence_score?: number | null
      conflict_flags?: string[]
      reasoning_summary?: string | null
    }
    return resultPayloadString(
      await firewall.proposeIdentityCandidate({
        tenantId,
        sourceObjectRefId: payload.source_object_ref_id,
        targetObjectRefId: payload.target_object_ref_id,
        relationType: payload.relation_type,
        relationLabel: payload.relation_label,
        resolutionTier: 'contextual_link',
        evidenceRefs: payload.evidence_refs,
        confidenceScore: payload.confidence_score,
        deterministicKey: null,
        conflictFlags: [
          ...new Set(['model_relation_requires_policy_review', ...(payload.conflict_flags ?? [])]),
        ],
        reasoningSummary: payload.reasoning_summary,
        candidateSource: 'tool_lookup',
        ...(originThreadId ? { evidenceMetadata: { origin_thread_id: originThreadId } } : {}),
      })
    )
  }

  if (ctx.input.toolName === 'knowledge_entry_propose') {
    const payload = ctx.parsed.data as {
      object_ref_id: string
      memory_type: string
      memory_text: string
      evidence_refs: string[]
      source_object_ref_ids?: string[]
      confidence_score?: number | null
      contradiction_refs?: string[]
      sensitive_category?:
        | 'health'
        | 'financial'
        | 'legal'
        | 'credential'
        | 'special_category'
        | null
      prompt_injection_suspected?: boolean
      valid_until?: string | null
      decay_after?: string | null
    }
    return resultPayloadString(
      await firewall.proposeMemoryCandidate({
        tenantId,
        objectRefId: payload.object_ref_id,
        memoryType: payload.memory_type,
        memoryText: payload.memory_text,
        evidenceRefs: payload.evidence_refs,
        sourceObjectRefIds: payload.source_object_ref_ids,
        confidenceScore: payload.confidence_score,
        contradictionRefs: payload.contradiction_refs,
        sensitiveCategory: payload.sensitive_category,
        promptInjectionSuspected: payload.prompt_injection_suspected,
        candidateSource: 'tool_lookup',
        ...(originThreadId ? { evidenceMetadata: { origin_thread_id: originThreadId } } : {}),
        validUntil: payload.valid_until ? new Date(payload.valid_until) : null,
        decayAfter: payload.decay_after ? new Date(payload.decay_after) : null,
      })
    )
  }

  if (ctx.input.toolName === 'pending_proposals_read') {
    const payload = ctx.parsed.data as { kind?: 'relation' | 'memory'; limit?: number }
    return resultPayloadString(
      await firewall.listReviewQueue({
        tenantId,
        kind: payload.kind,
        limit: payload.limit,
        audience: 'agent',
        ...(ctx.input.userId ? { userId: ctx.input.userId } : {}),
        ...(await isChatThreadTenantVisible(ctx) ? { sharedChat: true } : {}),
      })
    )
  }
  return null
}
