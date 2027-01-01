import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import {
  buildRedirectCurrentRunTranscript,
  consumeRedirectCurrentRunCommands,
  REDIRECT_CURRENT_RUN_PAYLOAD_SCHEMA,
  resolveCommandInboxAdmission,
  withPendingRunInputTerminalFence,
  type RedirectCurrentRunCommand,
} from './CommandInbox'
import { isAgentRuntimeDurabilityReady } from './schemaReadiness'

vi.mock('./schemaReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./schemaReadiness')>()),
  isAgentRuntimeDurabilityReady: vi.fn(),
}))

const ACTIVE_TASK_SESSION = {
  sessionType: 'task',
  sourceEntityType: 'task',
  agentLoopVersion: 'canonical',
  status: 'active',
  activeRunId: 'run-1',
  runFinishedAt: null,
  hasOpenWait: false,
}

describe('P09 command inbox admission', () => {
  it('admits only a user message for the current canonical task run', () => {
    expect(
      resolveCommandInboxAdmission({
        source: 'task_user_message',
        session: ACTIVE_TASK_SESSION,
      })
    ).toEqual({ action: 'persist_redirect_current_run', parked: false })

    expect(
      resolveCommandInboxAdmission({
        source: 'task_user_message',
        session: { ...ACTIVE_TASK_SESSION, activeRunId: null },
      })
    ).toEqual({ action: 'drop', reason: 'no_current_run' })
  })

  it('keeps chat conversations on dispatchNext queueing', () => {
    expect(resolveCommandInboxAdmission({ source: 'chat_user_message' })).toEqual({
      action: 'dispatch_next',
    })

    const chatLifecycleSource = readFileSync(
      join(__dirname, '../../../services/chat/ChatTurnLifecycleService.ts'),
      'utf8'
    )
    expect(chatLifecycleSource).toContain("event_type: 'chat.message.created'")
    expect(chatLifecycleSource).toContain("reason: 'chat_message_created'")
    expect(chatLifecycleSource).not.toContain('redirectCurrentTaskRunFromUserMessage')
  })

  it('drops Heartbeat input instead of manufacturing a semantic command', () => {
    expect(
      resolveCommandInboxAdmission({
        source: 'heartbeat',
        session: ACTIVE_TASK_SESSION,
      })
    ).toEqual({ action: 'drop', reason: 'heartbeat_cannot_issue_commands' })
  })

  it('admits a parked session only while an authorized open wait keeps its run parked', () => {
    expect(
      resolveCommandInboxAdmission({
        source: 'task_user_message',
        session: {
          ...ACTIVE_TASK_SESSION,
          status: 'yielding',
          runFinishedAt: new Date('2026-08-14T12:00:00.000Z'),
          hasOpenWait: true,
        },
      })
    ).toEqual({ action: 'persist_redirect_current_run', parked: true })
    expect(
      resolveCommandInboxAdmission({
        source: 'task_user_message',
        session: {
          ...ACTIVE_TASK_SESSION,
          status: 'yielding',
          runFinishedAt: new Date('2026-08-14T12:00:00.000Z'),
          hasOpenWait: false,
        },
      })
    ).toEqual({ action: 'drop', reason: 'run_not_active_or_parked' })
  })
})

