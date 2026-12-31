import { summarizeLogolyticsChatTurn } from '../../observability/logolytics'
import { getCapturedRuntimeEnvironment } from '../../config/runtimeEnvironment'
import { isDemoRequestChatExecutionEnabled } from '../../config/demoRequestChatExecution'
import { isReleaseSha } from '../../queues/runtimeQueueNames'
import type { AgentLoopRunResult } from '../../ai-employees/types'
import {
  getRuntimeBuildMetadata,
  sanitizeRuntimeHeartbeatError,
} from '../RuntimeInstanceHeartbeatService'
import {
  executeAiEmployeeRunJob,
  type AiEmployeeRunExecutionProvenance,
} from '../AiEmployeeRunExecutor'
import type { ChatTurnDispatchResult } from './ChatTurnLifecycleService'
import { describeRunFailure, RunFailureFinalizationError } from '../../ai-employees/canonical/runtime/runTerminalGuards'

export interface DemoRequestChatStartContext {
  trigger: 'message_post' | 'stream_attach' | 'recovery'
  traceId: string | null
  messagePersistedAt?: Date | string | null
}

export interface DemoRequestChatStartResult {
  kind: 'disabled' | 'queue_owned' | 'started' | 'attached'
  turnId: string
  promise: Promise<void> | null
}

interface DemoRequestChatExecutorDependencies {
  enabled?: boolean
  now?: () => number
  execute?: typeof executeAiEmployeeRunJob
  recover?: (input: {
    tenantId: string
    threadId: string
    turnId: string
    sessionId: string | null
    error: Error
  }) => Promise<void>
  log?: (event: Record<string, unknown>, message: string) => void
}

