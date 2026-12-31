import { coreEngineSharedWorkAuthority } from '../../../../coreengine/sharedWorkDiscoveryPersistencePort'

import { policyDeniedError, executionError } from './errors'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

interface SharedWorkDiscoverRuntimeExtension {
  subprocessId?: string | null
}

function requireExactSharedWorkRuntime(input: CanonicalAgentExecutorInput) {
  const runtime = input.runtime as CanonicalAgentExecutorInput['runtime'] &
    SharedWorkDiscoverRuntimeExtension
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
      executionError(
        'team_work_discover requires the exact server-owned employee, hat, session, run lease, step, and tool-call fence.',
        { tool_name: 'team_work_discover' },
        undefined,
        { runtimeRetryable: false, plannerRetryable: false }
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

/** Thin model-facing adapter over `CoreEngineSharedWorkAuthority.discover`. Read-only. */
export async function executeCanonicalAgentTeamWorkDiscoverTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'team_work_discover') return null

  const runtime = requireExactSharedWorkRuntime(ctx.input)
  const payload = ctx.parsed.data as { limit?: number }

  const result = await coreEngineSharedWorkAuthority.discover({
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
    limit: payload.limit ?? 10,
  })

  if (result.status === 'rejected') {
    throw new Error(policyDeniedError(`${result.code}: ${result.message}`))
  }
  return JSON.stringify({
    team_work_candidates: result.candidates,
    evaluated_team_config_version: result.evaluatedTeamConfigVersion,
    team_config: {
      id: result.teamConfig.id,
      version: result.teamConfig.version,
      hash: result.teamConfig.hash,
    },
    capacity: {
      available: result.capacity.available,
      active_work_count: result.capacity.activeWorkCount,
      maximum_active_work: result.capacity.maximumActiveWork,
    },
  })
}
