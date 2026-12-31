import {
  SUBPROCESS_CANCEL_INTENT,
  SUBPROCESS_SPAWN_INTENT,
  type SpawnSubprocessRequest,
} from '../../subprocess'
import { coreEngineSubprocessAuthority } from '../../../../coreengine/subprocessPersistencePorts'
import type { CoreEngineSubprocessCancelResult } from '../../../../coreengine/subprocessAuthority'

import { executionError, policyDeniedError, subprocessScopeCorrectionError } from './errors'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorRuntime } from './shared'

function requireExactSubprocessRuntime(
  runtime: CanonicalAgentExecutorRuntime | undefined,
  toolLabel: string
) {
  if (
    !runtime?.sessionId ||
    !runtime.runId ||
    !runtime.stepId ||
    !runtime.toolCallId ||
    typeof runtime.expectedSessionVersion !== 'number' ||
    !runtime.runLeaseOwner ||
    typeof runtime.runLeaseGeneration !== 'number'
  ) {
    throw new Error(
      executionError(
        `${toolLabel} requires the exact server-owned session, run lease, step, and tool-call fence.`,
        { tool_name: toolLabel },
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
  }
}

/** Thin model-facing adapter. It performs no durable writes and cannot bypass CoreEngine. */
export async function executeCanonicalAgentSubprocessTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName === 'helper_run_cancel') {
    const runtime = requireExactSubprocessRuntime(ctx.input.runtime, 'helper_run_cancel')
    const request = ctx.parsed.data as { subprocess_id: string }
    const result = await requestSubprocessCancellation({
      tenantId: ctx.input.tenantId,
      agentId: ctx.input.agentId,
      runtime,
      subprocessId: request.subprocess_id,
      // Dispatch cancellation versions begin at zero and cancellation itself is terminal. Keep
      // this concurrency fence server-owned rather than asking the model to manufacture it.
      expectedCancellationVersion: 0,
      reasonCode: 'agent_requested',
    })
    if (result.status === 'rejected') {
      throw new Error(policyDeniedError(`${result.code}: ${result.message}`))
    }
    return JSON.stringify({ subprocess: result })
  }

  if (ctx.input.toolName !== 'helper_run_start') return null

  const runtime = requireExactSubprocessRuntime(ctx.input.runtime, 'helper_run_start')
  const result = await coreEngineSubprocessAuthority.execute({
    type: SUBPROCESS_SPAWN_INTENT,
    command: {
      tenantId: ctx.input.tenantId,
      ownerEmployeeId: ctx.input.agentId,
      sessionId: runtime.sessionId,
      expectedSessionVersion: runtime.expectedSessionVersion,
      runId: runtime.runId,
      runLeaseOwner: runtime.runLeaseOwner,
      runLeaseGeneration: runtime.runLeaseGeneration,
      stepId: runtime.stepId,
      toolCallId: runtime.toolCallId,
      request: ctx.parsed.data as SpawnSubprocessRequest,
    },
  })
  if (result.status === 'rejected') {
    if (result.code === 'SUBPROCESS_SCOPE_WIDENING' && result.permittedAuthority) {
      throw new Error(subprocessScopeCorrectionError(result.permittedAuthority))
    }
    throw new Error(policyDeniedError(`${result.code}: ${result.message}`))
  }
  return JSON.stringify({ action_log_id: result.actionLogId, subprocess: result })
}

export interface RequestSubprocessCancellationInput {
  tenantId: string
  /** The owner employee requesting cancellation, fenced to its own parent run below. */
  agentId: string
  runtime: CanonicalAgentExecutorRuntime | undefined
  subprocessId: string
  reasonCode: string
  expectedCancellationVersion: number
}

/** Thin, DB-write-free adapter for the model-selected canonical tool. */
export async function requestSubprocessCancellation(
  input: RequestSubprocessCancellationInput
): Promise<CoreEngineSubprocessCancelResult> {
  const runtime = requireExactSubprocessRuntime(input.runtime, 'helper_run_cancel')
  return coreEngineSubprocessAuthority.executeCancel({
    type: SUBPROCESS_CANCEL_INTENT,
    command: {
      tenantId: input.tenantId,
      ownerEmployeeId: input.agentId,
      sessionId: runtime.sessionId,
      expectedSessionVersion: runtime.expectedSessionVersion,
      runId: runtime.runId,
      runLeaseOwner: runtime.runLeaseOwner,
      runLeaseGeneration: runtime.runLeaseGeneration,
      stepId: runtime.stepId,
      toolCallId: runtime.toolCallId,
      subprocessId: input.subprocessId,
      reasonCode: input.reasonCode,
      expectedCancellationVersion: input.expectedCancellationVersion,
    },
  })
}
