import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, onTestFinished } from 'vitest'
import { createTestDb, createTenantContextTestDb } from '../../tests/heartbeat/test-fixtures'
import { agentSessionScope, lockAgentSession, lockAgentSessionRun } from '../../db/repositories/agentSession'
import { lockHandoffTurn } from '../../db/repositories/chat'
import { keepConversation } from '../../ai-employees/canonical/start/sentConversation'
import type { Database } from '../../config/database'
import { ChatService } from '../ChatService'
import { PreparedChunkService } from '../prepared-work/PreparedChunkService'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { KyselyChatAtomicUnitCanonicalSourceReader, registerCanonicalChatMessageSource } from './ChatAtomicUnitSourceRegistrationService'
import { chatMemoryPassTransaction } from './memory-pass/ChatMemoryPassLease'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'

// vitest.integration's canonical integration-guard verifies the isolated server identity before
// fixtures run. Both helpers refuse live/non-isolated URLs; no provider is invoked.
const admin = createTestDb()
const runtime = createTenantContextTestDb()
const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const agentId = '11111111-bbbb-4111-8111-111111111111'
const threadId = randomUUID()
const messageId = randomUUID()
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const asActor = <T>(operation: () => T) => runWithDatabaseTenantContext(actor, operation)
function signal<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeAll(async () => {
  expect(await admin.selectFrom('user_profiles').select('id')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()).toBeTruthy()
  expect(await admin.selectFrom('agent').select('id')
    .where('tenant_id', '=', tenantId).where('id', '=', agentId).executeTakeFirst()).toBeTruthy()
  await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId,
    owner_user_id: userId, visibility: 'private', title: 'Controlled turn/arrival lock-order test' } as never).execute()
  await admin.insertInto('chat_messages').values({ id: messageId, thread_id: threadId, role: 'user',
    content: 'Synthetic isolated message; no provider work requested.' } as never).execute()
})
const lockOrderThreads: { thread: string; session: string }[] = []
afterAll(async () => {
  try {
    for (const { thread, session } of lockOrderThreads) {
      await admin.deleteFrom('rag_chunk').where('tenant_id', '=', tenantId).where('object_ref_id', 'in',
        admin.selectFrom('object_ref').select('id').where('tenant_id', '=', tenantId).where('object_type', '=', 'chat_message')
          .where('object_id', 'in', admin.selectFrom('chat_messages').select('id').where('thread_id', '=', thread))).execute()
      await admin.deleteFrom('object_ref').where('tenant_id', '=', tenantId).where('object_type', '=', 'chat_message')
        .where('object_id', 'in', admin.selectFrom('chat_messages').select('id').where('thread_id', '=', thread)).execute()
      await admin.deleteFrom('chat_turn').where('tenant_id', '=', tenantId).where('thread_id', '=', thread).execute()
      await admin.deleteFrom('chat_threads').where('tenant_id', '=', tenantId).where('id', '=', thread).execute()
      await admin.deleteFrom('agent_session').where('tenant_id', '=', tenantId).where('id', '=', session).execute()
    }
    await admin.deleteFrom('chat_turn').where('tenant_id', '=', tenantId).where('user_message_id', '=', messageId).execute()
    await admin.deleteFrom('chat_messages').where('id', '=', messageId).execute()
    await admin.deleteFrom('chat_threads').where('tenant_id', '=', tenantId).where('id', '=', threadId).execute()
  } finally { await Promise.all([admin.destroy(), runtime.destroy()]) }
})

