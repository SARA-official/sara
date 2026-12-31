import { getAIWorkloadDefinition, persistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import {
  evidenceResearchChildBindingSchema,
  type EvidenceResearchChildBinding,
} from '../../ai-employees/canonical/subprocess/contracts'
import { createProfiledAIService, type AIProvider, type AIService } from '../AIService'

export type EvidenceResearchModelWorkload =
  | 'evidence_research.planning'
  | 'evidence_research.frontier'
  | 'evidence_research.evaluation'
  | 'evidence_research.reduction'
  | 'evidence_research.synthesis'
  | 'evidence_research.review'

export interface EvidenceResearchModelRuntimeInput {
  workload: EvidenceResearchModelWorkload
  tenantId: string
  actorUserId: string | null
  requestId: string
  maximumOutputTokens?: number
  childBinding?: EvidenceResearchChildBinding
}

const SERVICE_PRINCIPAL: Record<EvidenceResearchModelWorkload, string> = {
  'evidence_research.planning': 'evidence-research-planning',
  'evidence_research.frontier': 'evidence-research-frontier',
  'evidence_research.evaluation': 'evidence-research-evaluation',
  'evidence_research.reduction': 'evidence-research-reduction',
  'evidence_research.synthesis': 'evidence-research-synthesis',
  'evidence_research.review': 'evidence-research-review',
}

export interface EvidenceResearchModelRuntimePort {
  create(input: EvidenceResearchModelRuntimeInput): Promise<AIService>
}

export class EvidenceResearchModelRuntime implements EvidenceResearchModelRuntimePort {
  async create(input: EvidenceResearchModelRuntimeInput): Promise<AIService> {
    let childBinding: EvidenceResearchChildBinding | undefined
    if (input.childBinding !== undefined) {
      const parsedBinding = evidenceResearchChildBindingSchema.safeParse(input.childBinding)
      if (!parsedBinding.success) {
        throw new Error('Evidence Research child binding is invalid.')
      }
      childBinding = parsedBinding.data
      if (childBinding.tenant_id !== input.tenantId) {
        throw new Error(
          'Evidence Research child binding tenant does not match the workload tenant.'
        )
      }
    }

    const definition = getAIWorkloadDefinition(input.workload)
    const requestedMaximumOutputTokens =
      input.maximumOutputTokens ?? definition.default_max_tokens ?? undefined
    const maximumOutputTokens = childBinding
      ? Math.min(
          requestedMaximumOutputTokens ?? childBinding.budget_reserved.output_tokens,
          childBinding.budget_reserved.output_tokens
        )
      : requestedMaximumOutputTokens
    if (childBinding && (!maximumOutputTokens || maximumOutputTokens < 0)) {
      throw new Error('Evidence Research child output-token reservation must be positive.')
    }
    const logicalRequestId = childBinding
      ? `dispatch:${childBinding.dispatch_id}:${input.requestId}`
      : input.requestId

    const { execution: runtime, metadata } = await persistentAIWorkloadResolver.resolve({
      workload: input.workload,
      userId: childBinding ? null : input.actorUserId,
      ...(childBinding ? { agentId: childBinding.agent_id } : {}),
      tenantId: input.tenantId,
      maxTokens: maximumOutputTokens,
      requestId: logicalRequestId,
    })
    const resolvedMaximumOutputTokens = runtime.maxTokens ?? maximumOutputTokens
    const finalMaximumOutputTokens = childBinding
      ? Math.min(
          resolvedMaximumOutputTokens ?? childBinding.budget_reserved.output_tokens,
          childBinding.budget_reserved.output_tokens
        )
      : resolvedMaximumOutputTokens
    if (childBinding && (!finalMaximumOutputTokens || finalMaximumOutputTokens < 0)) {
      throw new Error('Evidence Research child output-token reservation must be positive.')
    }

    return createProfiledAIService(
      {
        tenantId: input.tenantId,
        actorUserId: childBinding ? null : input.actorUserId,
        servicePrincipal: childBinding
          ? `agent:${childBinding.agent_id}`
          : SERVICE_PRINCIPAL[input.workload],
        workload: input.workload,
        runtimeKey: input.workload,
        lane: input.workload.replace('.', '-'),
        resolvedProvider: runtime.provider_name,
        credentialId: runtime.credentialId,
        provider: (runtime.provider === 'anthropic' ? 'anthropic' : 'openai') as AIProvider,
        model: runtime.model,
        apiKey: runtime.apiKey,
        baseURL: runtime.baseURL || undefined,
        maxTokens: finalMaximumOutputTokens,
        logicalRequestId,
      },
      {
        profileRuntimeKey: metadata.runtime_key,
        runtimeContext: {
          tenant_id: input.tenantId,
          ...(childBinding
            ? {
                agent_id: childBinding.agent_id,
                run_id: childBinding.child_run_id,
              }
            : { user_id: input.actorUserId ?? undefined }),
          runtime_key: input.workload,
          lane: childBinding ? 'research' : input.workload.replace('.', '-'),
          trace_id: logicalRequestId,
          metadata: {
            request_id: logicalRequestId,
            logical_request_id: childBinding
              ? `dispatch:${childBinding.dispatch_id}`
              : logicalRequestId,
            ...(childBinding
              ? {
                  source_entity_type: 'agent_subprocess_dispatch',
                  source_entity_id: childBinding.dispatch_id,
                  service_principal: `agent:${childBinding.agent_id}`,
                }
              : {}),
          },
        },
      }
    )
  }
}
