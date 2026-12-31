import { COREENGINE_MAILBOX_SEND_INTENT } from '../../../../coreengine/mailboxAuthority'
import { coreEngineMailboxAuthority } from '../../../../coreengine/mailboxPersistencePorts'
import type { TeamMessageSendRequest } from '../../../../coordination/mailbox'

import { executionError, policyDeniedError } from './errors'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

interface MailboxRuntimeExtension {
  subprocessId?: string | null
}

function requireExactMailboxRuntime(input: CanonicalAgentExecutorInput) {
  const runtime = input.runtime as CanonicalAgentExecutorInput['runtime'] & MailboxRuntimeExtension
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
        'team_message_send requires the exact server-owned employee, hat, session, run lease, step, and tool-call fence.',
        { tool_name: 'team_message_send' },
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

/** Thin model-facing adapter. It normalizes one intent and performs zero durable writes. */
export async function executeCanonicalAgentTeamMessageTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  if (ctx.input.toolName !== 'team_message_send') return null

  const runtime = requireExactMailboxRuntime(ctx.input)
  const result = await coreEngineMailboxAuthority.execute({
    type: COREENGINE_MAILBOX_SEND_INTENT,
    command: {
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
      request: ctx.parsed.data as TeamMessageSendRequest,
    },
  })
  if (result.status === 'rejected') {
    throw new Error(policyDeniedError(`${result.code}: ${result.message}`))
  }
  return JSON.stringify({ action_log_id: result.actionLogId, mailbox_message: result })
}