describe('actual Postgres Chat turn/arrival FK lock order', () => {
  it('waits for the source message before holding the thread, so arrival can finish and duplicate admission returns one turn', async () => {
    const before = await sql<{ deadlocks: string }>`SELECT deadlocks::text AS deadlocks
      FROM pg_stat_database WHERE datname = current_database()`.execute(admin)
    const messageLocked = signal<number>(), requestThreadLock = signal(), threadLocked = signal()
    const arrival = asActor(() => runtime.transaction().execute(async trx => {
      await sql`SET LOCAL lock_timeout = '2s'`.execute(trx)
      const identity = await sql<{ actor: string; platform_admin: string; pid: number }>`
        SELECT current_user AS actor, current_setting('app.is_platform_admin', true) AS platform_admin,
          pg_backend_pid() AS pid`.execute(trx)
      expect(identity.rows[0]?.actor).toBe('sara_app')
      expect(identity.rows[0]?.platform_admin).toBe('false')
      await trx.selectFrom('chat_messages').select('id').where('id', '=', messageId).forUpdate().executeTakeFirstOrThrow()
      messageLocked.resolve(identity.rows[0]!.pid)
      await requestThreadLock.promise
      await trx.selectFrom('chat_threads').select('id').where('tenant_id', '=', tenantId)
        .where('id', '=', threadId).forUpdate().executeTakeFirstOrThrow()
      threadLocked.resolve()
    }))
    // Observe an early failure immediately; never strand the controlled lock on a failed assertion.
    void arrival.catch(() => { requestThreadLock.resolve() })
    let turn: Promise<Awaited<ReturnType<ChatTurnLifecycleService['createOrGet']>>> | undefined
    try {
      const arrivalPid = await Promise.race([messageLocked.promise, arrival.then(() => {
        throw new Error('Arrival ended before its source-message lock was acquired')
      })])
      const service = new ChatTurnLifecycleService(runtime, null, { register: async () => undefined } as never, null, false)
      const input = { tenantId, threadId, userMessageId: messageId, requestedByUserId: userId,
        agentId, agentLoopVersion: 'canonical', agentSessionId: null }
      turn = asActor(() => service.createOrGet(input))
      void turn.catch(() => undefined)
      let blockedSource = false
      const deadline = Date.now() + 2500
      do {
        const waiting = await sql<{ waiting: boolean }>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND ${arrivalPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%for key share of "chat_messages"%'
        ) AS waiting`.execute(admin)
        blockedSource = waiting.rows[0]?.waiting === true
        if (!blockedSource) await delay(10)
      } while (!blockedSource && Date.now() < deadline)
      expect(blockedSource, 'Actual createOrGet must wait at source KEY SHARE, before any thread FK lock').toBe(true)
      requestThreadLock.resolve()
      await Promise.race([threadLocked.promise, arrival])
      await arrival
      const created = await turn
      expect((await asActor(() => service.createOrGet(input))).id).toBe(created.id)
      const rows = await admin.selectFrom('chat_turn').select('id').where('tenant_id', '=', tenantId)
        .where('user_message_id', '=', messageId).execute()
      expect(rows.map(row => row.id)).toEqual([created.id])
      const after = await sql<{ deadlocks: string }>`SELECT deadlocks::text AS deadlocks
        FROM pg_stat_database WHERE datname = current_database()`.execute(admin)
      expect(after.rows[0]?.deadlocks).toBe(before.rows[0]?.deadlocks)
    } finally {
      requestThreadLock.resolve()
      await Promise.allSettled([arrival, ...(turn ? [turn] : [])])
    }
  })
})

/** A chat with one user message and its session, as it stands when the next message arrives. */
async function chatWithSession() {
  const thread = randomUUID(), session = randomUUID(), message = randomUUID()
  await admin.insertInto('chat_threads').values({ id: thread, tenant_id: tenantId,
    owner_user_id: userId, visibility: 'private', title: 'Controlled chat row lock order' } as never).execute()
  await admin.insertInto('agent_session').values({ id: session, tenant_id: tenantId, session_type: 'chat',
    source_entity_type: 'chat_thread', source_entity_id: thread, agent_id: agentId, status: 'active' } as never).execute()
  await admin.updateTable('chat_threads').set({ last_agent_session_id: session }).where('id', '=', thread).execute()
  await admin.insertInto('chat_messages').values({ id: message, thread_id: thread, role: 'user',
    content: 'Synthetic isolated message; no provider work requested.' } as never).execute()
  lockOrderThreads.push({ thread, session })
  return { thread, session, message }
}

/**
 * `first` takes its first locks and waits. `second`, which opens its own transaction, then runs until it
 * ends or waits for `first`, and `first` goes on. In the order before the correction this is a deadlock;
 * both must commit.
 */
async function bothCommit(
  first: { open: (trx: Kysely<Database>) => Promise<unknown>; goOn: (trx: Kysely<Database>) => Promise<unknown> },
  second: () => Promise<unknown>,
) {
  const opened = signal<number>(), go = signal()
  const one = asActor(() => runtime.transaction().execute(async trx => {
    await sql`SET LOCAL lock_timeout = '5s'`.execute(trx)
    const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)
    await first.open(trx)
    opened.resolve(rows[0]!.pid)
    await go.promise
    await first.goOn(trx)
  }))
  void one.catch(() => undefined)
  const holder = await Promise.race([opened.promise, one.then(() => { throw new Error('first ended early') })])
  let ended = false
  const two = asActor(second).finally(() => { ended = true })
  void two.catch(() => undefined)
  try {
    const deadline = Date.now() + 2500
    while (!ended && Date.now() < deadline) {
      const { rows } = await sql<{ waiting: boolean }>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND ${holder} = ANY(pg_blocking_pids(pid))) AS waiting`.execute(admin)
      if (rows[0]?.waiting) break
      await delay(10)
    }
  } finally { go.resolve() }
  const results = await Promise.allSettled([one, two])
  expect(results.map(result => result.status === 'fulfilled' ? 'committed'
    : (result.reason as { code?: string }).code ?? String(result.reason))).toEqual(['committed', 'committed'])
  return results[1].status === 'fulfilled' ? results[1].value : undefined
}

const inTransaction = (work: (trx: Kysely<Database>) => Promise<unknown>) => () => runtime.transaction().execute(async trx => {
  await sql`SET LOCAL lock_timeout = '5s'`.execute(trx)
  await work(trx)
})

const scope = (trx: Kysely<Database>) => agentSessionScope(tenantId, trx)
const startStatus = (trx: Kysely<Database>, thread: string, session: string) => trx.updateTable('chat_threads')
  .set({ agent_status: 'processing', agent_status_updated_at: new Date(), last_agent_session_id: session,
    last_agent_run_id: null, updated_at: new Date() })
  .where('tenant_id', '=', tenantId).where('id', '=', thread).execute()
const writeMessage = (trx: Kysely<Database>, thread: string, session: string, turn: string | null = null) =>
  trx.insertInto('chat_messages').values({ id: randomUUID(), thread_id: thread, role: turn ? 'system' : 'assistant',
    content: 'Synthetic.', agent_session_id: session, chat_turn_id: turn } as never).execute()

describe('actual Postgres chat row lock order', () => {
  it('accepts the next message while a run starts in the same moment', async () => {
    const chat = await chatWithSession()
    await bothCommit({
      open: trx => lockAgentSession(scope(trx), chat.session),
      goOn: trx => startStatus(trx, chat.thread, chat.session),
    }, inTransaction(trx => new ChatService(trx).createMessage(chat.thread, tenantId, { role: 'user',
      content: 'The next message.', reasoning_content: null, used_snippets: [], sources: [] }, userId,
      { preloadedThread: { id: chat.thread, tenant_id: tenantId }, trustedSender: { class: 'owner' } })))
  })

  // The message source reader holds the thread and then writes a row of the session.
  const sourceThenBlock = (chat: { thread: string; session: string; message: string }) => ({
    open: (trx: Kysely<Database>) => new KyselyChatAtomicUnitCanonicalSourceReader(trx)
      .readCurrentMessage({ tenantId, userId, messageId: chat.message }),
    goOn: (trx: Kysely<Database>) => keepConversation(trx, { tenantId, sessionId: chat.session }, '{}'),
  })

  it('lets a writer that holds the session write a message beside a context block written under the thread lock', async () => {
    const chat = await chatWithSession()
    await bothCommit(sourceThenBlock(chat), inTransaction(async trx => {
      await lockAgentSession(scope(trx), chat.session)
      await writeMessage(trx, chat.thread, chat.session)
    }))
  })

  it('lets a run that holds the session set the thread status beside a context block written under the thread lock', async () => {
    const chat = await chatWithSession()
    await bothCommit(sourceThenBlock(chat), inTransaction(async trx => {
      await lockAgentSession(scope(trx), chat.session)
      await startStatus(trx, chat.thread, chat.session)
    }))
  })

  it('lets a writer that holds the session refer to a turn that its terminalization holds', async () => {
    const chat = await chatWithSession()
    const service = new ChatTurnLifecycleService(runtime, null, { register: async () => undefined } as never, null, false)
    const turn = await asActor(() => service.createOrGet({ tenantId, threadId: chat.thread, userMessageId: chat.message,
      requestedByUserId: userId, agentId, agentLoopVersion: 'canonical', agentSessionId: chat.session }))
    await bothCommit({
      open: trx => lockHandoffTurn(scope(trx), { threadId: chat.thread, turnId: turn.id }),
      goOn: trx => lockAgentSession(scope(trx), chat.session),
    }, inTransaction(async trx => {
      await lockAgentSession(scope(trx), chat.session)
      await writeMessage(trx, chat.thread, chat.session, turn.id)
    }))
  })

  it('lets a memory write take its source message beside a discovery that holds the thread', async () => {
    const chat = await chatWithSession()
    await admin.insertInto('object_ref').values({ id: randomUUID(), tenant_id: tenantId, object_type: 'chat_message',
      object_id: chat.message, source_kind: 'user_created', source_hash: 'a'.repeat(64), no_ai_usage: false } as never)
      .onConflict(conflict => conflict.doNothing()).execute()
    const reference = (trx: Kysely<Database>) => trx.selectFrom('object_ref').select('id').where('tenant_id', '=', tenantId)
      .where('object_type', '=', 'chat_message').where('object_id', '=', chat.message)
    // Discovery (readSelected): the thread FOR SHARE first, then the references.
    await bothCommit({
      open: trx => trx.selectFrom('chat_threads').select('id').where('tenant_id', '=', tenantId)
        .where('id', '=', chat.thread).forShare().execute(),
      goOn: trx => reference(trx).orderBy('id').forNoKeyUpdate().execute(),
    }, () => chatMemoryPassTransaction(runtime, async trx => {
      await sql`SET LOCAL lock_timeout = '5s'`.execute(trx)
      await trx.updateTable('object_ref').set({ updated_at: new Date() }).where('tenant_id', '=', tenantId)
        .where('object_type', '=', 'chat_message').where('object_id', '=', chat.message).execute()
      await new KyselyChatAtomicUnitCanonicalSourceReader(trx).readCurrentMessage({ tenantId, userId, messageId: chat.message })
    }))
  })

  // The source readers ask for a membership; the shared fixtures have the profile only.
  async function withMembership() {
    const member = await admin.selectFrom('user_roles').select('role')
      .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()
    if (member) return
    await admin.insertInto('user_roles').values({ tenant_id: tenantId, user_id: userId, role: 'admin' } as never).execute()
    onTestFinished(async () => {
      await admin.deleteFrom('user_roles').where('tenant_id', '=', tenantId).where('user_id', '=', userId).execute()
    })
  }

  it('registers the next message while a memory write of the same chat checks the thread before its commit', async () => {
    await withMembership()
    const chat = await chatWithSession(), next = randomUUID()
    await admin.insertInto('chat_messages').values({ id: next, thread_id: chat.thread, role: 'user',
      content: 'The next synthetic message.' } as never).execute()
    const register = (db: Kysely<Database>, messageId: string) =>
      registerCanonicalChatMessageSource(db, { tenantId, userId, messageId })
    const written = signal<number>(), go = signal()
    // The memory write: its first reference takes the tenant's revision row, its commit check the thread.
    const memory = asActor(() => chatMemoryPassTransaction(runtime, async trx => {
      await sql`SET LOCAL lock_timeout = '5s'`.execute(trx)
      const { rows } = await sql<{ pid: number }>`SELECT pg_backend_pid() AS pid`.execute(trx)
      expect(await register(trx, chat.message)).toMatchObject({ ok: true })
      written.resolve(rows[0]!.pid)
      await go.promise
    }))
    void memory.catch(() => undefined)
    const holder = await Promise.race([written.promise, memory.then(() => { throw new Error('memory write ended early') })])
    let ended = false
    const arrival = asActor(() => register(runtime, next)).finally(() => { ended = true })
    void arrival.catch(() => undefined)
    try {
      const deadline = Date.now() + 2500
      while (!ended && Date.now() < deadline) {
        const { rows } = await sql<{ waiting: boolean }>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND ${holder} = ANY(pg_blocking_pids(pid))) AS waiting`.execute(admin)
        if (rows[0]?.waiting) break
        await delay(10)
      }
    } finally { go.resolve() }
    const results = await Promise.allSettled([memory, arrival])
    expect(results.map(result => result.status === 'fulfilled' ? 'committed'
      : (result.reason as { code?: string }).code ?? String(result.reason))).toEqual(['committed', 'committed'])
  })

  /** A turn whose run is under way, as it stands when the run ends. */
  async function runningTurn(status: 'running' | 'background' = 'running') {
    const chat = await chatWithSession()
    const service = new ChatTurnLifecycleService(runtime, null, { register: async () => undefined } as never, null, false)
    const turn = await asActor(() => service.createOrGet({ tenantId, threadId: chat.thread, userMessageId: chat.message,
      requestedByUserId: userId, agentId, agentLoopVersion: 'canonical', agentSessionId: chat.session }))
    const run = randomUUID(), now = new Date()
    await admin.insertInto('agent_session_run').values({ id: run, tenant_id: tenantId, session_id: chat.session,
      run_type: 'chat', execution_mode: 'live', agent_loop_version: 'canonical', chat_turn_id: turn.id,
      started_at: now, created_at: now, updated_at: now, lease_owner: 'lock-order-test', lease_generation: 1,
      lease_expires_at: new Date(now.getTime() + 60_000) } as never).execute()
    await admin.updateTable('agent_session').set({ active_run_id: run, lock_status: 'processing' })
      .where('id', '=', chat.session).execute()
    await admin.updateTable('chat_turn').set({ status, active_run_id: run }).where('id', '=', turn.id).execute()
    return { chat, service, turn: turn.id, run }
  }

  it('ends a turn beside the chunk preparation of its question and a memory write of the chat', async () => {
    await withMembership()
    const { chat, service, turn, run } = await runningTurn()
    const source = await asActor(() => registerCanonicalChatMessageSource(runtime, { tenantId, userId, messageId: chat.message }))
    if (!source.ok) throw new Error(source.issue)
    const other = randomUUID()
    await admin.insertInto('chat_messages').values({ id: other, thread_id: chat.thread, role: 'user',
      content: 'Another synthetic message.' } as never).execute()
    const blockedIn = async (statement: string, ended: () => boolean) => {
      const deadline = Date.now() + 2500
      while (!ended() && Date.now() < deadline) {
        const { rows } = await sql<{ waiting: boolean }>`SELECT EXISTS (SELECT 1 FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE ${`${statement}%`}) AS waiting`.execute(admin)
        if (rows[0]?.waiting) return
        await delay(10)
      }
    }
    const written = signal(), go = signal()
    // The memory write holds the tenant's revision row and will check the thread before its commit.
    const memory = asActor(() => chatMemoryPassTransaction(runtime, async trx => {
      await sql`SET LOCAL lock_timeout = '5s'`.execute(trx)
      expect(await registerCanonicalChatMessageSource(trx, { tenantId, userId, messageId: other })).toMatchObject({ ok: true })
      written.resolve()
      await go.promise
    }))
    void memory.catch(() => undefined)
    await Promise.race([written.promise, memory.then(() => { throw new Error('memory write ended early') })])
    let prepared = false, ended = false
    // The chunk writer holds the question and wants the revision row.
    const chunks = asActor(() => new PreparedChunkService(runtime).prepare({ tenantId,
      objectRefId: source.objectRefId, sourceHash: source.sourceHash })).finally(() => { prepared = true })
    void chunks.catch(() => undefined)
    let answer: ReturnType<typeof service.finalizeAssistantReply> | undefined
    try {
      await blockedIn('insert into "rag_chunk"', () => prepared)
      // The turn ending writes the reply (the thread) and updates the turn, which checks the question again.
      answer = asActor(() => service.finalizeAssistantReply({ tenantId, turnId: turn, sessionId: chat.session,
        runId: run, content: 'Synthetic answer.' })).finally(() => { ended = true })
      void answer.catch(() => undefined)
      await blockedIn('update "chat_turn"', () => ended)
    } finally { go.resolve() }
    const results = await Promise.allSettled([memory, chunks, answer!])
    expect(results.map(result => result.status === 'fulfilled' ? 'committed'
      : (result.reason as { code?: string }).code ?? String(result.reason))).toEqual(['committed', 'committed', 'committed'])
  })

  // Any writer of the session row holds it like this and may go on to the thread.
  const sessionThenThread = (chat: { thread: string; session: string }) => ({
    open: (trx: Kysely<Database>) => trx.updateTable('agent_session').set({ updated_at: new Date() })
      .where('id', '=', chat.session).execute(),
    goOn: (trx: Kysely<Database>) => startStatus(trx, chat.thread, chat.session),
  })

  it('writes the final answer of a run beside a writer that holds the session', async () => {
    const { chat, service, turn, run } = await runningTurn()
    const ended = await bothCommit(sessionThenThread(chat), () => service.finalizeAssistantReply({ tenantId,
      turnId: turn, sessionId: chat.session, runId: run, content: 'Synthetic answer.' }))
    expect(ended).toMatchObject({ kind: 'created' })
  })

  it('writes a background result beside a writer that holds the session', async () => {
    const { chat, service, turn, run } = await runningTurn('background')
    const ended = await bothCommit(sessionThenThread(chat), () => service.finalizeBackgroundDependencyResult({ tenantId,
      turnId: turn, sessionId: chat.session, originRunId: run, dependencyType: 'workplanner',
      dependencyRunId: randomUUID(), brokerRunId: null, content: 'Synthetic result.' }))
    expect(ended).toMatchObject({ kind: 'created' })
  })

  it('writes the failure of a run beside a writer that holds the session', async () => {
    const { chat, service, turn, run } = await runningTurn()
    const ended = await bothCommit(sessionThenThread(chat), () => service.finalizeFailure({ tenantId,
      threadId: chat.thread, turnId: turn, sessionId: chat.session, runId: run, reason: 'worker_failed',
      message: 'Synthetic failure.' }))
    expect(ended).toMatchObject({ kind: 'created' })
  })

  it('writes the failure of a run beside a step write that holds the session and wants the run', async () => {
    const { chat, service, turn, run } = await runningTurn()
    const ended = await bothCommit({
      open: trx => lockAgentSession(scope(trx), chat.session),
      goOn: trx => lockAgentSessionRun(scope(trx), chat.session, run),
    }, () => service.finalizeFailure({ tenantId, threadId: chat.thread, turnId: turn, sessionId: chat.session,
      runId: run, reason: 'worker_failed', message: 'Synthetic failure.' }))
    expect(ended).toMatchObject({ kind: 'created' })
  })
})
