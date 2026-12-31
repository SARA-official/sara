// Demo Hot uses the same canonical lifecycle. This module only binds that lifecycle
// to the activated login, owner, durable turn and actual queue delivery.
import { AsyncLocalStorage } from 'node:async_hooks'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { readHotDispatchBinding } from '../../../db/operations/chatDispatch'
import { isDemoHot } from '../../../config/demoHot'
import type { AiEmployeeRunJobData } from '../../../queues'
import { getRuntimeBuildMetadata } from '../../RuntimeInstanceHeartbeatService'
import { chatQueues, type ChatDeployment } from './deployment'
import { type ChatTurnOwner } from './binding'
import { assertChatDispatchReady, assertChatQueueDelivery, type ChatDispatchAttempt } from './delivery'

export const isHotChat = isDemoHot
type DB = Kysely<Database>

// Only the authenticated route installs this callback. It executes inside the
// existing message transaction, before the post-COMMIT signal releases dispatch.
export const hotChatAcceptance = new AsyncLocalStorage<{
  tenantId: string
  threadId: string
  userId: string
  accept: (trx: DB, messageId: string) => Promise<void>
}>()

export async function acceptHotChatMessage(
  trx: DB, tenantId: string, threadId: string, userId: string | null | undefined, messageId: string
): Promise<void> {
  const scope = hotChatAcceptance.getStore()
  if (!trx.isTransaction || !scope || scope.tenantId !== tenantId || scope.threadId !== threadId ||
      scope.userId !== userId) throw new Error('HOT_CHAT_ADMISSION_REQUIRED')
  await scope.accept(trx, messageId)
}

async function readHotDispatch(db: DB, tenantId: string, turnId: string) {
  if (!isHotChat) throw new Error('HOT_CHAT_PROCESS_REQUIRED')
  const turn = await readHotDispatchBinding(db, { tenantId, turnId })
  const generation = turn.demo_hot_generation
  const active: ChatDeployment = { runtimeEnvironment: 'demo', track: 'hot', generation,
    releaseSha: turn.release_sha, acceptsLegacyJobs: false, admission: 'draining' }
  const local = { ...active, generation: Number(process.env.SARA_HOT_GENERATION), releaseSha: getRuntimeBuildMetadata().build_commit }
  const threadOwner = { tenantId, threadId: turn.thread_id, track: active.track, generation }
  const turnOwner: ChatTurnOwner = { ...threadOwner, turnId, userMessageId: turn.user_message_id }
  const jobId = turn.queue_job_id
  const attempt: ChatDispatchAttempt = jobId.endsWith('_preparation_retry') ? { kind: 'preparation_retry' }
    : jobId.includes('_after_') ? { kind: 'after_run', previousRunId: jobId.split('_after_')[1]! }
      : { kind: 'initial' }
  return { authority: { local, active }, tenantId, thread: turn.thread, threadOwner, turn, turnOwner,
    dispatch: { ...turnOwner, jobId, sessionId: turn.agent_session_id, dispatchId: turn.demo_dispatch_id,
      queueName: chatQueues.hot, origin: 'bound' as const }, attempt, retiredAt: null }
}

export async function bindHotQueueJob(db: DB, data: AiEmployeeRunJobData, queueName: string) {
  if (queueName !== chatQueues.hot || !data.chat_turn_id) throw new Error('HOT_CHAT_QUEUE_REQUIRED')
  const scope = await readHotDispatch(db, data.tenant_id, data.chat_turn_id)
  const dispatch = assertChatDispatchReady(scope)
  if (data.queue_job_id !== dispatch.jobId || data.trigger_id !== scope.turn.pending_id) {
    throw new Error('HOT_CHAT_ATTEMPT_CHANGED')
  }
  return { ...data, chat_dispatch_id: dispatch.dispatchId, chat_execution_owner: scope.turnOwner }
}

export async function assertHotChatWorkerJob(
  db: DB, job: { id?: string, name: string, data: AiEmployeeRunJobData }, queueName: string
): Promise<void> {
  if (!isHotChat || !job.data.chat_turn_id || queueName !== chatQueues.hot ||
      job.data.ingress_release_sha !== getRuntimeBuildMetadata().build_commit) throw new Error('HOT_CHAT_JOB_DENIED')
  const scope = await readHotDispatch(db, job.data.tenant_id, job.data.chat_turn_id)
  if (job.data.trigger_id !== scope.turn.pending_id) throw new Error('HOT_CHAT_EVENT_CHANGED')
  assertChatQueueDelivery({ ...scope, queueName, job })
}
