import type {
  AiEmployeeSessionType,
  AiEmployeeSourceEntityType,
  AiEmployeeSourceType,
} from './sourceAdapter'
import type { RuntimeEnvironment } from '../config/runtimeEnvironment'
import type { ScheduledWakeClaim } from '../queues'

export const AGENT_LOOP_VERSION_IDS = ['canonical'] as const
export const CURRENT_AGENT_LOOP_VERSION_ID = 'canonical' as const
/** Trusted attribution only; never part of runtime/model selection or prompt input. */
export const CHAT_TEST_ACTOR_PATTERN = /^lane:[a-z0-9][a-z0-9:-]{0,47}$/

export type AgentLoopVersionId = (typeof AGENT_LOOP_VERSION_IDS)[number]
export type RunnableAgentLoopVersionId = typeof CURRENT_AGENT_LOOP_VERSION_ID

export type AgentLoopRunSource = 'heartbeat' | 'manual' | 'webhook' | 'system'
export type AgentLoopSessionType = AiEmployeeSessionType
export type AgentLoopSourceType = AiEmployeeSourceType
export type AgentLoopSourceEntityType = AiEmployeeSourceEntityType

export interface AgentLoopRunInput {
  tenantId: string
  ingressEnvironment?: RuntimeEnvironment | null
  ingressReleaseSha?: string | null
  workerEnvironment?: RuntimeEnvironment | null
  workerReleaseSha?: string | null
  taskId?: string | null
  sessionType?: AgentLoopSessionType
  sourceType?: AgentLoopSourceType
  sourceEntityType?: AgentLoopSourceEntityType
  sourceEntityId?: string | null
  chatThreadId?: string | null
  chatTurnId?: string | null
  chatSourceMessageId?: string | null
  browserTimeZone?: string | null
  agentSessionId?: string | null
  choreId?: string | null
  routineText?: string | null
  agentId: string
  versionId: RunnableAgentLoopVersionId
  source: AgentLoopRunSource
  requestedByUserId: string | null
  /**
   * Auth id of the human the server recorded as starting this run (the heartbeat dispatcher's
   * observed comment or change author). Never model input. A task acts for its owner only when
   * this is the owner (`canonical/sources/runPrincipal.ts`). `undefined` = not recorded, `null` =
   * recorded that no single human started the run.
   */
  triggerActorUserId?: string | null
  triggerId: string | null
  reason: string
  overrideVersionId: RunnableAgentLoopVersionId | null
  runtimeDeadlineAt?: string | null
  /** Verified Core wake of the exact internally-asked question. */
  saraDecisionResume?: { notificationId: string; askingRunId: string; answerEventId: string }
  scheduledWakeClaim?: ScheduledWakeClaim | null
}

/** A superseded queued wake is transport-complete, but must not start a business run. */
export class StaleScheduledWakeClaimError extends Error {
  constructor() {
    super('STALE_SCHEDULED_WAKE_CLAIM: session authority changed before run admission')
    this.name = 'StaleScheduledWakeClaimError'
  }
}

/** A timer is not an acting user; only verified continuation provenance may supply one. */
export class ChatTimerRequesterUnavailableError extends Error {
  readonly code = 'CHAT_TIMER_REQUESTER_UNAVAILABLE'
  constructor() {
    super('CHAT_TIMER_REQUESTER_UNAVAILABLE: scheduled Chat has no verified requester')
    this.name = 'ChatTimerRequesterUnavailableError'
  }
}

export interface AgentLoopRunResult {
  sessionId: string
  runId: string
  versionId: RunnableAgentLoopVersionId
  status: 'completed' | 'failed' | 'yielded' | 'escalated'
  actionLogId: string | null
  /** The workflow remains open while its agent awaits the authenticated user's answer. */
  waitingForSaraDecision?: boolean
  /** The last answer of a run whose writer is `result_sentence` (routines). */
  resultText?: string | null
  /** Nothing ran and no session or run row exists: the ids are empty. */
  notStarted?: import('../services/work/orderStart').StartRefusal
}

export interface AgentLoopStrategy {
  id: RunnableAgentLoopVersionId
  label: string
  description: string
  execute(input: AgentLoopRunInput): Promise<AgentLoopRunResult>
}

export interface AgentLoopVersionRecord {
  id: AgentLoopVersionId
  label: string
  description: string
  isDefault: boolean
  isRunnable: boolean
  status: 'retired' | 'current'
}