describe('P09 redirect transcript', () => {
  it('preserves every exact user text and makes the latest redirect current before re-planning', () => {
    const commands: RedirectCurrentRunCommand[] = [
      {
        commandId: 'command-1',
        sessionId: 'session-1',
        receivedRunId: 'run-1',
        commentId: 'comment-1',
        userId: 'user-1',
        text: 'Keep the complete supplier history.',
        createdAt: new Date('2026-08-14T12:00:00.000Z'),
      },
      {
        commandId: 'command-2',
        sessionId: 'session-1',
        receivedRunId: 'run-1',
        commentId: 'comment-2',
        userId: 'user-1',
        text: 'Redirect the current work to customer B.',
        createdAt: new Date('2026-08-14T12:01:00.000Z'),
      },
    ]

    const transcript = buildRedirectCurrentRunTranscript(commands)
    expect(transcript.map((entry) => entry.message.content)).toEqual([
      'Keep the complete supplier history.',
      'Redirect the current work to customer B.',
      expect.stringContaining('newest redirect controls the current plan'),
    ])
    expect(transcript.slice(0, 2).map((entry) => entry.provenance)).toEqual([
      'user_authored',
      'user_authored',
    ])
    expect(transcript.slice(0, 2).map((entry) => entry.sourceIdentity)).toEqual([
      'task_comment:comment-1',
      'task_comment:comment-2',
    ])
    expect(transcript.at(-1)?.provenance).toBe('runtime_instruction')
  })
})

describe('P09 productive wiring', () => {
  const loopSource = readFileSync(join(__dirname, 'loop.ts'), 'utf8')
  const commandInboxSource = readFileSync(join(__dirname, 'CommandInbox.ts'), 'utf8')
  const taskRouteSource = readFileSync(join(__dirname, '../../../routes/tasks.ts'), 'utf8')

  it('checks the command at the iteration boundary and before a no-tool terminal write', () => {
    const loopStart = loopSource.indexOf(
      'for (let iteration = 0; iteration < MAX_ITERATIONS; iteration += 1)'
    )
    const boundary = loopSource.indexOf(
      'await applyRedirectsAtIterationBoundary(iteration + 1)',
      loopStart
    )
    const provider = loopSource.indexOf('await ai.chatCompletionWithTools', loopStart)
    const noToolBoundary = loopSource.indexOf(
      'await applyRedirectsAtIterationBoundary(iteration + 2)',
      provider
    )
    const noToolTerminal = loopSource.indexOf("stopReason: turn.stopReason || 'end_turn'", provider)

    expect(loopStart).toBeGreaterThan(-1)
    expect(boundary).toBeGreaterThan(loopStart)
    expect(provider).toBeGreaterThan(boundary)
    expect(noToolBoundary).toBeGreaterThan(provider)
    expect(noToolTerminal).toBeGreaterThan(noToolBoundary)
  })

  it('shares one honestly named terminal fence with exact P11 pending result input', () => {
    expect(loopSource).toContain('withPendingRunInputTerminalFence({')
    expect(commandInboxSource).toContain('SUBPROCESS_RESULT_PENDING_EVENT_TYPE')
    expect(commandInboxSource).toContain("return { outcome: 'pending_input' as const }")
    expect(commandInboxSource).not.toContain('withRedirectCurrentRunTerminalFence')
  })

  it('persists the task redirect only after CoreEngine has created the user comment', () => {
    const commentExecution = taskRouteSource.indexOf('const result = await coreEngine.execute(')
    const redirect = taskRouteSource.indexOf(
      'await agentSessionService.redirectCurrentTaskRunFromUserMessage('
    )
    expect(commentExecution).toBeGreaterThan(-1)
    expect(redirect).toBeGreaterThan(commentExecution)
    expect(taskRouteSource).toContain('excludedSessionIds: resumedSessionIds')
  })
})

/**
 * Only transport is faked: Kysely compiles the real statements, and the row sets handed back in
 * order decide which branch the fence takes. The durability gate is the one mocked seam, so both
 * of its answers are driven explicitly instead of inherited from the process environment.
 */
class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  constructor(private readonly responses: unknown[][]) {}
  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(compiledQuery)
        const rows = (this.responses[this.executed.length - 1] ?? []) as R[]
        return { rows, numAffectedRows: BigInt(rows.length) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streamQuery is not used by the command inbox')
      },
    }
  }
}