function persistedAtMs(value: Date | string | null | undefined): number | null {
  if (!value) return null
  const parsed = value instanceof Date ? value.getTime() : Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

async function recoverFailedRequestExecution(input: {
  tenantId: string
  threadId: string
  turnId: string
  sessionId: string | null
  error: Error
}): Promise<void> {
  const { aiEmployeeChatRunRecoveryService, isChatContextCapacityFailure } = await import('../AiEmployeeChatRunRecoveryService')
  const failure = input.error instanceof RunFailureFinalizationError ? input.error : null
  await aiEmployeeChatRunRecoveryService.finalizeChatRun({
    tenantId: input.tenantId,
    threadId: input.threadId,
    turnId: input.turnId,
    sessionId: input.sessionId,
    reason: 'worker_failed',
    runtimeFailure: failure?.failureDetails ?? describeRunFailure(input.error),
    ...(failure ? { runId: failure.runId } : {}),
    ...(isChatContextCapacityFailure(failure?.originalError ?? input.error)
      ? { semanticFailureReason: 'context_capacity' as const } : {}),
  })
}

function consoleLog(event: Record<string, unknown>, message: string): void {
  console.log(`[demo-request-chat] ${message} ${JSON.stringify(event)}`)
}

/**
 * Coalesces request-triggered execution inside one Demo Core process. The durable chat_turn/run
 * claim remains the cross-request and cross-process idempotency authority; this map only avoids
 * duplicate work when POST and stream attach overlap in the same process.
 */
export class DemoRequestChatExecutor {
  private readonly inFlight = new Map<string, Promise<void>>()
  private readonly enabled: boolean
  private readonly now: () => number
  private readonly execute: typeof executeAiEmployeeRunJob
  private readonly recover: NonNullable<DemoRequestChatExecutorDependencies['recover']>
  private readonly log: NonNullable<DemoRequestChatExecutorDependencies['log']>

  constructor(dependencies: DemoRequestChatExecutorDependencies = {}) {
    this.enabled = dependencies.enabled ?? isDemoRequestChatExecutionEnabled()
    this.now = dependencies.now ?? Date.now
    this.execute = dependencies.execute ?? executeAiEmployeeRunJob
    this.recover = dependencies.recover ?? recoverFailedRequestExecution
    this.log = dependencies.log ?? consoleLog
  }

  start(
    dispatch: ChatTurnDispatchResult,
    context: DemoRequestChatStartContext
  ): DemoRequestChatStartResult {
    const turnId = dispatch.turn.id
    if (!this.enabled) return { kind: 'disabled', turnId, promise: null }
    if (dispatch.executionMode !== 'request') {
      return { kind: 'queue_owned', turnId, promise: null }
    }

    const key = `${dispatch.turn.tenant_id}:${turnId}`
    const existing = this.inFlight.get(key)
    if (existing) return { kind: 'attached', turnId, promise: existing }

    let promise!: Promise<void>
    promise = Promise.resolve()
      .then(async () => {
        const startedAt = this.now()
        const persistedMs = persistedAtMs(context.messagePersistedAt)
        this.log(
          {
            tenant_id: dispatch.turn.tenant_id,
            thread_id: dispatch.turn.thread_id,
            turn_id: turnId,
            queue_job_id: dispatch.queueJobId,
            trace_id: context.traceId,
            trigger: context.trigger,
            executor_started_at: new Date(startedAt).toISOString(),
            post_persistence_to_executor_start_ms:
              persistedMs === null ? null : Math.max(0, startedAt - persistedMs),
          },
          'canonical executor started'
        )

        const workerReleaseSha = getRuntimeBuildMetadata().build_commit
        const provenance: AiEmployeeRunExecutionProvenance = {
          ingressEnvironment: dispatch.jobData.runtime_environment ?? null,
          ingressReleaseSha: dispatch.jobData.ingress_release_sha ?? null,
          workerEnvironment: getCapturedRuntimeEnvironment(),
          workerReleaseSha,
        }
        if (!isReleaseSha(workerReleaseSha)) {
          throw new Error('Demo request Chat executor build SHA is missing or invalid.')
        }

        const result: AgentLoopRunResult = await summarizeLogolyticsChatTurn({
          turnId, tenantId: dispatch.turn.tenant_id, workerBuild: workerReleaseSha,
          claimReceivedAtMs: startedAt, queueMs: 0,
        }, () => this.execute(dispatch.jobData, provenance))
        this.log(
          {
            tenant_id: dispatch.turn.tenant_id,
            thread_id: dispatch.turn.thread_id,
            turn_id: turnId,
            run_id: result.runId,
            status: result.status,
            trigger: context.trigger,
          },
          'canonical executor completed'
        )
      })
      .catch(async (error: unknown) => {
        const normalized = error instanceof Error ? error : new Error(String(error))
        const safeError = sanitizeRuntimeHeartbeatError(normalized)
        this.log(
          {
            tenant_id: dispatch.turn.tenant_id,
            thread_id: dispatch.turn.thread_id,
            turn_id: turnId,
            trace_id: context.traceId,
            trigger: context.trigger,
            error_class: safeError.errorClass,
            error: safeError.messageSafe,
          },
          'canonical executor failed'
        )
        try {
          await this.recover({
            tenantId: dispatch.turn.tenant_id,
            threadId: dispatch.turn.thread_id,
            turnId,
            sessionId: dispatch.turn.agent_session_id,
            error: normalized,
          })
        } catch (recoveryError) {
          const safeRecoveryError = sanitizeRuntimeHeartbeatError(recoveryError)
          this.log(
            {
              tenant_id: dispatch.turn.tenant_id,
              thread_id: dispatch.turn.thread_id,
              turn_id: turnId,
              error_class: safeRecoveryError.errorClass,
              error: safeRecoveryError.messageSafe,
            },
            'canonical executor failure recovery failed'
          )
        }
      })
      .finally(() => {
        if (this.inFlight.get(key) === promise) this.inFlight.delete(key)
      })

    this.inFlight.set(key, promise)
    return { kind: 'started', turnId, promise }
  }

  hasInFlight(turnId: string): boolean {
    for (const key of this.inFlight.keys()) {
      if (key.endsWith(`:${turnId}`)) return true
    }
    return false
  }
}

export const demoRequestChatExecutor = new DemoRequestChatExecutor()

export const demoRequestChatExecutorInternals = {
  persistedAtMs,
}
