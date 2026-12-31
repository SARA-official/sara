import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { env } from '../../config/env'
import type { Database } from '../../config/database'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { withSessionWakeCause, loadDueSessionWakeCausesForRun, loadOldestPendingSessionWakeCause,
  acknowledgeSessionWakeCausesForDurableRunOutcome } from '../../ai-employees/canonical/runtime/SessionWakeInbox'
import { claimPresentationCompletionWake, lockPresentationCompletionMessage,
  commitPresentationCompletionMessage, recoverPresentationCompletionWakes } from './PresentationCompletionDeliveryService'
import { AiEmployeeChatRunRecoveryService, hasUnexpiredChatProviderAttempt } from '../AiEmployeeChatRunRecoveryService'
import { listRecoveryPresentationSessionsPage, agentSessionScope } from '../../db/repositories/agentSession'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'
import { createKyselyAudioPresentationJobStore } from '../audio-presentation/audioPresentationJob'

describe('presentation completion job receipt (isolated PostgreSQL)', () => {
  let db: Kysely<Database>
  const tenants: string[] = []
  let fixture: { tenant: string; session: string; run: string; thread: string; job: string; sourceRun: string; user: string; cause: string; now: Date }
  const authority = () => ({ tenantId: fixture.tenant, turnId: '', sessionId: fixture.session,
    runId: fixture.run, toolCallId: 'writer', leaseOwner: 'box9-test', leaseGeneration: 1 })
  const receipt = async () => (await db.selectFrom('ai_knowledge_job').select('metadata_json')
    .where('id', '=', fixture.job).executeTakeFirstOrThrow()).metadata_json.presentation_completion_delivery
  const cause = async () => db.selectFrom('agent_session_pending_event')
    .select(['id', 'session_id', 'event_payload', 'created_at']).where('id', '=', fixture.cause).executeTakeFirstOrThrow()
  const claim = async () => db.transaction().execute(async trx => {
    await trx.selectFrom('agent_session').select('id').where('id', '=', fixture.session).forUpdate().executeTakeFirstOrThrow()
    return claimPresentationCompletionWake(trx, { tenantId: fixture.tenant,
      sessionId: fixture.session, runId: fixture.run, cause: await cause(), now: fixture.now })
  })
  const recover = () => recoverPresentationCompletionWakes(db, { tenantId: fixture.tenant,
    sessionId: fixture.session, runId: fixture.run, now: fixture.now })
  const finish = async (reason = 'stale_progress_timeout') => db.updateTable('agent_session_run')
    .set({ finished_at: fixture.now, stop_reason: reason }).where('id', '=', fixture.run).execute()
  const nextRun = async () => {
    fixture.now = new Date(fixture.now.getTime() + 5000)
    fixture.run = randomUUID()
    await db.insertInto('agent_session_run').values({ id: fixture.run, tenant_id: fixture.tenant,
      session_id: fixture.session, run_type: 'heartbeat', execution_mode: 'native', agent_loop_version: 'canonical',
      started_at: fixture.now, created_at: fixture.now, updated_at: fixture.now,
      lease_owner: 'box9-test', lease_generation: 1, lease_expires_at: new Date(fixture.now.getTime() + 60_000) } as never).execute()
    await db.updateTable('agent_session').set({ status: 'active', active_run_id: fixture.run })
      .where('id', '=', fixture.session).execute()
  }
  const write = async (fail = false) => db.transaction().execute(async trx => {
    const fence = await lockPresentationCompletionMessage(trx, { tenantId: fixture.tenant,
      threadId: fixture.thread, authority: authority(), now: fixture.now })
    if (!fence) throw new Error('No completion fence')
    if (fence.existingMessageId) return fence.existingMessageId
    const messageId = randomUUID()
    await trx.insertInto('chat_messages').values({ id: messageId, thread_id: fixture.thread,
      role: 'assistant', content: 'Model-authored completion fixture', agent_session_id: fixture.session,
      agent_session_run_id: fixture.run, created_at: fixture.now } as never).execute()
    await commitPresentationCompletionMessage(trx, { tenantId: fixture.tenant,
      sessionId: fixture.session, runId: fixture.run, messageId, fence, now: fixture.now })
    if (fail) throw new Error('Simulated persistence rollback')
    return messageId
  })

  beforeAll(() => { db = createTestDb() })
  beforeEach(async () => {
    const user = (await sql<{ id: string }>`select id from auth.users order by created_at limit 1`.execute(db)).rows[0]!
    fixture = { tenant: randomUUID(), session: randomUUID(), run: randomUUID(), thread: randomUUID(),
      job: randomUUID(), sourceRun: randomUUID(), user: user.id, cause: randomUUID(), now: new Date() }
    tenants.push(fixture.tenant)
    await ensureTenant(db, fixture.tenant)
    const agent = randomUUID()
    await db.insertInto('agent').values({ id: agent, tenant_id: fixture.tenant, name: 'box9-test',
      agent_key: `box9-${agent}`, display_name: 'BOX9 test', role: 'communicator', status: 'active',
      created_by: 'system' } as never).execute()
    await db.insertInto('chat_threads').values({ id: fixture.thread, tenant_id: fixture.tenant,
      owner_user_id: fixture.user, title: 'BOX9 isolated completion fixture' } as never).execute()
    await db.insertInto('agent_session').values({ id: fixture.session, tenant_id: fixture.tenant,
      session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: fixture.thread,
      agent_id: agent, status: 'active', active_run_id: fixture.run, next_recheck_at: fixture.now } as never).execute()
    await db.insertInto('agent_session_run').values({ id: fixture.run, tenant_id: fixture.tenant,
      session_id: fixture.session, run_type: 'heartbeat', execution_mode: 'native', agent_loop_version: 'canonical',
      started_at: fixture.now, created_at: fixture.now, updated_at: fixture.now,
      lease_owner: 'box9-test', lease_generation: 1, lease_expires_at: new Date(fixture.now.getTime() + 60_000) } as never).execute()
    await db.insertInto('ai_knowledge_job').values({ id: fixture.job, tenant_id: fixture.tenant,
      user_id: fixture.user, entity_id: randomUUID(), job_type: 'audio_presentation', status: 'partial', metadata_json: JSON.stringify({
        schema: 'audio-presentation-job.v1',
        origin: { kind: 'chat', session_id: fixture.session, run_id: fixture.sourceRun, conversation_id: fixture.thread },
        notified: 'partial', artifact: { card_posted: true }, chat_delivery: { state: 'queued', reason: null },
        presentation_completion_delivery: { run_ids: [], message_id: null, state: 'pending' },
      }) } as never).execute()
    await db.insertInto('agent_session_pending_event').values({ id: fixture.cause, tenant_id: fixture.tenant,
      session_id: fixture.session, event_type: 'session.presentation_finished',
      event_payload: withSessionWakeCause({ job_id: fixture.job, outcome: 'partial', thread_id: fixture.thread,
        source_run_id: fixture.sourceRun, requested_by_user_id: fixture.user }, {
        causeId: fixture.cause, tenantId: fixture.tenant, sessionId: fixture.session,
        sourceRunId: fixture.sourceRun, reason: 'presentation.finished', availableAt: fixture.now }),
      created_at: new Date(fixture.now.getTime() - 1000), processed_at: null } as never).execute()
  })
  afterAll(async () => {
    for (const tenant of tenants) {
      // Fixture-owned rows only; the runner provides a disposable isolated database.
      await db.deleteFrom('ai_provider_attempt_outcome').where('tenant_id', '=', tenant).execute()
      await db.deleteFrom('ai_provider_attempt').where('tenant_id', '=', tenant).execute()
      await db.deleteFrom('ai_knowledge_job').where('tenant_id', '=', tenant).execute()
      await db.deleteFrom('chat_threads').where('tenant_id', '=', tenant).execute()
      await db.deleteFrom('agent_session').where('tenant_id', '=', tenant).execute()
      await db.deleteFrom('agent').where('tenant_id', '=', tenant).execute()
      await db.deleteFrom('tenant').where('id', '=', tenant).execute()
    }
    await db.destroy()
  })

  it('serializes concurrent writers and duplicate causes by job ID, then acknowledges only the persisted reply', async () => {
    expect(await claim()).toBe(true)
    const original = await cause()
    const duplicateId = randomUUID()
    await db.insertInto('agent_session_pending_event').values({ ...original, id: duplicateId,
      event_payload: { ...original.event_payload, session_wake_cause: {
        ...original.event_payload.session_wake_cause, cause_id: duplicateId } },
      tenant_id: fixture.tenant, event_type: 'session.presentation_finished', processed_at: null } as never).execute()
    await db.insertInto('agent_session_pending_event').values({ ...original, id: randomUUID(),
      event_payload: { ...original.event_payload, outcome: 'failed' },
      tenant_id: fixture.tenant, event_type: 'session.presentation_finished', processed_at: fixture.now } as never).execute()
    const ids = await Promise.all([write(), write()])
    expect(ids[0]).toBe(ids[1])
    const messages = await db.selectFrom('chat_messages').select('id').where('thread_id', '=', fixture.thread).execute()
    expect(messages).toHaveLength(1)
    expect((await receipt()).message_id).toBe(ids[0])
    const store = createKyselyAudioPresentationJobStore(db)
    await store.mutate(fixture.tenant, fixture.job, current => ({ state: { ...current.state, notified: 'partial' }, now: fixture.now }))
    expect((await receipt()).message_id).toBe(ids[0])
    await sql`UPDATE ai_knowledge_job SET metadata_json = jsonb_set(metadata_json, '{notified}', 'null'::jsonb, false)
      WHERE id = ${fixture.job}`.execute(db)
    expect((await receipt()).message_id).toBe(ids[0])
    await finish('chat_message_create')
    const acknowledged = await acknowledgeSessionWakeCausesForDurableRunOutcome({ db,
      tenantId: fixture.tenant, sessionId: fixture.session, runId: fixture.run,
      applications: [{ causeId: fixture.cause, iteration: 1 }] })
    expect(acknowledged.causeIds).toEqual([fixture.cause])
  })

  it('rolls the job receipt back with failed message persistence and permits one successor write', async () => {
    await claim()
    await expect(write(true)).rejects.toThrow('Simulated persistence rollback')
    expect((await receipt()).message_id).toBeNull()
    expect(await db.selectFrom('chat_messages').select('id').where('thread_id', '=', fixture.thread).execute()).toHaveLength(0)
    await finish('chat_reply_persistence_failed')
    await recover()
    await nextRun()
    await claim()
    expect(await write()).toBeTruthy()
    expect((await receipt()).run_ids).toHaveLength(2)
  })

  it('does not acknowledge an empty terminal outcome, rearms after failures and exhausts exactly three runs', async () => {
    await claim()
    await claim()
    expect((await receipt()).run_ids).toHaveLength(1)
    const oldRun = fixture.run
    for (let attempt = 1; attempt <= 3; attempt++) {
      await finish(attempt === 1 ? 'stale_progress_timeout' : attempt === 2 ? 'runtime_timeout' : 'RUN_LEASE_LOST')
      const acknowledged = await acknowledgeSessionWakeCausesForDurableRunOutcome({ db,
        tenantId: fixture.tenant, sessionId: fixture.session, runId: fixture.run,
        applications: [{ causeId: fixture.cause, iteration: 1 }] })
      expect(acknowledged.causeIds).toEqual([])
      await recover()
      await recover()
      const session = await db.selectFrom('agent_session').selectAll().where('id', '=', fixture.session).executeTakeFirstOrThrow()
      if (attempt < 3) {
        expect(session.next_recheck_at!.getTime()).toBe(fixture.now.getTime() + 2000 * 2 ** (attempt - 1))
        expect(session.status).toBe('yielding')
        await nextRun()
        await claim()
      } else {
        expect((await receipt()).state).toBe('exhausted')
        expect(session.next_recheck_at).toBeNull()
      }
    }
    const state = (await db.selectFrom('ai_knowledge_job').select('metadata_json').where('id', '=', fixture.job).executeTakeFirstOrThrow()).metadata_json
    expect(state.notified).toBe('partial')
    expect(state.artifact.card_posted).toBe(true)
    const events = await db.selectFrom('agent_session_event').select('event_type').where('session_id', '=', fixture.session).execute()
    expect(events.filter(row => row.event_type === 'presentation.completion_attempt')).toHaveLength(3)
    expect(events.filter(row => row.event_type === 'presentation.completion_rearmed')).toHaveLength(2)
    expect(events.filter(row => row.event_type === 'presentation.completion_exhausted')).toHaveLength(1)
    await expect(lockPresentationCompletionMessage(db, { tenantId: fixture.tenant, threadId: fixture.thread,
      authority: { ...authority(), runId: oldRun }, now: fixture.now })).rejects.toThrow('RUN_FENCED')
  })

  it('preserves a legitimate earlier user wake and refuses a live, foreign or cancelled session', async () => {
    await claim()
    expect(await recover()).toBe(false)
    await expect(lockPresentationCompletionMessage(db, { tenantId: randomUUID(), threadId: fixture.thread,
      authority: authority(), now: fixture.now })).rejects.toThrow('RUN_FENCED')
    await finish()
    const userCause = randomUUID()
    await db.insertInto('agent_session_pending_event').values({ id: userCause, tenant_id: fixture.tenant,
      session_id: fixture.session, event_type: 'chat.message.created', processed_at: null,
      event_payload: withSessionWakeCause({ message_id: randomUUID() }, { causeId: userCause,
        tenantId: fixture.tenant, sessionId: fixture.session, sourceRunId: null,
        reason: 'chat.message.created', availableAt: fixture.now }) } as never).execute()
    await recover()
    const session = await db.selectFrom('agent_session').select('next_recheck_at').where('id', '=', fixture.session).executeTakeFirstOrThrow()
    expect(session.next_recheck_at!.getTime()).toBe(fixture.now.getTime())
    expect((await db.selectFrom('agent_session_pending_event').select('processed_at').where('id', '=', userCause).executeTakeFirstOrThrow()).processed_at).toBeNull()
    await db.updateTable('agent_session').set({ status: 'cancelled' }).where('id', '=', fixture.session).execute()
    expect(await recover()).toBe(false)
  })

  it('records the actual completion run at the inbox boundary before model dispatch', async () => {
    const loaded = await loadDueSessionWakeCausesForRun({ db, tenantId: fixture.tenant,
      sessionId: fixture.session, runId: fixture.run, runLeaseOwner: 'box9-test', runLeaseGeneration: 1,
      now: () => fixture.now })
    expect(loaded.outcome).toBe('ready')
    expect((await receipt()).run_ids).toEqual([fixture.run])
  })

  it('defers watchdog terminalization only inside this run and tenant provider deadline, then rearms without chat text', async () => {
    await claim()
    const attempt = randomUUID()
    await db.insertInto('ai_provider_attempt').values({ id: attempt, idempotency_key: `box9-${attempt}`,
      tenant_id: fixture.tenant, actor_kind: 'system', logical_request_id: attempt,
      run_id: fixture.run, workload: 'chat', runtime_key: 'test', lane: 'chat',
      provider: 'test', resolved_provider: 'test', requested_model: 'test', resolved_model: 'test',
      protocol: 'chat', endpoint_fingerprint: 'a'.repeat(64), stream_requested: false,
      started_at: fixture.now, deadline_at: new Date(fixture.now.getTime() + 60_000) } as never).execute()
    expect(await hasUnexpiredChatProviderAttempt(db, fixture.tenant, fixture.run, fixture.now)).toBe(true)
    expect(await hasUnexpiredChatProviderAttempt(db, fixture.tenant, randomUUID(), fixture.now)).toBe(false)
    expect(await hasUnexpiredChatProviderAttempt(db, randomUUID(), fixture.run, fixture.now)).toBe(false)
    expect(await hasUnexpiredChatProviderAttempt(db, fixture.tenant, fixture.run,
      new Date(fixture.now.getTime() + 60_000))).toBe(false)
    const recovery = new AiEmployeeChatRunRecoveryService(db)
    expect(await recovery.finalizeChatRun({ tenantId: fixture.tenant, threadId: fixture.thread,
      sessionId: fixture.session, runId: fixture.run, reason: 'stale_progress_timeout' })).toBe(false)
    expect((await db.selectFrom('agent_session_run').select('finished_at').where('id', '=', fixture.run).executeTakeFirstOrThrow()).finished_at).toBeNull()
    await db.insertInto('ai_provider_attempt_outcome').values({ attempt_id: attempt, tenant_id: fixture.tenant,
      terminal_status: 'timed_out', ended_at: fixture.now, latency_ms: 120_000,
      usage_parser_version: 'test', usage_quality: 'unknown' } as never).execute()
    expect(await hasUnexpiredChatProviderAttempt(db, fixture.tenant, fixture.run, fixture.now)).toBe(false)
    expect(await recovery.finalizeChatRun({ tenantId: fixture.tenant, threadId: fixture.thread,
      sessionId: fixture.session, runId: fixture.run, reason: 'stale_progress_timeout' })).toBe(true)
    expect((await receipt()).state).toBe('pending')
    expect(await db.selectFrom('chat_messages').select('id').where('thread_id', '=', fixture.thread).execute()).toHaveLength(0)
  })

  it('never counts an unrelated timer or another job reply as legacy delivery; Root can import exact failed history', async () => {
    await sql`UPDATE ai_knowledge_job SET metadata_json = metadata_json - 'presentation_completion_delivery'
      WHERE id = ${fixture.job}`.execute(db)
    const timerRun = randomUUID(), otherJob = randomUUID(), otherMessage = randomUUID()
    await db.insertInto('agent_session_run').values({ id: timerRun, tenant_id: fixture.tenant,
      session_id: fixture.session, run_type: 'heartbeat', execution_mode: 'native', stop_reason: 'chat_message_create',
      started_at: new Date(fixture.now.getTime() - 500), finished_at: fixture.now } as never).execute()
    await db.insertInto('chat_messages').values({ id: otherMessage, thread_id: fixture.thread,
      role: 'assistant', content: 'Another presentation reply', agent_session_id: fixture.session,
      agent_session_run_id: timerRun } as never).execute()
    await db.insertInto('agent_session_step').values({ id: randomUUID(), tenant_id: fixture.tenant,
      session_id: fixture.session, run_id: timerRun, step_index: 1, tool_call_id: 'other-job',
      tool_key: 'chat_message_create', handler_kind: 'tool', latency_ms: 0, result_status: 'success',
      normalized_input_json: { presentation_fact_mentions: [{ job_id: otherJob }] },
      result_json: { tool_result: JSON.stringify({ status: 'success', message: { id: otherMessage } }) } } as never).execute()
    expect(await claim()).toBe(false)
    expect(await receipt()).toMatchObject({ run_ids: [], message_id: null, state: 'blocked' })
    expect(await loadOldestPendingSessionWakeCause({ db, tenantId: fixture.tenant, sessionId: fixture.session })).toBeNull()
    await finish()
    expect(await recover()).toBe(false)
    expect(await recoverPresentationCompletionWakes(db, { tenantId: fixture.tenant, sessionId: fixture.session,
      runId: fixture.run, jobId: fixture.job, verifiedLegacyRunIds: [fixture.run], now: fixture.now })).toBe(true)
    expect(await receipt()).toMatchObject({ run_ids: [fixture.run], message_id: null, state: 'pending' })
  })

  it('adopts a legacy DOCX successor only from this job annotated writer step and exact persisted message ID', async () => {
    await sql`UPDATE ai_knowledge_job SET metadata_json = metadata_json - 'presentation_completion_delivery'
      WHERE id = ${fixture.job}`.execute(db)
    const firstRun = randomUUID(), deliveredMessage = randomUUID()
    await db.insertInto('agent_session_run').values({ id: firstRun, tenant_id: fixture.tenant,
      session_id: fixture.session, run_type: 'heartbeat', execution_mode: 'native', stop_reason: 'chat_reply_persistence_failed',
      started_at: new Date(fixture.now.getTime() - 500), finished_at: fixture.now } as never).execute()
    await db.insertInto('chat_messages').values({ id: deliveredMessage, thread_id: fixture.thread,
      role: 'assistant', content: 'Exact legacy reply', agent_session_id: fixture.session,
      agent_session_run_id: fixture.run } as never).execute()
    for (const runId of [firstRun, fixture.run]) await db.insertInto('agent_session_step').values({
      id: randomUUID(), tenant_id: fixture.tenant, session_id: fixture.session, run_id: runId,
      step_index: 1, tool_call_id: 'legacy-writer', tool_key: 'chat_message_create', handler_kind: 'tool', latency_ms: 0,
      result_status: runId === firstRun ? 'error' : 'success',
      normalized_input_json: { presentation_fact_mentions: [{ job_id: fixture.job }] },
      result_json: { tool_result: JSON.stringify(runId === firstRun ? { status: 'error' } :
        { status: 'success', message: { id: deliveredMessage } }) },
    } as never).execute()
    await finish('chat_message_create')
    expect(await recover()).toBe(true)
    expect((await receipt()).run_ids).toEqual([firstRun, fixture.run])
    expect((await receipt()).message_id).toBe(deliveredMessage)
    expect((await receipt()).state).toBe('delivered')
    expect(await claim()).toBe(false)
  })

  it('rolls back every user-turn failure write when a provider starts after the watchdog read', async () => {
    const userMessage = randomUUID(), turnId = randomUUID()
    const session = await db.selectFrom('agent_session').select('agent_id').where('id', '=', fixture.session).executeTakeFirstOrThrow()
    await db.insertInto('chat_messages').values({ id: userMessage, thread_id: fixture.thread,
      role: 'user', content: 'User-turn rollback fixture' } as never).execute()
    await db.insertInto('chat_turn').values({ id: turnId, tenant_id: fixture.tenant,
      thread_id: fixture.thread, user_message_id: userMessage, requested_by_user_id: fixture.user,
      agent_id: session.agent_id, agent_loop_version: 'canonical', agent_session_id: fixture.session,
      active_run_id: fixture.run, status: 'running' } as never).execute()
    await db.updateTable('agent_session_run').set({ chat_turn_id: turnId, run_type: 'manual' })
      .where('id', '=', fixture.run).execute()
    expect(await hasUnexpiredChatProviderAttempt(db, fixture.tenant, fixture.run, fixture.now)).toBe(false)
    const attempt = randomUUID()
    await db.insertInto('ai_provider_attempt').values({ id: attempt, idempotency_key: `box9-race-${attempt}`,
      tenant_id: fixture.tenant, actor_kind: 'system', logical_request_id: attempt,
      run_id: fixture.run, workload: 'chat', runtime_key: 'test', lane: 'chat',
      provider: 'test', resolved_provider: 'test', requested_model: 'test', resolved_model: 'test',
      protocol: 'chat', endpoint_fingerprint: 'a'.repeat(64), stream_requested: false,
      started_at: fixture.now, deadline_at: new Date(fixture.now.getTime() + 60_000) } as never).execute()
    const result = await new ChatTurnLifecycleService(db).finalizeFailure({ tenantId: fixture.tenant,
      threadId: fixture.thread, turnId, sessionId: fixture.session, runId: fixture.run,
      reason: 'stale_progress_timeout', message: 'Tentative failure must never commit' })
    expect(result?.kind).toBe('stale')
    expect((await db.selectFrom('agent_session_run').select('finished_at').where('id', '=', fixture.run).executeTakeFirstOrThrow()).finished_at).toBeNull()
    const turn = await db.selectFrom('chat_turn').select(['status', 'final_message_id']).where('id', '=', turnId).executeTakeFirstOrThrow()
    expect(turn).toEqual({ status: 'running', final_message_id: null })
    expect(await db.selectFrom('chat_messages').select('id').where('thread_id', '=', fixture.thread).where('role', '=', 'assistant').execute()).toHaveLength(0)
    expect((await db.selectFrom('agent_session').select('active_run_id').where('id', '=', fixture.session).executeTakeFirstOrThrow()).active_run_id).toBe(fixture.run)
  })

  it('does not wake a forbidden tenant or a source before cutoff, then rearms the admitted fresh source', async () => {
    await claim()
    await finish()
    await db.updateTable('agent_session').set({ status: 'failed', active_run_id: null, next_recheck_at: null })
      .where('id', '=', fixture.session).execute()
    const cutoffBefore = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    const schedule = async () => (await db.selectFrom('agent_session').select('next_recheck_at')
      .where('id', '=', fixture.session).executeTakeFirstOrThrow()).next_recheck_at
    const recovery = new AiEmployeeChatRunRecoveryService(db)
    try {
      vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
      vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', randomUUID())
      env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = undefined
      await recovery.recoverTerminalPresentationCompletions()
      expect(await schedule()).toBeNull()
      vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', fixture.tenant)
      env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = new Date(fixture.now.getTime() - 60_000).toISOString()
      await db.insertInto('chat_messages').values({ id: randomUUID(), thread_id: fixture.thread,
        role: 'user', content: 'Old source', created_at: new Date(fixture.now.getTime() - 120_000) } as never).execute()
      await recovery.recoverTerminalPresentationCompletions()
      expect(await schedule()).toBeNull()
      await db.insertInto('chat_messages').values({ id: randomUUID(), thread_id: fixture.thread,
        role: 'user', content: 'Fresh source', created_at: fixture.now } as never).execute()
      await recovery.recoverTerminalPresentationCompletions()
      expect(await schedule()).not.toBeNull()
      await db.updateTable('agent_session').set({ next_recheck_at: null }).where('id', '=', fixture.session).execute()
      env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = 'invalid'
      await recovery.recoverTerminalPresentationCompletions()
      expect(await schedule()).toBeNull()
    } finally {
      env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = cutoffBefore
      vi.unstubAllEnvs()
    }
  })

  it('lists a session for completion recovery only while its presentation cause is unprocessed', async () => {
    const listed = async () => (await listRecoveryPresentationSessionsPage(agentSessionScope(fixture.tenant, db), {}))
      .rows.map(row => row.session_id)
    expect(await listed()).toContain(fixture.session)
    await db.updateTable('agent_session_pending_event').set({ processed_at: fixture.now, disposition: 'consumed' })
      .where('id', '=', fixture.cause).execute()
    expect(await listed()).not.toContain(fixture.session)
  })
})
