// Match one stored dispatch attempt to a queue delivery. Never create jobs or acquire leases here.
// See binding.ts for thread and turn checks, deployment.ts for activation and queue names.
import type { ChatTurnTable } from '../../../config/database'
import type { AiEmployeeRunJobData } from '../../../queues'
import { assertChatExecutionOwner, type ChatExecutionScope, type ChatTurnOwner, id } from './binding'
import { chatQueues, ChatOwnershipError } from './deployment'

type DispatchTurn = ChatExecutionScope['turn'] & Pick<ChatTurnTable, 'agent_session_id' |
  'agent_id' | 'active_run_id' | 'agent_loop_version' | 'queue_job_id' | 'cancel_requested_at' | 'final_message_id' | 'status'>
interface DispatchScope extends ChatExecutionScope {
  readonly turn: DispatchTurn
}

export type ChatDispatchAttempt =
  | { kind: 'initial' }
  | { kind: 'preparation_retry' }
  | { kind: 'after_run', previousRunId: string }

export interface ChatDispatch extends ChatTurnOwner {
  readonly dispatchId: string
  readonly sessionId: string
  readonly queueName: (typeof chatQueues)[keyof typeof chatQueues]
  readonly jobId: string
  readonly origin: 'bound' | 'inventoried_incumbent'
}

// Preserve existing BullMQ IDs, including preparation retry and zero-step recovery.
// Resolve the previous run from the locked turn's own history before binding an after_run.
export function bindChatDispatch(
  scope: DispatchScope, attempt: ChatDispatchAttempt, dispatchId: string
): ChatDispatch {
  const owner = assertChatExecutionOwner(scope)
  const key = `ai_employee_chat_turn_${owner.turnId}`
  let jobId: string
  if (attempt.kind === 'initial') jobId = key
  else if (attempt.kind === 'preparation_retry') jobId = `${key}_preparation_retry`
  else if (attempt.kind === 'after_run' && id.safeParse(attempt.previousRunId).success) {
    jobId = `${key}_after_${attempt.previousRunId}`
  } else throw new ChatOwnershipError('INVALID_DELIVERY')
  const sessionId = scope.turn.agent_session_id
  if (!id.safeParse(dispatchId).success || !sessionId || !id.safeParse(sessionId).success ||
      scope.turn.active_run_id !== null || scope.turn.cancel_requested_at !== null ||
      scope.turn.final_message_id !== null ||
      !['queued', 'dispatching'].includes(scope.turn.status)) throw new ChatOwnershipError('INVALID_DELIVERY')
  return Object.freeze({ ...owner, dispatchId, sessionId, queueName: chatQueues[owner.track], jobId, origin: 'bound' })
}

export interface ChatDispatchScope extends DispatchScope {
  /** Durable current intent and attempt, read from the database, independent of the envelope. */
  readonly dispatch: ChatDispatch
  readonly attempt: ChatDispatchAttempt
  readonly retiredAt: Date | null
}

function currentDispatch(input: ChatDispatchScope): ChatDispatch {
  const { dispatch, turn } = input
  const expected = bindChatDispatch(input, input.attempt, dispatch.dispatchId)
  if (input.retiredAt !== null || turn.status !== 'dispatching' || turn.queue_job_id !== expected.jobId ||
      dispatch.sessionId !== expected.sessionId || dispatch.tenantId !== expected.tenantId ||
      dispatch.threadId !== expected.threadId || dispatch.turnId !== expected.turnId ||
      dispatch.userMessageId !== expected.userMessageId || dispatch.track !== expected.track ||
      dispatch.generation !== expected.generation || dispatch.queueName !== expected.queueName ||
      dispatch.jobId !== expected.jobId) throw new ChatOwnershipError('INVALID_DELIVERY')
  if (dispatch.origin === 'inventoried_incumbent') {
    if (expected.track !== 'stable' || !input.authority.local.acceptsLegacyJobs ||
        !input.authority.active.acceptsLegacyJobs) throw new ChatOwnershipError('LEGACY_JOB_DENIED')
    return Object.freeze({ ...expected, origin: 'inventoried_incumbent' })
  }
  if (dispatch.origin !== 'bound') throw new ChatOwnershipError('INVALID_DELIVERY')
  return expected
}

/** Read the committed projection before queue.add. Never publish a new untagged job. */
export function assertChatDispatchReady(input: ChatDispatchScope): ChatDispatch {
  const dispatch = currentDispatch(input)
  if (dispatch.origin !== 'bound') throw new ChatOwnershipError('LEGACY_JOB_DENIED')
  return dispatch
}

export interface ChatDelivery extends ChatDispatchScope {
  readonly queueName: string
  readonly job: {
    readonly id?: string
    readonly name: string
    readonly data: AiEmployeeRunJobData & { chat_execution_owner?: ChatTurnOwner, chat_dispatch_id?: string }
  }
}

/** Interactive chat only. Do not send proactive, prewarm, compare or scheduled work to this input. */
export function assertChatQueueDelivery(input: ChatDelivery): ChatTurnOwner {
  const { job, turn } = input
  const expected = currentDispatch(input)
  const data = job.data
  if (input.queueName !== expected.queueName || job.id !== expected.jobId || job.name !== 'process-run' ||
      data.queue_job_id !== expected.jobId || data.runtime_environment !== 'demo' ||
      data.tenant_id !== expected.tenantId || data.chat_turn_id !== expected.turnId ||
      data.source_entity_type !== 'chat_thread' || data.source_entity_id !== expected.threadId ||
      data.chat_thread_id !== expected.threadId || data.chat_source_message_id !== expected.userMessageId ||
      data.session_type !== 'chat' || data.source_type !== 'chat' || data.source !== 'manual' ||
      data.reason !== 'chat_message_created' || data.requested_by_user_id !== turn.requested_by_user_id ||
      !id.safeParse(turn.agent_session_id).success || data.agent_session_id !== turn.agent_session_id ||
      data.agent_id !== turn.agent_id || data.version_id !== turn.agent_loop_version ||
      data.override_version_id !== turn.agent_loop_version || data.chat_context_prewarm !== undefined ||
      data.task_id != null || data.chore_id != null || data.routine_text != null ||
      data.chat_context_compare !== undefined || data.proactive_admission_id !== undefined ||
      data.scheduled_wake_claim !== undefined) throw new ChatOwnershipError('INVALID_DELIVERY')

  if (expected.origin === 'inventoried_incumbent') {
    if (Object.hasOwn(data, 'chat_execution_owner') || Object.hasOwn(data, 'chat_dispatch_id')) {
      throw new ChatOwnershipError('LEGACY_JOB_DENIED')
    }
  } else {
    if (data.chat_dispatch_id !== expected.dispatchId || !data.chat_execution_owner) {
      throw new ChatOwnershipError('INVALID_DELIVERY')
    }
    assertChatExecutionOwner({ ...input, turnOwner: data.chat_execution_owner })
  }
  const { tenantId, threadId, turnId, userMessageId, track, generation } = expected
  return Object.freeze({ tenantId, threadId, turnId, userMessageId, track, generation })
}
