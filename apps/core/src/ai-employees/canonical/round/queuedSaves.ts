// The answer goes first, then what it leaves to remember is saved, in the same run and under the same lease (owner
// decisions of 11.12. and 15.12.2026). Only the stored receipt says that something was saved.
import { createHash } from 'node:crypto'
import type { NativeToolCall, NativeToolTurnResult } from '../../../ai-runtime/messages/chatTurnTypes'
import { getDatabase } from '../../../config/database'
import { createChatMemoryQueue } from '../runtime/chatToolWave'
import { appendStepRecord } from '../runtime/stepRecovery'
import { knowledgeRememberExecutionSchema } from '../tools/schemas'
import type { ActiveChat, ChatBroker } from './broker'
import { executeOperation, type QueuedSavePhase } from './operations'

type Save = { ruleVersion: number; id: string; name: string; payload: Record<string, unknown>; wire: NativeToolCall; served: NativeToolTurnResult['servedRuntime'] }

export function createQueuedSaves(active: ActiveChat, broker: ChatBroker, ruleVersion: () => number) {
  const queue = createChatMemoryQueue<Save>()

  /** Corrections and withdrawals can change the answer. They and malformed calls run immediately. */
  async function select(calls: readonly NativeToolCall[], served: Save['served']): Promise<Save[]> {
    const saves: Save[] = []
    for (const wire of calls) {
      if ((wire.name === 'execute' ? wire.arguments.operation : wire.name) !== 'knowledge_remember') continue
      const call = await broker.admit(wire)
      if (!call.validationError && call.name === 'knowledge_remember' && knowledgeRememberExecutionSchema.safeParse(call.arguments).success)
        saves.push({ ruleVersion: ruleVersion(), id: wire.id, name: call.name, payload: call.arguments, wire, served })
    }
    return saves
  }

  /** Every save has its own step. One that fails is recorded there and does not stop the next one. */
  async function drain(index: number, phase: QueuedSavePhase = 'after_answer') {
    await queue.drain(async save => {
      const stepIndex = ++index, startedAt = Date.now()
      try {
        const checked = { ...broker, mayWrite: async () => await broker.mayWrite() && ruleVersion() === save.ruleVersion }
        await executeOperation(active, checked, save.wire, save.served, stepIndex, undefined, undefined, phase)
      } catch (error) {
        // A lost lease, a stop and the time limit end the run. After anything else the outcome of this one save is open.
        await active.assertActive()
        const code = 'KNOWLEDGE_WRITE_OUTCOME_UNVERIFIED', call = { original_tool_call_id: save.id }
        await appendStepRecord({
          db: getDatabase(), tenantId: active.run.tenant_id, sessionId: active.sessionId, runId: active.runId,
          runLeaseOwner: active.leaseOwner, runLeaseGeneration: active.leaseGeneration, stepIndex,
          toolCallId: 'dispatch-error:' + createHash('sha256').update(`${active.runId}:${save.id}`).digest('hex'), toolKey: save.name,
          resultStatus: 'error', inputJson: call, normalizedInputJson: call,
          resultJson: { ...call, tool_result: JSON.stringify({ status: 'unconfirmed', error_code: code,
            entries: [{ action: 'unconfirmed', activated: false, unit_id: null, error_code: code }] }) },
          latencyMs: Date.now() - startedAt,
          errorJson: { code, cause: error instanceof Error ? /^[A-Z][A-Z0-9_]+/.exec(error.message)?.[0] ?? error.name : 'unknown' },
        })
      }
    })
    return index
  }

  return {
    select, drain,
    add(saves: Save[]) { queue.partition(saves, 'chat') },
    get callIds() { return queue.callIds },
    /** Handed to the writer of the answer. It names the waiting saves with the answer and runs them after its commit. `last` is the last step so far. */
    settlement: (last: number) => queue.pending
      ? { callIds: queue.callIds, drain: (answer: number) => drain(Math.max(answer, last)) } : undefined,
  }
}
