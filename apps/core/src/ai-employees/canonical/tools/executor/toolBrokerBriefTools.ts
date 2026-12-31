import { ToolBrokerBriefBrokerService } from '../../../../toolbroker/ToolBrokerBriefBrokerService'
import { CapabilityGraphSnapshotService } from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { getToolBrokerCapabilityOwner } from '../../../../toolbroker/governance/CapabilityOwnershipRegistry'
import { ToolBrokerSessionService } from '../../../../toolbroker/ToolBrokerSessionService'
import {
  TOOL_BROKER_BRIEF_CAPABILITY_ID,
  TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
  type ToolBrokerBriefPlanInput,
  type ToolBrokerBriefSourceRequest,
} from '../../../../workplanner/ToolBrokerBriefPlanBuilder'
import { policyDeniedError } from './errors'
import { isSaraProviderEmailReadIntent } from './toolBrokerTools'
import {
  formatStructuredErrorWithDerivedRecovery,
  isChatThreadTenantVisible,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE,
  resultPayloadString,
  type CanonicalAgentExecutorContext,
} from './shared'

interface ToolBrokerBriefPayload extends ToolBrokerBriefPlanInput {
  idempotency_key?: string
}

const TOOL_BROKER_BRIEF_TOOL = 'source_summary_create' as const
const TOOL_BROKER_BRIEF_OWNER_MODULE =
  'apps/core/src/toolbroker/ToolBrokerBriefBrokerService.ts' as const

function invalidBriefExecutionContext(
  message: string,
  safeDetails: Record<string, unknown>
): ToolBrokerError {
  return new ToolBrokerError({
    code: 'INVALID_EXECUTION_CONTEXT',
    message,
    retryable: false,
    safe_details: {
      capability_id: TOOL_BROKER_BRIEF_CAPABILITY_ID,
      capability_version: TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
      ...safeDetails,
    },
  })
}

async function assertPinnedBriefCapability(ctx: CanonicalAgentExecutorContext): Promise<void> {
  const snapshotId = ctx.input.runtime?.capabilityGraphSnapshotId?.trim()
  if (!snapshotId) {
    throw invalidBriefExecutionContext(
      'The multi-source brief was not started because this chat run has no pinned capability graph.',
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
  if (!graph || graph.reference.id !== snapshotId) {
    throw invalidBriefExecutionContext(
      'The multi-source brief was not started because its pinned capability graph is unavailable.',
      {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: snapshotId,
      }
    )
  }

  const capability = graph.snapshot.source_summary_create
  if (
    !capability ||
    capability.id !== TOOL_BROKER_BRIEF_CAPABILITY_ID ||
    capability.version !== TOOL_BROKER_BRIEF_CAPABILITY_VERSION ||
    capability.tool !== TOOL_BROKER_BRIEF_TOOL
  ) {
    throw invalidBriefExecutionContext(
      'The multi-source brief was not started because the pinned graph has no exact brief capability binding.',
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
    throw invalidBriefExecutionContext(
      'The multi-source brief was not started because it is unavailable in the capability graph pinned to this run.',
      {
        failed_dimension: 'graph_availability',
        capability_graph_snapshot_id: graph.reference.id,
        graph_available: false,
        unavailable_reason: capability.unavailable_reason,
      }
    )
  }
  if (capability.rollout.execution_allowed !== true) {
    throw invalidBriefExecutionContext(
      'The multi-source brief was not started because execution is not allowed by the rollout pinned to this run.',
      {
        failed_dimension: 'rollout_execution_allowed',
        capability_graph_snapshot_id: graph.reference.id,
        rollout_execution_allowed: false,
        rollout_stage: capability.rollout.stage,
      }
    )
  }

  const owner = getToolBrokerCapabilityOwner(
    TOOL_BROKER_BRIEF_CAPABILITY_ID,
    TOOL_BROKER_BRIEF_CAPABILITY_VERSION
  )
  if (!owner) {
    throw invalidBriefExecutionContext(
      'The multi-source brief was not started because no native executor binding is registered for the pinned capability.',
      {
        failed_dimension: 'native_executor_binding',
        binding_state: 'missing',
        capability_graph_snapshot_id: graph.reference.id,
      }
    )
  }

  const exactBinding =
    owner.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID &&
    owner.capability_version === TOOL_BROKER_BRIEF_CAPABILITY_VERSION &&
    owner.owner_module === TOOL_BROKER_BRIEF_OWNER_MODULE &&
    owner.exposure === 'runtime' &&
    owner.execution_entrypoints.includes(TOOL_BROKER_BRIEF_TOOL)
  if (!exactBinding) {
    throw invalidBriefExecutionContext(
      'The multi-source brief was not started because the registered native executor does not match the pinned capability and tool.',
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

export async function executeCanonicalAgentToolBrokerBriefTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== TOOL_BROKER_BRIEF_TOOL) return null

  const payload = ctx.parsed.data as ToolBrokerBriefPayload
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
        'TOOL_BROKER_SESSION_REQUIRED: A durable Broker session and canonical Chat identity are required before a multi-source brief can start.',
      detected: { capability: 'tool_broker.brief' },
      recovery_code: 'human_notice_required',
      runtime_retryable: false,
      planner_retryable: false,
    })
  }
  const requestsMailSource = (payload.sources ?? []).some((source) => {
    if (source.kind === 'email_retrieval') return true
    if (source.kind === 'semantic_connector_read') {
      return isSaraProviderEmailReadIntent(source.semantic_intent)
    }
    return false
  })
  if (requestsMailSource && (await isChatThreadTenantVisible(ctx))) {
    return policyDeniedError(MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE)
  }
  try {
    await assertPinnedBriefCapability(ctx)
  } catch (error) {
    if (error instanceof ToolBrokerError) return resultPayloadString(error.toJSON())
    throw error
  }
  const result = await new ToolBrokerBriefBrokerService(ctx.db as any).brief({
    tenantId: ctx.input.tenantId,
    requestedBy: ctx.input.userId ?? null,
    agentSessionId: ctx.input.runtime?.sessionId ?? null,
    agentSessionRunId: ctx.input.runtime?.runId ?? null,
    surface: 'chat',
    idempotencyKey: payload.idempotency_key,
    subject: payload.subject,
    sources: payload.sources as ToolBrokerBriefSourceRequest[],
    budget_profile: payload.budget_profile,
    result_mode: payload.result_mode,
    background: true,
    onProgress: async (event) => {
      await ctx.input.progress?.({ progressKey: event.progressKey, label: event.label })
    },
  })
  const sessions = new ToolBrokerSessionService(ctx.db as any)
  await sessions.markBrokerRunActive({
    tenantId: ctx.input.tenantId,
    sessionId: runtime.toolBrokerSessionId,
    brokerRunId: result.broker_run_id,
    agentSessionRunId: runtime.runId,
  })
  await sessions.attachBrokerRun({
    tenantId: ctx.input.tenantId,
    sessionId: runtime.toolBrokerSessionId,
    brokerRunId: result.broker_run_id,
    agentSessionRunId: runtime.runId,
    summary: {
      capability_id: 'toolbroker.brief',
      status: result.status,
    },
    sourceRefs: [
      {
        kind: 'chat_message',
        entity_type: 'chat_message',
        entity_id: runtime.sourceMessageId,
      },
    ],
    capabilityRefs: [{ id: 'toolbroker.brief', version: '1.0.0' }],
    statePatch: { workplanner_run_id: result.workplanner_run_id },
    eventType: 'broker.read.attached',
  })
  return resultPayloadString({
    ...result,
    tool_broker_session_id: runtime.toolBrokerSessionId,
  })
}
