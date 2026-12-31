import pg from 'pg'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'

const queuePorts = vi.hoisted(() => ({ getAiEmployeeRunQueue: vi.fn() }))
vi.mock('../queues', () => ({ ...queuePorts,
  getAiEmployeeRunQueues: () => [queuePorts.getAiEmployeeRunQueue()],
}))
vi.mock('./chat/ChatRunStateFence', () => ({
  updateAgentSessionForCurrentRun: vi.fn().mockResolvedValue(true),
  updateChatThreadForCurrentRun: vi.fn().mockResolvedValue(true),
}))
vi.mock('./chat/PresentationCompletionDeliveryService', () => ({
  recoverPresentationCompletionWakes: vi.fn().mockResolvedValue(false),
}))
vi.mock('./chat/ChatTurnLifecycleService', () => ({
  chatTurnLifecycleService: {
    finalizeFailure: vi.fn().mockResolvedValue(null),
    dispatchNext: vi.fn().mockResolvedValue(null),
  },
}))
import { AiEmployeeChatRunRecoveryService } from './AiEmployeeChatRunRecoveryService'
import { getAiEmployeeRunQueue } from '../queues'
import { getAiEmployeeChatRuntimeLimits } from '../config/chatRuntimeLimits'
import {
  updateAgentSessionForCurrentRun,
  updateChatThreadForCurrentRun,
} from './chat/ChatRunStateFence'
import { recoverPresentationCompletionWakes } from './chat/PresentationCompletionDeliveryService'
import { chatTurnLifecycleService } from './chat/ChatTurnLifecycleService'

// The canonical integration runner verifies the isolated database before these cases run.
// Temporary tables on this connection execute the unmodified production PostgreSQL SELECTs;
// other orchestration reads/writes remain controlled test ports.
async function fixture() {
  const now = Date.now()
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL })
  await client.connect()
  await client.query('BEGIN')
  await client.query(`
    CREATE TEMP TABLE chat_messages (id TEXT, thread_id TEXT, role TEXT, content TEXT,
      semantic_type TEXT, agent_session_run_id TEXT, agent_session_id TEXT, chat_turn_id TEXT, created_at TIMESTAMPTZ);
    CREATE TEMP TABLE chat_turn (id TEXT, tenant_id TEXT, thread_id TEXT, agent_session_id TEXT,
      active_run_id TEXT, status TEXT, final_message_id TEXT, queue_job_id TEXT);
    CREATE TEMP TABLE agent_session (id TEXT, tenant_id TEXT, session_type TEXT, source_entity_type TEXT,
      source_entity_id TEXT, active_run_id TEXT, status TEXT, lock_status TEXT);
    CREATE TEMP TABLE agent_session_run (id TEXT, tenant_id TEXT, session_id TEXT, chat_turn_id TEXT,
      finished_at TIMESTAMPTZ, lease_owner TEXT, lease_generation INTEGER, lease_expires_at TIMESTAMPTZ);
    CREATE TEMP TABLE agent_session_step (tenant_id TEXT, session_id TEXT, run_id TEXT, status TEXT, result_status TEXT, tool_key TEXT);
    INSERT INTO chat_turn VALUES ('turn-1','tenant-1','thread-1','session-1','run-1','running',NULL,'job-1');
    INSERT INTO agent_session VALUES ('session-1','tenant-1','chat','chat_thread','thread-1','run-1','active','processing');
    INSERT INTO agent_session_run VALUES ('run-1','tenant-1','session-1','turn-1',NULL,'worker',1,'2000-01-01T00:00:00.000Z');
  `)
  const queries: CompiledQuery[] = []
  const messageWrites: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        if (
          query.sql.startsWith('select') &&
          (query.sql.includes('from "chat_messages"') ||
            query.sql.includes('from "chat_turn" as "turn"'))
        ) {
          return { rows: (await client.query(query.sql, [...query.parameters])).rows }
        }
        if (/^(insert into|update) "chat_messages"/.test(query.sql)) {
          messageWrites.push(query)
          return { rows: query.sql.startsWith('insert') ? [{ id: 'recovery-1' }] : [] }
        }
        if (query.sql.includes('from "agent_session"') && !query.sql.includes(' as "s"'))
          return { rows: [{ id: 'session-1', active_run_id: 'run-1', decision_state: null }] }
        if (query.sql.includes('"agent_session_run"'))
          return { rows: [{ id: 'run-1', finished_at: null }] }
        return { rows: [] }
      },
      streamQuery: async function* () {
        throw new Error('unused')
      },
    }) as never
  const db = new Kysely<any>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  const message = async (
    id: string,
    semanticType: string | null,
    runId: string | null,
    content: string
  ) => {
    await client.query('INSERT INTO chat_messages VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [
      id,
      'thread-1',
      'assistant',
      content,
      semanticType,
      runId,
      'session-1',
      'turn-1',
      new Date(now),
    ])
  }
  const close = async () => {
    try {
      await client.query('ROLLBACK')
    } finally {
      await client.end()
    }
  }
  const addStep = async (step: Array<string | null>) => {
    await client.query('INSERT INTO agent_session_step VALUES ($1,$2,$3,$4,$5,$6)',
      ['tenant-1', 'session-1', 'run-1', ...step])
  }
  return { addStep, db, client, now, queries, messageWrites, message, close }
}

