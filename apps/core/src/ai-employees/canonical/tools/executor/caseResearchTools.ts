import { EvidenceDossierService } from '../../../../services/evidence/EvidenceDossierService'
import { EvidenceDossierPresenterService } from '../../../../services/evidence/EvidenceDossierPresenterService'
import { EvidenceDossierSourcePolicyService } from '../../../../services/evidence/EvidenceDossierSourcePolicyService'
import { CaseResearchBrokerService } from '../../../../toolbroker/CaseResearchBrokerService'
import { CapabilityGraphSnapshotService } from '../../../../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import { getToolBrokerCapabilityOwner } from '../../../../toolbroker/governance/CapabilityOwnershipRegistry'
import {
  CASE_RESEARCH_CAPABILITY_ID,
  CASE_RESEARCH_CAPABILITY_VERSION,
} from '../../../../workplanner/CaseResearchPlanBuilder'
import { policyDeniedError } from './errors'
import {
  formatStructuredErrorWithDerivedRecovery,
  isChatThreadTenantVisible,
  MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE,
  notFoundError,
  resultPayloadString,
  type CanonicalAgentExecutorContext,
} from './shared'
import { formatToolBrokerError } from './toolBrokerTools'

const CASE_RESEARCH_TOOL = 'evidence_dossier_create' as const
const CASE_RESEARCH_OWNER_MODULE = 'apps/core/src/toolbroker/CaseResearchBrokerService.ts' as const

interface CaseResearchPayload {
  capability_id: typeof CASE_RESEARCH_CAPABILITY_ID
  capability_version: typeof CASE_RESEARCH_CAPABILITY_VERSION
  goal: string
  title?: string
  start_refs: string[]
  claims: Array<{
    claim_key: string
    claim_type:
      | 'fact'
      | 'timeline_event'
      | 'document_state'
      | 'transmission_state'
      | 'attachment_transmission'
      | 'visual_signature'
      | 'visual_stamp'
    predicate:
      | 'exists'
      | 'occurred'
      | 'sent'
      | 'delivered'
      | 'received'
      | 'read'
      | 'accepted'
      | 'visibly_signed'
      | 'visibly_stamped'
      | 'unsigned_in_inspected_version'
      | 'not_visually_verified'
      | 'other'
    statement: string
    evidence_refs: string[]
    contradiction_refs?: string[]
    independent_confirmation_refs?: string[]
    visual_page_refs?: string[]
  }>
  include_visual_verification?: boolean
  budget_profile?: 'balanced' | 'deep' | 'forensic'
  idempotency_key?: string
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

function invalidCaseResearchExecutionContext(
  message: string,
  safeDetails: Record<string, unknown>
): ToolBrokerError {
  return new ToolBrokerError({
    code: 'INVALID_EXECUTION_CONTEXT',
    message,
    retryable: false,
    safe_details: {
      capability_id: CASE_RESEARCH_CAPABILITY_ID,
      capability_version: CASE_RESEARCH_CAPABILITY_VERSION,
      ...safeDetails,
    },
  })
}

async function assertPinnedCaseResearchCapability(
  ctx: CanonicalAgentExecutorContext,
  payload: CaseResearchPayload
): Promise<void> {
  if (
    payload.capability_id !== CASE_RESEARCH_CAPABILITY_ID ||
    payload.capability_version !== CASE_RESEARCH_CAPABILITY_VERSION
  ) {
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because the invocation does not match its exact capability identity.',
      {
        failed_dimension: 'invocation_capability_identity',
        requested_capability_id: payload.capability_id ?? null,
        requested_capability_version: payload.capability_version ?? null,
      }
    )
  }

