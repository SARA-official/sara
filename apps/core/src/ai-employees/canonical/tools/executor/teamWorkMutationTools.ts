import {
  SHARED_WORK_BLOCKING_REASONS,
  type SharedWorkBlockingReason,
} from '../../../../coordination/shared-work/contracts'
import { coreEngineSharedWorkAuthority } from '../../../../coreengine/sharedWorkDiscoveryPersistencePort'

import { occError, policyDeniedError } from './errors'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

interface SharedWorkMutationRuntimeExtension {
  subprocessId?: string | null
}

interface SharedWorkCandidateSelection {
  task_ref: `task:${string}`
  candidate_updated_at: string
  candidate_assignment_version: number
  candidate_team_config_version: number
}

interface SharedWorkClaimSelection extends SharedWorkCandidateSelection {
  candidate_delegation_id?: string
}

interface SharedWorkReleaseSelection extends SharedWorkCandidateSelection {
  reason_ref: `${string}:${string}`
  preserved_partial_refs: `${string}:${string}`[]
}

function requireExactSharedWorkRuntime(input: CanonicalAgentExecutorInput) {
  const runtime = input.runtime as CanonicalAgentExecutorInput['runtime'] &
    SharedWorkMutationRuntimeExtension
  if (
    !runtime?.sessionId ||
    !runtime.runId ||
    !runtime.stepId ||
    !runtime.toolCallId ||
    typeof runtime.expectedSessionVersion !== 'number' ||
    !runtime.runLeaseOwner ||
    typeof runtime.runLeaseGeneration !== 'number' ||
    !runtime.activeHatId
  ) {
    throw new Error(
      policyDeniedError(
        'Team-work mutation requires the exact server-owned employee, hat, session, run lease, step, and tool-call fence.'
      )
    )
  }
  return runtime as typeof runtime & {
    stepId: string
    toolCallId: string
    expectedSessionVersion: number
    runLeaseOwner: string
    runLeaseGeneration: number
    activeHatId: string
  }
}

function rejection(result: {
  code: string
  message: string
  blockingReasons?: readonly SharedWorkBlockingReason[]
}): never {
  const safeBlockingReasons = (result.blockingReasons ?? []).filter((reason) =>
    SHARED_WORK_BLOCKING_REASONS.includes(reason)
  )
  const reasonDetails =
    safeBlockingReasons.length > 0 ? `; blocking reasons: ${safeBlockingReasons.join(', ')}` : ''
  const failure = `${result.code}: ${result.message}${reasonDetails}`
  if (
    result.code.endsWith('_CONFLICT') ||
    result.code.endsWith('_FENCE_MISMATCH') ||
    result.code.endsWith('_CONTRACT_INVALID') ||
    result.code.endsWith('_IDEMPOTENCY_MISMATCH')
  ) {
    throw new Error(occError(failure))
  }
  throw new Error(policyDeniedError(failure))
}

/** Thin canonical tool adapters over the shared-work transaction authority. */
export async function executeCanonicalAgentTeamWorkMutationTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const toolName = ctx.input.toolName
  if (toolName !== 'team_work_claim' && toolName !== 'team_work_release') return null

  const runtime = requireExactSharedWorkRuntime(ctx.input)
  const payload = ctx.parsed.data as SharedWorkCandidateSelection | SharedWorkReleaseSelection
  const fence = {
    tenantId: ctx.input.tenantId,
    actorEmployeeId: ctx.input.agentId,
    activeHatId: runtime.activeHatId,
    sessionId: runtime.sessionId,
    expectedSessionVersion: runtime.expectedSessionVersion,
    runId: runtime.runId,
    runLeaseOwner: runtime.runLeaseOwner,
    runLeaseGeneration: runtime.runLeaseGeneration,
    stepId: runtime.stepId,
    toolCallId: runtime.toolCallId,
    subprocessId: runtime.subprocessId ?? null,
  }

  if (toolName === 'team_work_claim') {
    const claimPayload = payload as SharedWorkClaimSelection
    const result = await coreEngineSharedWorkAuthority.claim({
      type: 'agent_coordination.work.claim',
      command: {
        ...fence,
        selection: {
          intent: 'agent_coordination.work.claim',
          action: 'work.claim',
          taskRef: claimPayload.task_ref,
          expectedUpdatedAt: claimPayload.candidate_updated_at,
          expectedVersion: claimPayload.candidate_assignment_version,
          expectedTeamConfigVersion: claimPayload.candidate_team_config_version,
          ...(claimPayload.candidate_delegation_id !== undefined
            ? { candidateDelegationId: claimPayload.candidate_delegation_id }
            : {}),
        },
      },
    })
    if (result.status === 'rejected') return rejection(result)
    const delegatedAccept = result.claimKind === 'delegated_accept'
    return JSON.stringify({
      action_log_id: result.actionLogId,
      outcome:
        result.status === 'duplicate'
          ? 'already_claimed'
          : delegatedAccept
            ? 'delegation_accepted'
            : 'claimed',
      claim_kind: result.claimKind,
      ...(delegatedAccept ? { delegation_id: result.delegationId } : {}),
      task_ref: result.taskRef,
      assigned_employee_id: result.assignedEmployeeId,
      canonical_session_id: result.canonicalSessionId,
      idempotency_key: result.idempotencyKey,
      correlation_id: result.correlationId,
    })
  }

  const releasePayload = payload as SharedWorkReleaseSelection
  const result = await coreEngineSharedWorkAuthority.release({
    type: 'agent_coordination.work.release',
    command: {
      ...fence,
      selection: {
        intent: 'agent_coordination.work.release',
        action: 'work.release',
        taskRef: releasePayload.task_ref,
        expectedUpdatedAt: releasePayload.candidate_updated_at,
        expectedVersion: releasePayload.candidate_assignment_version,
        expectedTeamConfigVersion: releasePayload.candidate_team_config_version,
        reasonRef: releasePayload.reason_ref,
        preservedPartialRefs: releasePayload.preserved_partial_refs,
      },
    },
  })
  if (result.status === 'rejected') return rejection(result)
  return JSON.stringify({
    action_log_id: result.actionLogId,
    outcome: result.status === 'duplicate' ? 'already_released' : 'released',
    task_ref: result.taskRef,
    preserved_partial_refs: result.preservedPartialRefs,
    idempotency_key: result.idempotencyKey,
    correlation_id: result.correlationId,
  })
}