afterEach(() => vi.restoreAllMocks())
beforeEach(() => {
  vi.mocked(updateAgentSessionForCurrentRun).mockResolvedValue(true as never)
  vi.mocked(updateChatThreadForCurrentRun).mockResolvedValue(true as never)
  vi.mocked(recoverPresentationCompletionWakes).mockResolvedValue(false)
  vi.mocked(chatTurnLifecycleService.finalizeFailure).mockResolvedValue(null)
  vi.mocked(chatTurnLifecycleService.dispatchNext).mockResolvedValue(null)
})

describe('understanding rows in recovery assistant lookups', () => {
  it.each([
    { runId: 'run-1', content: 'Understood.' },
    { runId: null, content: 'Understood.' },
    { runId: 'run-1', content: '' },
    { runId: null, content: '' },
  ])(
    'does not suppress or overwrite understanding in run=$runId content=$content',
    async ({ runId, content }) => {
      const f = await fixture()
      await f.message('understanding-1', 'understanding', runId, content)
      try {
        await new AiEmployeeChatRunRecoveryService(f.db).finalizeChatRun({
          tenantId: 'tenant-1',
          threadId: 'thread-1',
          sessionId: 'session-1',
          runId: 'run-1',
          reason: 'worker_failed',
          providerFailure: null,
        })
        expect(f.messageWrites.filter((q) => q.sql.startsWith('insert'))).toHaveLength(1)
        expect(f.messageWrites.some((q) => q.sql.includes('set "content"'))).toBe(false)
        expect(f.messageWrites[0]!.sql).toMatch(/^insert into "chat_messages"/)
        expect(
          (
            await f.client.query('SELECT content, semantic_type FROM chat_messages WHERE id=$1', [
              'understanding-1',
            ])
          ).rows[0]
        ).toMatchObject({ content, semantic_type: 'understanding' })
        const lookups = f.queries.filter(
          (q) => q.sql.startsWith('select') && q.sql.includes('from "chat_messages"')
        )
        expect(lookups).toHaveLength(2)
        for (const lookup of lookups) {
          expect(lookup.sql).toContain('"semantic_type" is distinct from')
          expect(lookup.parameters).toContain('understanding')
        }
      } finally {
        await f.db.destroy()
        await f.close()
      }
    }
  )

  it.each(['plain', null])(
    'retains an ordinary final (%s) as duplicate suppression',
    async (semanticType) => {
      for (const runId of ['run-1', null]) {
        const f = await fixture()
        await f.message('understanding-1', 'understanding', runId, 'Understood.')
        await f.message('final-1', semanticType, runId, 'Existing final answer.')
        try {
          await new AiEmployeeChatRunRecoveryService(f.db).finalizeChatRun({
            tenantId: 'tenant-1',
            threadId: 'thread-1',
            sessionId: 'session-1',
            runId: 'run-1',
            reason: 'worker_failed',
            providerFailure: null,
          })
          expect(f.messageWrites).toEqual([])
        } finally {
          await f.db.destroy()
          await f.close()
        }
      }
    }
  )

  it.each([
    { semanticType: 'understanding', step: null, defer: true },
    { semanticType: 'plain', step: null, defer: false },
    { semanticType: null, step: null, defer: false },
    { semanticType: 'understanding', step: ['completed', 'success', 'workspace_read'], defer: true },
    { semanticType: 'understanding', step: ['completed', 'success', 'task_create'], defer: false },
    { semanticType: 'understanding', step: ['completed', 'success', 'unknown_tool'], defer: false },
    { semanticType: 'understanding', step: ['completed', null, 'workspace_read'], defer: false },
    { semanticType: 'understanding', step: ['failed', 'error', 'workspace_read'], defer: false },
  ])(
    'checks the actual replay SQL predicate: %j',
    async ({ semanticType, step, defer }) => {
      const f = await fixture()
      await f.message('message-1', semanticType, 'run-1', 'Existing message.')
      if (step) await f.addStep(step)
      const job = {
        id: 'job-1',
        data: {
          tenant_id: 'tenant-1',
          session_type: 'chat',
          chat_thread_id: 'thread-1',
          chat_turn_id: 'turn-1',
          agent_session_id: 'session-1',
        },
        opts: { attempts: 1 },
        stalledCounter: 0,
        processedOn: f.now - 180000,
        getState: vi.fn().mockResolvedValue('active'),
        remove: vi.fn(),
      }
      vi.mocked(getAiEmployeeRunQueue).mockReturnValue({
        getJobs: vi.fn(async (states) => (states.includes('active') ? [job] : [])),
        getJob: vi.fn().mockResolvedValue(job),
        client: Promise.resolve({ exists: vi.fn().mockResolvedValue(0) }),
        toKey: (key: string) => key,
      } as any)
      const service = new AiEmployeeChatRunRecoveryService(f.db)
      vi.spyOn(service, 'recoverTerminalPresentationCompletions').mockResolvedValue()
      vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({
        scanned: 0,
        released: 0,
        cancel_requested: 0,
        errors: 0,
      })
      vi.spyOn(service, 'recoverOrphanedQueuedTurns').mockResolvedValue({
        scanned: 0,
        dispatched: 0,
        errors: 0,
      })
      const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
      try {
        const limits = {
          ...getAiEmployeeChatRuntimeLimits({}),
          jobHardMs: 900000,
          noProgressAbortMs: 120000,
        }
        await service.recoverStuckChatRuns(limits)
        expect(
          f.queries.some((q) =>
            q.sql.includes("message.semantic_type IS DISTINCT FROM 'understanding'")
          )
        ).toBe(true)
        expect(finalize).toHaveBeenCalledTimes(defer ? 0 : 1)
      } finally {
        await f.db.destroy()
        await f.close()
      }
    }
  )
})
