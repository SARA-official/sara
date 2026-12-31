import { afterAll, afterEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import type { ChatTurnDispatchResult } from './ChatTurnLifecycleService'
import { DemoRequestChatExecutor } from './DemoRequestChatExecutor'

const SHA = 'a'.repeat(40)
const originalEnvironment = vi.hoisted(() => {
  const original = {
    BUILD_COMMIT: process.env.BUILD_COMMIT,
    SARA_RUNTIME_ENVIRONMENT: process.env.SARA_RUNTIME_ENVIRONMENT,
  }
  process.env.BUILD_COMMIT = 'a'.repeat(40)
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  return original
})

function requestDispatch(): ChatTurnDispatchResult {
  return {
    executionMode: 'request',
    queueJobId: 'ai_employee_chat_turn_turn-1',
    turn: {
      id: 'turn-1',
      tenant_id: 'tenant-1',
      thread_id: 'thread-1',
      user_message_id: 'message-1',
      requested_by_user_id: 'user-1',
      agent_id: 'agent-1',
      agent_loop_version: 'canonical',
      agent_session_id: 'session-1',
      active_run_id: null,
      queue_job_id: 'ai_employee_chat_turn_turn-1',
      final_message_id: null,
      status: 'dispatching',
      terminal_reason: null,
      cancel_requested_at: null,
      completed_at: null,
      created_at: new Date('2026-08-23T08:19:12.000Z'),
      updated_at: new Date('2026-08-23T08:19:14.000Z'),
      ingress_environment: null,
      ingress_release_sha: null,
      last_worker_environment: null,
      last_worker_release_sha: null,
    },
    jobData: {
      tenant_id: 'tenant-1',
      session_type: 'chat',
      source_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: 'thread-1',
      chat_thread_id: 'thread-1',
      chat_turn_id: 'turn-1',
      chat_source_message_id: 'message-1',
      agent_session_id: 'session-1',
      agent_id: 'agent-1',
      version_id: 'canonical',
      source: 'manual',
      requested_by_user_id: 'user-1',
      trigger_id: 'event-1',
      reason: 'chat_message_created',
      override_version_id: 'canonical',
      queue_job_id: 'ai_employee_chat_turn_turn-1',
      runtime_environment: 'dev',
      ingress_release_sha: SHA,
    },
  }
}

afterEach(() => {
  process.env.BUILD_COMMIT = SHA
})

afterAll(() => {
  if (originalEnvironment.BUILD_COMMIT === undefined) delete process.env.BUILD_COMMIT
  else process.env.BUILD_COMMIT = originalEnvironment.BUILD_COMMIT
  if (originalEnvironment.SARA_RUNTIME_ENVIRONMENT === undefined) {
    delete process.env.SARA_RUNTIME_ENVIRONMENT
  } else {
    process.env.SARA_RUNTIME_ENVIRONMENT = originalEnvironment.SARA_RUNTIME_ENVIRONMENT
  }
})

describe('DemoRequestChatExecutor', () => {
  it('starts the canonical executor from POST and logs persistence-to-start timing', async () => {
    process.env.BUILD_COMMIT = SHA
    const execute = vi.fn().mockResolvedValue({
      sessionId: 'session-1',
      runId: 'run-1',
      versionId: 'canonical',
      status: 'completed',
      actionLogId: null,
    })
    const log = vi.fn()
    const executor = new DemoRequestChatExecutor({
      enabled: true,
      now: () => Date.parse('2026-08-23T08:19:12.025Z'),
      execute,
      recover: vi.fn(),
      log,
    })

    const started = executor.start(requestDispatch(), {
      trigger: 'message_post',
      traceId: 'trace-1',
      messagePersistedAt: '2026-08-23T08:19:12.000Z',
    })

    expect(started.kind).toBe('started')
    await started.promise
    expect(execute).toHaveBeenCalledTimes(1)
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        turn_id: 'turn-1',
        trigger: 'message_post',
        post_persistence_to_executor_start_ms: 25,
      }),
      'canonical executor started'
    )
  })

  it('coalesces duplicate POST/stream starts for the same durable turn', async () => {
    process.env.BUILD_COMMIT = SHA
    let release!: () => void
    const blocked = new Promise<void>((resolve) => {
      release = resolve
    })
    const execute = vi.fn(async () => {
      await blocked
      return {
        sessionId: 'session-1',
        runId: 'run-1',
        versionId: 'canonical' as const,
        status: 'completed' as const,
        actionLogId: null,
      }
    })
    const executor = new DemoRequestChatExecutor({
      enabled: true,
      execute,
      recover: vi.fn(),
      log: vi.fn(),
    })
    const dispatch = requestDispatch()
    const first = executor.start(dispatch, {
      trigger: 'message_post',
      traceId: 'trace-post',
    })
    const duplicate = executor.start(dispatch, {
      trigger: 'stream_attach',
      traceId: 'trace-stream',
    })

    expect(first.kind).toBe('started')
    expect(duplicate.kind).toBe('attached')
    expect(duplicate.promise).toBe(first.promise)
    await Promise.resolve()
    expect(execute).toHaveBeenCalledTimes(1)
    release()
    await first.promise
    expect(executor.hasInFlight('turn-1')).toBe(false)
  })

  it('does not take ownership when disabled or given a queue dispatch', () => {
    const execute = vi.fn()
    const disabled = new DemoRequestChatExecutor({ enabled: false, execute })
    expect(disabled.start(requestDispatch(), { trigger: 'message_post', traceId: null }).kind).toBe(
      'disabled'
    )

    const enabled = new DemoRequestChatExecutor({ enabled: true, execute })
    expect(
      enabled.start(
        { ...requestDispatch(), executionMode: 'queue' },
        { trigger: 'message_post', traceId: null }
      ).kind
    ).toBe('queue_owned')
    expect(execute).not.toHaveBeenCalled()
  })

  it('owns no worker, queue consumer, heartbeat, DAM runner, or background loop', async () => {
    const source = await readFile(
      path.resolve(process.cwd(), 'src/services/chat/DemoRequestChatExecutor.ts'),
      'utf8'
    )
    for (const forbidden of [
      'new Worker(',
      'new Queue(',
      'setInterval(',
      'createHeartbeatWorker',
      'damJobRunnerService',
      'runMigrations',
    ]) {
      expect(source, forbidden).not.toContain(forbidden)
    }
  })
})