  const snapshotId = ctx.input.runtime?.capabilityGraphSnapshotId?.trim()
  if (!snapshotId) {
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because this chat run has no pinned capability graph.',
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
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because its pinned capability graph is unavailable.',
      {
        failed_dimension: 'capability_graph',
        capability_graph_snapshot_id: snapshotId,
      }
    )
  }

  const capability = graph.snapshot?.evidence_dossier_create
  if (
    !capability ||
    capability.id !== CASE_RESEARCH_CAPABILITY_ID ||
    capability.version !== CASE_RESEARCH_CAPABILITY_VERSION ||
    capability.tool !== CASE_RESEARCH_TOOL
  ) {
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because the pinned graph has no exact native capability binding.',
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
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because it is unavailable in the capability graph pinned to this run.',
      {
        failed_dimension: 'graph_availability',
        capability_graph_snapshot_id: graph.reference.id,
        graph_available: false,
        unavailable_reason: capability.unavailable_reason,
      }
    )
  }
  if (capability.rollout?.execution_allowed !== true) {
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because execution is not allowed by the rollout pinned to this run.',
      {
        failed_dimension: 'rollout_execution_allowed',
        capability_graph_snapshot_id: graph.reference.id,
        rollout_execution_allowed: false,
        rollout_stage: capability.rollout?.stage ?? null,
      }
    )
  }

  const owner = getToolBrokerCapabilityOwner(
    CASE_RESEARCH_CAPABILITY_ID,
    CASE_RESEARCH_CAPABILITY_VERSION
  )
  if (!owner) {
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because no native executor binding is registered for the pinned capability.',
      {
        failed_dimension: 'native_executor_binding',
        binding_state: 'missing',
        capability_graph_snapshot_id: graph.reference.id,
      }
    )
  }

  const exactBinding =
    owner.capability_id === CASE_RESEARCH_CAPABILITY_ID &&
    owner.capability_version === CASE_RESEARCH_CAPABILITY_VERSION &&
    owner.owner_module === CASE_RESEARCH_OWNER_MODULE &&
    owner.exposure === 'runtime' &&
    owner.execution_entrypoints.length === 1 &&
    owner.execution_entrypoints[0] === CASE_RESEARCH_TOOL
  if (!exactBinding) {
    throw invalidCaseResearchExecutionContext(
      'Case research was not started because the registered native executor does not match the pinned capability and tool.',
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

export async function executeCanonicalAgentCaseResearchTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName === CASE_RESEARCH_TOOL) {
    const payload = ctx.parsed.data as CaseResearchPayload
    // The research reads the requester's own mailboxes and persists a dossier only they can read,
    // so a run without an acting user is refused before anything is planned or read.
    if (!ctx.input.userId) {
      return policyDeniedError(
        "Case research reads email only from the acting user's own mailboxes, and this run has no acting user; nothing was read."
      )
    }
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
            'TOOL_BROKER_SESSION_REQUIRED: A durable Broker session and canonical Chat identity are required before case research can start.',
          detected: { capability: CASE_RESEARCH_CAPABILITY_ID },
          recovery_code: 'human_notice_required',
          runtime_retryable: false,
          planner_retryable: false,
        })
      }
      // A case-research plan can traverse messages and mirrors beyond its starting reference.
      // Refuse the whole mail-capable path before graph lookup or Broker execution in a thread
      // whose results are visible to every tenant member. Task/chore executions omit Chat keys
      // and retain their separately governed behavior.
      if (await isChatThreadTenantVisible(ctx)) {
        return policyDeniedError(MAIL_ACCESS_DISABLED_IN_TENANT_THREAD_MESSAGE)
      }
      try {
        await assertPinnedCaseResearchCapability(ctx, payload)
      } catch (error) {
        if (error instanceof ToolBrokerError) return resultPayloadString(error.toJSON())
        throw error
      }
    }
    try {
      const result = await new CaseResearchBrokerService(ctx.db as any).research({
        tenantId: ctx.input.tenantId,
        requestedBy: ctx.input.userId,
        agentSessionId: ctx.input.runtime?.sessionId ?? null,
        agentSessionRunId: ctx.input.runtime?.runId ?? null,
        surface: 'chat',
        idempotencyKey: payload.idempotency_key,
        goal: payload.goal,
        title: payload.title,
        start_refs: payload.start_refs,
        claims: payload.claims,
        include_visual_verification: payload.include_visual_verification,
        budget_profile: payload.budget_profile,
        background: true,
        onProgress: async (event) => {
          await ctx.input.progress?.({ progressKey: event.progressKey, label: event.label })
        },
      })
      return resultPayloadString(result)
    } catch (error) {
      // Preserve the Broker's typed model-facing envelope. The generic executor catch deliberately
      // does not infer ToolBrokerError semantics and would otherwise discard replay-unavailability
      // details and the fresh-run instruction.
      if (!(error instanceof ToolBrokerError)) throw error
      return formatToolBrokerError(error)
    }
  }

  if (ctx.input.toolName === 'evidence_dossier_get') {
    const payload = ctx.parsed.data as { dossier_ref: string; view?: 'summary' | 'audit' }
    if (!ctx.input.userId) {
      return policyDeniedError(
        'Evidence dossiers are readable only by the user they were built for, and this run has no acting user; nothing was read.'
      )
    }
    // A dossier built for another member answers exactly like a missing one: it carries evidence
    // from that member's own mailboxes.
    const dossier = await new EvidenceDossierService(ctx.db as any).getByRefForRequester({
      tenant_id: ctx.input.tenantId,
      dossier_ref: payload.dossier_ref,
      requested_by: ctx.input.userId,
      policy: new EvidenceDossierSourcePolicyService(ctx.db as any).policyForTenant(
        ctx.input.tenantId
      ),
    })
    if (!dossier) return notFoundError('Evidence dossier not found.')
    const presenter = new EvidenceDossierPresenterService()
    return resultPayloadString(
      payload.view === 'audit'
        ? presenter.toAuditProjection(dossier)
        : presenter.toChatProjection(dossier)
    )
  }

  return null
}
