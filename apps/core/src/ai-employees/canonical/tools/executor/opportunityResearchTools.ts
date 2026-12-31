import {
  OPPORTUNITY_RESEARCH_CAPABILITY_ID,
  OPPORTUNITY_RESEARCH_CAPABILITY_VERSION,
  OpportunityResearchBrokerService,
} from '../../../../toolbroker/OpportunityResearchBrokerService'
import { CapabilityGraphSnapshotService } from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { getToolBrokerCapabilityOwner } from '../../../../toolbroker/governance/CapabilityOwnershipRegistry'
import { policyDeniedError } from './errors'
import {
  formatStructuredErrorWithDerivedRecovery,
  isChatThreadTenantVisible,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE,
  resultPayloadString,
  type CanonicalAgentExecutorContext,
} from './shared'

const OPPORTUNITY_RESEARCH_TOOL = 'opportunity_research' as const
const OPPORTUNITY_RESEARCH_OWNER_MODULE =
  'apps/core/src/toolbroker/OpportunityResearchBrokerService.ts' as const

interface OpportunityResearchPayload {
  capability_id: typeof OPPORTUNITY_RESEARCH_CAPABILITY_ID
  capability_version: typeof OPPORTUNITY_RESEARCH_CAPABILITY_VERSION
  profile?: 'missed_unanswered_inbound_requests'
  research_goal?: string
  budget_profile?: 'fast' | 'balanced' | 'deep'
  resume_offset?: number
  query_terms?: string[]
  date_range?: { from?: string; to?: string }
  mailbox_roles?: Array<'business' | 'private' | 'billing' | 'shared_alias' | 'unclassified'>
  candidate_limit?: number
  limit?: number
}

/**
 * `loop.ts` adds these Chat-only runtime keys as one object, including nullable values. Task and
 * chore runtimes omit the keys. Own-property checks therefore keep a partially populated Chat
 * runtime on the fail-closed path instead of mistaking it for a separately governed surface.
 */
function isCanonicalChatExecution(ctx: CanonicalAgentExecutorContext): boolean {
  const runtime = ctx.input.runtime
  return Boolean(
    runtime &&
    (Object.prototype.hasOwnProperty.call(runtime, 'chatThreadId') ||
      Object.prototype.hasOwnProperty.call(runtime, 'chatTurnId') ||
      Object.prototype.hasOwnProperty.call(runtime, 'sourceMessageId') ||
      Object.prototype.hasOwnProperty.call(runtime, 'capabilityGraphSnapshotId'))
  )
}

function invalidOpportunityExecutionContext(
  message: string,
  safeDetails: Record<string, unknown>
): ToolBrokerError {
  return new ToolBrokerError({
    code: 'INVALID_EXECUTION_CONTEXT',
    message,
    retryable: false,
    safe_details: {
      capability_id: OPPORTUNITY_RESEARCH_CAPABILITY_ID,
      capability_version: OPPORTUNITY_RESEARCH_CAPABILITY_VERSION,
      ...safeDetails,
    },
  })
}

