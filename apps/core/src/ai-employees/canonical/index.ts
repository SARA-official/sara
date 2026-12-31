// Single runtime entry. The coordinator owns rounds. The worker owns routing.
import { withProviderBudgetSource } from '../../ai-runtime/usage/budget/ProviderBudgetSourceContext'
import { getDatabase } from '../../config/database'
import { resolveChatRunHat } from '../../services/hat-context'
import { findStartRefusal } from '../../services/work/orderStart'
import { runsNotAvailable } from '../../services/work/runsNotAvailable'
import { leaveRunsNotAvailableNote } from './runsNotAvailableNote'
import { runCanonicalTurn } from './runtime/coordinator'
import { resolveSourceRuntime } from './runtime/loopLifecycle'
import {
  getCanonicalAgentSourceAdapter,
  canonicalAgentSourceAdapters,
  canonicalAgentChatAdapter,
  canonicalAgentChoreAdapter,
} from './sources'
import { canonicalAgentTaskAdapter } from './sources/task/adapter'
import type { AgentLoopRunResult, AgentLoopStrategy } from '../types'

export const canonicalAgentLoopStrategy: AgentLoopStrategy = {
  id: 'canonical',
  label: 'Canonical agent runtime',
  description: 'Canonical native-tool agent loop.',
  async execute(input): Promise<AgentLoopRunResult> {
    // The one place every start passes: queue, heartbeat, manual run, operator, chat, routine, chore.
    // An employee of an external harness (Astra, Claude ...) is never run by SARA, whatever the
    // source, and an order that may not start yet does not start. Decided per employee and per
    // order before any session or run row is written; it is not a general health check, so it cannot
    // stop SARA's own employees as a whole. It returns instead of throwing, so no queue retries it.
    const refusedTaskId = input.taskId ?? (input.sourceEntityType === 'task' ? (input.sourceEntityId ?? null) : null)
    const refusal = await findStartRefusal(getDatabase(), {
      tenantId: input.tenantId,
      agentId: input.agentId,
      taskId: refusedTaskId,
      ...(runsNotAvailable() && resolveSourceRuntime(input).sourceType === 'chat' ? { chat: true } : {}),
    })
    if (refusal) {
      if (refusal === 'runs_not_available' && refusedTaskId) {
        await leaveRunsNotAvailableNote(getDatabase(), {
          tenantId: input.tenantId, taskId: refusedTaskId, agentId: input.agentId,
        })
      }
      console.info('[agent-loop] Run not started ' + JSON.stringify({
        tenant_id: input.tenantId, agent_id: input.agentId, task_id: input.taskId ?? null,
        source: input.source, trigger: input.reason, reason: refusal,
      }))
      return {
        sessionId: input.agentSessionId ?? '', runId: '', versionId: input.versionId,
        // A routine must not count as done when nobody worked on it.
        status: input.routineText || input.sourceType === 'chore' ? 'failed' : 'completed',
        actionLogId: null, notStarted: refusal,
      }
    }
    const source = resolveSourceRuntime(input)
    const chatHat = source.sourceType === 'chat'
      ? await resolveChatRunHat(getDatabase(), input.tenantId, input.chatThreadId ?? source.sourceEntityId)
      : null
    const runtimeInput = chatHat ? { ...input, hatId: chatHat.hatId } : input
    let completedRunId: string | undefined
    try {
      const result = await withProviderBudgetSource(
        { tenantId: input.tenantId, messageId: input.chatSourceMessageId },
        () => runCanonicalTurn(runtimeInput)
      )
      completedRunId = result.runId
      if (chatHat && result.runId) {
        console.info('[chat-hat] Resolved chat run hat ' + JSON.stringify({
          tenant_id: input.tenantId, run_id: result.runId,
          branch: chatHat.source, hat_id: chatHat.hatId,
        }))
      }
      return result
    } finally {
      // A Company Setup run ("Einlesen") has no watcher: after each Task run, tell the person who
      // started it when the run became terminal. Never changes or fails the run itself.
      const taskId =
        input.taskId ?? (input.sourceType === 'task' ? (input.sourceEntityId ?? null) : null)
      if (taskId) {
        try {
          const { companySetupService } = await import('../../services/CompanySetupService')
          await companySetupService.notifyIfTerminalAfterAgentRun(input.tenantId, taskId, {
            recheckAfterGrace: true, sourceRunId: completedRunId,
          })
        } catch (error) {
          console.warn('[company-setup] terminal notification failed', {
            task_id: taskId,
            message: error instanceof Error ? error.message : String(error),
          })
        }
      }
    }
  },
}

export { canonicalAgentTaskAdapter }
export {
  canonicalAgentChatAdapter,
  canonicalAgentChoreAdapter,
  getCanonicalAgentSourceAdapter,
  canonicalAgentSourceAdapters,
}