function fakeDb(responses: unknown[][]): { db: Kysely<Database>; driver: RecordingDriver } {
  const driver = new RecordingDriver(responses)
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

describe('P09 run-lease fence follows the durability gate', () => {
  const boundaryAt = new Date('2026-08-14T12:10:00.000Z')
  const writeAt = new Date('2026-08-14T12:11:00.000Z')
  const liveSession = [{ id: 'session-1', status: 'active', active_run_id: 'run-1' }]
  const liveRun = [{ id: 'run-1', finished_at: null }]
  const pendingRedirect = [
    {
      id: 'command-1',
      session_id: 'session-1',
      created_at: boundaryAt,
      event_payload: {
        schema: REDIRECT_CURRENT_RUN_PAYLOAD_SCHEMA,
        command_id: 'command-1',
        target_session_id: 'session-1',
        received_run_id: 'run-1',
        source: { kind: 'task_comment', comment_id: 'comment-1', user_id: 'user-1' },
        text: 'Redirect the current run.',
      },
    },
  ]

  afterEach(() => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockReset()
  })

  function consume(db: Kysely<Database>) {
    const clock = [boundaryAt, writeAt]
    let tick = 0
    return consumeRedirectCurrentRunCommands({
      db,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
      runId: 'run-1',
      runLeaseOwner: 'owner-1',
      runLeaseGeneration: 3,
      iteration: 2,
      now: () => clock[Math.min(tick++, clock.length - 1)]!,
    })
  }

  function runReads(driver: RecordingDriver): CompiledQuery[] {
    return driver.executed.filter((query) => query.sql.includes('from "agent_session_run"'))
  }

  it('fences the boundary lock and the write-time re-read on the lease when the gate is open', async () => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockResolvedValue(true)
    // The write-time re-read matches nothing: the unchanged generation expired mid-boundary.
    const { db, driver } = fakeDb([liveSession, liveRun, pendingRedirect, []])

    await expect(consume(db)).resolves.toMatchObject({ outcome: 'fenced' })

    const [boundary, write] = runReads(driver)
    for (const read of [boundary!, write!]) {
      expect(read.sql).toContain('"lease_owner" = ')
      expect(read.sql).toContain('"lease_generation" = ')
      expect(read.sql).toContain('"lease_expires_at" > ')
      expect(read.parameters).toEqual(expect.arrayContaining(['owner-1', 3]))
    }
    // The boundary judges expiry at its own observation, the write at the next one.
    expect(boundary!.sql).toContain('for no key update')
    expect(boundary!.parameters).toContain(boundaryAt)
    expect(write!.parameters).toContain(writeAt)
  })

  it('names no lease column when the gate is closed', async () => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockResolvedValue(false)
    const { db, driver } = fakeDb([liveSession, liveRun, pendingRedirect, []])

    await expect(consume(db)).resolves.toMatchObject({ outcome: 'fenced' })

    const reads = runReads(driver)
    expect(reads).toHaveLength(2)
    for (const read of reads) {
      expect(read.sql).toContain('"finished_at"')
      expect(read.sql).not.toMatch(/lease_(owner|generation|expires_at)/)
    }
  })

  it.each([
    [true, 1],
    [false, 0],
  ])('fences the terminal handoff on the lease only with the gate open (%s)', async (open, n) => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockResolvedValue(open)
    const { db, driver } = fakeDb([liveSession, []])
    let terminalized = false

    await expect(
      withPendingRunInputTerminalFence({
        db,
        tenantId: 'tenant-1',
        sessionId: 'session-1',
        runId: 'run-1',
        runLeaseOwner: 'owner-1',
        runLeaseGeneration: 3,
        now: () => boundaryAt,
        terminalize: async () => {
          terminalized = true
        },
      })
    ).resolves.toEqual({ outcome: 'fenced' })

    expect(terminalized).toBe(false)
    const [read] = runReads(driver)
    expect(read!.sql.match(/"lease_owner" = /g) ?? []).toHaveLength(n)
    expect(read!.sql.match(/"lease_expires_at" > /g) ?? []).toHaveLength(n)
  })
})