async function assertPinnedOpportunityCapability(
  ctx: CanonicalAgentExecutorContext,
  payload: OpportunityResearchPayload
): Promise<void> {
  if (
    payload.capability_id !== OPPORTUNITY_RESEARCH_CAPABILITY_ID ||
    payload.capability_version !== OPPORTUNITY_RESEARCH_CAPABILITY_VERSION
  ) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because the invocation does not match its exact capability identity.',
      {
        failed_dimension: 'invocation_capability_identity',
        requested_capability_id: payload.capability_id ?? null,
        requested_capability_version: payload.capability_version ?? null,
      }
    )
  }

  const snapshotId = ctx.input.runtime?.capabilityGraphSnapshotId?.trim()
  if (!snapshotId) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because this chat run has no pinned capability graph.',
      {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: null,
      }
    )
  }

  let graph: Awaited<ReturnType<CapabilityGraphSnapshotService['getSnapshotById']>> = null
  try {
    graph = await new CapabilityGraphSnapshotService(ctx.db as any).getSnapshotById(
      ctx.input.tenantId,
      snapshotId
    )
  } catch {
    graph = null
  }
  if (!graph || graph.reference?.id !== snapshotId) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because its pinned capability graph is unavailable.',
      {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: snapshotId,
      }
    )
  }

  const capability = graph.snapshot?.opportunity_research
  if (
    !capability ||
    capability.id !== OPPORTUNITY_RESEARCH_CAPABILITY_ID ||
    capability.version !== OPPORTUNITY_RESEARCH_CAPABILITY_VERSION ||
    capability.tool !== OPPORTUNITY_RESEARCH_TOOL
  ) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because the pinned graph has no exact native capability binding.',
      {
        failed_dimension: 'native_executor_binding',
        binding_state: 'mismatched',
        capability_graph_snapshot_id: graph.reference.id,
        pinned_capability_id: capability?.id ?? null,
        pinned_capability_version: capability?.version ?? null,
        pinned_tool: capability?.tool ?? null,
      }
    )
  }
  if (capability.available !== true) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because it is unavailable in the capability graph pinned to this run.',
      {
        failed_dimension: 'graph_availability',
        capability_graph_snapshot_id: graph.reference.id,
        graph_available: false,
        unavailable_reason: capability.unavailable_reason,
      }
    )
  }
  if (capability.rollout?.execution_allowed !== true) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because execution is not allowed by the rollout pinned to this run.',
      {
        failed_dimension: 'rollout_execution_allowed',
        capability_graph_snapshot_id: graph.reference.id,
        rollout_execution_allowed: false,
        rollout_stage: capability.rollout?.stage ?? null,
      }
    )
  }

  const owner = getToolBrokerCapabilityOwner(
    OPPORTUNITY_RESEARCH_CAPABILITY_ID,
    OPPORTUNITY_RESEARCH_CAPABILITY_VERSION
  )
  if (!owner) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because no native executor binding is registered for the pinned capability.',
      {
        failed_dimension: 'native_executor_binding',
        binding_state: 'missing',
        capability_graph_snapshot_id: graph.reference.id,
      }
    )
  }

  const exactBinding =
    owner.capability_id === OPPORTUNITY_RESEARCH_CAPABILITY_ID &&
    owner.capability_version === OPPORTUNITY_RESEARCH_CAPABILITY_VERSION &&
    owner.owner_module === OPPORTUNITY_RESEARCH_OWNER_MODULE &&
    owner.exposure === 'runtime' &&
    owner.execution_entrypoints.length === 1 &&
    owner.execution_entrypoints[0] === OPPORTUNITY_RESEARCH_TOOL
  if (!exactBinding) {
    throw invalidOpportunityExecutionContext(
      'Opportunity research was not started because the registered native executor does not match the pinned capability and tool.',
      {
        failed_dimension: 'native_executor_binding',
        binding_state: 'mismatched',
        capability_graph_snapshot_id: graph.reference.id,
        registered_capability_id: owner.capability_id,
        registered_capability_version: owner.capability_version,
        registered_owner_module: owner.owner_module,
        registered_entrypoints: owner.execution_entrypoints,
        registered_exposure: owner.exposure,
      }
    )
  }
}

export async function executeCanonicalAgentOpportunityResearchTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== OPPORTUNITY_RESEARCH_TOOL) return null
  // The research reads the requester's own mailboxes, on every surface it is registered for.
  if (!ctx.input.userId) return policyDeniedError('Opportunity research requires user scope.')

  const payload = ctx.parsed.data as OpportunityResearchPayload
  if (isCanonicalChatExecution(ctx)) {
    const runtime = ctx.input.runtime
    if (
      !runtime?.toolBrokerSessionId ||
      !runtime.sessionId ||
      !runtime.runId ||
      !runtime.chatThreadId ||
      !runtime.chatTurnId ||
      !runtime.sourceMessageId
    ) {
      return formatStructuredErrorWithDerivedRecovery({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message:
          'TOOL_BROKER_SESSION_REQUIRED: A durable Broker session and canonical Chat identity are required before opportunity research can start.',
        detected: { capability: OPPORTUNITY_RESEARCH_CAPABILITY_ID },
        recovery_code: 'human_notice_required',
        runtime_retryable: false,
        planner_retryable: false,
      })
    }
    // Opportunity research always reads mail (its one profile scans inbound requests), so every
    // chat-scope call is a mail read and is refused, before any mail SQL, in a tenant-visible
    // thread. Task/chore execution never reaches this branch.
    if (await isChatThreadTenantVisible(ctx)) {
      return policyDeniedError(MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE)
    }
    try {
      await assertPinnedOpportunityCapability(ctx, payload)
    } catch (error) {
      if (error instanceof ToolBrokerError) return resultPayloadString(error.toJSON())
      throw error
    }
  }

  const result = await new OpportunityResearchBrokerService(ctx.db as any).research({
    tenantId: ctx.input.tenantId,
    requestedBy: ctx.input.userId ?? null,
    agentSessionId: ctx.input.runtime?.sessionId ?? null,
    agentSessionRunId: ctx.input.runtime?.runId ?? null,
    surface: 'chat',
    profile: payload.profile,
    researchGoal: payload.research_goal,
    budgetProfile: payload.budget_profile,
    startOffset: payload.resume_offset,
    queryTerms: payload.query_terms,
    dateRange: payload.date_range,
    mailboxRoles: payload.mailbox_roles,
    candidateLimit: payload.candidate_limit,
    resultLimit: payload.limit,
    onProgress: async (event) => {
      await ctx.input.progress?.({ progressKey: event.progressKey, label: event.label })
    },
  })

  return resultPayloadString(result)
}
