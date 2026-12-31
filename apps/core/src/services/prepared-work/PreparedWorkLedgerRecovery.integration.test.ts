import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { cleanupTenant, createTestDb, ensureTenant, id, scopedFixtureWrite } from '../../tests/heartbeat/test-fixtures'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

// The registry captures its runtime at import, before the integration fixture opens a connection.
vi.hoisted(() => { process.env.SARA_RUNTIME_ENVIRONMENT = 'demo' })

describe('PreparedWorkLedgerService recovery', () => {
  let db: Kysely<Database>
  let tenantId: string

  beforeEach(async () => {
    db = createTestDb()
    tenantId = id()
    await ensureTenant(db, tenantId)
  })

  afterEach(async () => {
    try {
      await scopedFixtureWrite(db, tenantId, async trx => {
        // Cascaded message deletions invalidate the wiki epoch while its tenant still exists.
        await trx.deleteFrom('chat_threads').where('tenant_id', '=', tenantId).execute()
        await cleanupTenant(trx, tenantId)
      })
    } finally {
      await db.destroy()
    }
  })

  it('retries current work after an expired lease', async () => {
    const ledger = new PreparedWorkLedgerService(db)
    const startedAt = new Date('2026-07-09T00:00:00.000Z')
    const work = await ledger.ensure({
      tenantId,
      lane: 'object.enrich',
      sourceHash: 'source-current',
      jobVersion: 'object-enrich.v1',
      idempotencyKey: `current-${id()}`,
      maxAttempts: 3,
      runAfter: startedAt,
    })
    await ledger.claim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'recovery-test-worker',
      leaseSeconds: 10,
      now: startedAt,
    })

    const recovered = await ledger.recoverExpired({
      tenantId,
      limit: 10,
      now: new Date(startedAt.getTime() + 11_000),
    })

    expect(recovered).toEqual([{ id: work.id, status: 'retry_scheduled' }])
  })

  async function memoryPassFixture() {
    const ledger = new PreparedWorkLedgerService(db)
    const startedAt = new Date('2026-07-09T00:00:00.000Z')
    const after = (seconds: number) => new Date(startedAt.getTime() + seconds * 1000)
    const { id: userId } = (await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY id LIMIT 1`.execute(db)).rows[0]!
    const agentId = id(), threadId = id(), sessionId = id()
    const messageId = id(), replyId = id(), turnId = id(), sourceRunId = id(), passRunId = id()
    await db.insertInto('agent').values({
      id: agentId, tenant_id: tenantId, agent_key: `recovery-${agentId}`, name: 'Recovery fixture',
      display_name: 'Recovery fixture', role: 'communicator', status: 'active', created_by: 'system',
    } as never).execute()
    await db.insertInto('chat_threads').values({
      id: threadId, tenant_id: tenantId, owner_user_id: userId, title: 'TEST memory-pass recovery',
    } as never).execute()
    await db.insertInto('agent_session').values({
      id: sessionId, tenant_id: tenantId, session_type: 'chat', source_entity_type: 'chat_thread',
      source_entity_id: threadId, agent_id: agentId, status: 'idle',
    } as never).execute()
    await db.insertInto('chat_messages').values([
      { id: messageId, thread_id: threadId, role: 'user', content: 'TEST memory-pass source' },
      { id: replyId, thread_id: threadId, role: 'assistant', content: 'TEST memory-pass reply' },
    ] as never).execute()
    await db.insertInto('chat_turn').values({
      id: turnId, tenant_id: tenantId, thread_id: threadId, user_message_id: messageId,
      requested_by_user_id: userId, agent_id: agentId, agent_session_id: sessionId, created_at: startedAt,
      status: 'completed', terminal_reason: 'assistant_reply_persisted', final_message_id: replyId,
      completed_at: startedAt,
    } as never).execute()

    const work = await ledger.ensure({
      tenantId, lane: 'prepared.atomic_unit', requirementKey: null, sourceJobTable: 'chat_turn', sourceJobId: turnId,
      sourceHash: turnId, jobVersion: 'chat_memory_pass', idempotencyKey: `chat-memory-pass:${turnId}`,
      runAfter: startedAt, maxAttempts: 6,
      metrics: { memory_pass: { session_id: sessionId, source_run_id: sourceRunId, pass_run_id: passRunId } },
    })
    await db.updateTable('prepared_job').set({
      status: 'running', attempt: 1, lease_owner: 'test-job-worker', lease_until: after(10), lease_generation: '1',
    }).where('id', '=', work.id).execute()
    await db.insertInto('agent_session_run').values({
      id: passRunId, tenant_id: tenantId, session_id: sessionId, chat_turn_id: turnId,
      run_type: 'system', execution_mode: 'native', agent_loop_version: 'chat-memory-pass.s2f.v1',
      started_at: startedAt, lease_generation: 1, lease_owner: 'test-run-worker', lease_expires_at: after(20),
      tool_scope_snapshot_json: { kind: 'chat_memory_pass', prepared_job_id: work.id, source_run_id: sourceRunId },
    } as never).execute()

    const recover = (now: Date, scopeTenantId = tenantId, lane = 'prepared.atomic_unit') =>
      db.transaction().execute(async trx => {
        await sql`SET LOCAL ROLE sara_app`.execute(trx)
        await sql`SELECT set_config('app.tenant_id', ${scopeTenantId}, true),
          set_config('app.tenant_role', 'tenant_worker', true),
          set_config('app.is_platform_admin', 'false', true)`.execute(trx)
        return new PreparedWorkLedgerService(trx).recoverExpired({
          tenantId: scopeTenantId, preparedJobId: work.id, lanes: [lane],
          limit: 1, now, sourceCutoffAt: after(1),
        })
      })
    const readJob = () => db.selectFrom('prepared_job')
      .select(['status', 'attempt', 'lease_owner', 'lease_until', 'lease_generation', 'error_json'])
      .where('id', '=', work.id).executeTakeFirstOrThrow()
    const readRun = () => db.selectFrom('agent_session_run').selectAll()
      .where('id', '=', passRunId).executeTakeFirstOrThrow()
    const startAttempt = async () => {
      const attemptId = id()
      await db.insertInto('ai_provider_attempt').values({
        id: attemptId, tenant_id: tenantId, idempotency_key: attemptId, actor_kind: 'system',
        logical_request_id: attemptId, run_id: passRunId, workload: 'chat.memory_pass',
        runtime_key: 'canonical_agent.chat', lane: 'chat', provider: 'test', resolved_provider: 'test',
        requested_model: 'test', resolved_model: 'test', protocol: 'chat',
        endpoint_fingerprint: 'a'.repeat(64), started_at: startedAt, deadline_at: after(15),
      } as never).execute()
      return attemptId
    }
    const finishAttempt = (attemptId: string) => db.insertInto('ai_provider_attempt_outcome').values({
      attempt_id: attemptId, tenant_id: tenantId, terminal_status: 'timed_out', ended_at: after(15),
      latency_ms: 15_000, usage_parser_version: 'test',
    } as never).execute()
    const updateRun = () => db.updateTable('agent_session_run').where('id', '=', passRunId)
    const updateJob = () => db.updateTable('prepared_job').where('id', '=', work.id)
    return { work, turnId, after, recover, readJob, readRun, updateRun, updateJob, startAttempt, finishAttempt }
  }

  it('cancels a withdrawn memory pass and closes its exact run in Demo maintenance', async () => {
    const { work, turnId, after, recover, readJob, readRun, updateRun, startAttempt, finishAttempt } =
      await memoryPassFixture()

    // An existing source before the Demo cutoff still follows the normal cutoff.
    expect(await recover(after(21))).toEqual([])
    await db.deleteFrom('chat_turn').where('id', '=', turnId).execute()
    expect(await recover(after(5))).toEqual([])
    expect(await recover(after(11))).toEqual([])
    expect(await recover(after(21), id())).toEqual([])
    expect(await recover(after(21), tenantId, 'prepared.object_enrich')).toEqual([])
    await updateRun().set({ lease_generation: 2 }).execute()
    expect(await recover(after(21))).toEqual([])
    await updateRun().set({ lease_generation: 1 }).execute()

    const attemptId = await startAttempt()
    expect(await recover(after(21))).toEqual([])
    expect(await readJob()).toMatchObject({ status: 'running', lease_owner: 'test-job-worker' })
    expect(await readRun()).toMatchObject({ finished_at: null, stop_reason: null })
    await finishAttempt(attemptId)

    const finishedAt = after(22)
    expect(await recover(finishedAt)).toEqual([{ id: work.id, status: 'cancelled' }])
    const job = await readJob()
    const run = await readRun()
    expect(job).toMatchObject({
      status: 'cancelled', attempt: 1, lease_owner: null, lease_until: null,
      error_json: { code: 'MEMORY_PASS_SOURCE_WITHDRAWN' },
    })
    expect(run).toMatchObject({
      finished_at: finishedAt, stop_reason: 'memory_pass_skipped', lease_owner: null, lease_expires_at: null,
    })
    expect(await recover(after(23))).toEqual([])
    expect(await readJob()).toEqual(job)
    expect(await readRun()).toEqual(run)
  })

  it('cancels only the expired job of an already terminal memory pass', async () => {
    const { work, turnId, after, recover, readJob, readRun, updateRun, updateJob, startAttempt, finishAttempt } =
      await memoryPassFixture()
    const job = await readJob()
    const expired = after(21)
    // The source is older than the Demo cutoff, so only terminal maintenance can select it.
    expect(await recover(expired)).toEqual([])
    await updateRun().set({
      finished_at: after(3), stop_reason: 'memory_pass_awaiting_external_judgment',
    }).execute()
    expect(await recover(expired)).toEqual([])
    await updateRun().set({
      stop_reason: 'memory_pass_completed', decision_state_after: 'done_candidate', lease_expires_at: after(4),
    }).execute()
    expect(await recover(after(5))).toEqual([])
    await updateRun().set({ lease_expires_at: after(20) }).execute()
    expect(await recover(after(11))).toEqual([])
    expect(await recover(expired, id())).toEqual([])
    expect(await recover(expired, tenantId, 'prepared.object_enrich')).toEqual([])

    await updateRun().set({ lease_generation: 2 }).execute()
    expect(await recover(expired)).toEqual([])
    await updateRun().set({ lease_generation: 1 }).execute()
    await updateJob().set({ source_job_id: id() }).execute()
    expect(await recover(expired)).toEqual([])
    await updateJob().set({ source_job_id: turnId }).execute()

    const attemptId = await startAttempt()
    const run = await readRun()
    expect(await recover(expired)).toEqual([])
    expect(await readJob()).toEqual(job)
    expect(await readRun()).toEqual(run)
    await finishAttempt(attemptId)

    expect(await recover(expired)).toEqual([{ id: work.id, status: 'cancelled' }])
    const cancelled = await readJob()
    expect(cancelled).toMatchObject({
      status: 'cancelled', attempt: job.attempt, lease_generation: job.lease_generation,
      lease_owner: null, lease_until: null, error_json: { code: 'MEMORY_PASS_RUN_ALREADY_TERMINAL' },
    })
    expect(await readRun()).toEqual(run)
    expect(await recover(after(22))).toEqual([])
    expect(await readJob()).toEqual(cancelled)
    expect(await readRun()).toEqual(run)
  })

  it('ends the bound system run with a terminally expired pass, never for a retry, newer claim or committed step', async () => {
    const { work, after, recover, readJob, readRun, updateRun, updateJob } = await memoryPassFixture()
    // Arrival after the source, so ordinary recovery (not only maintenance) selects the job.
    const expire = () => new PreparedWorkLedgerService(db).recoverExpired({ tenantId, preparedJobId: work.id, limit: 1, now: after(21) })
    const reset = (attempt: number) => updateJob().set({
      status: 'running', attempt, lease_owner: 'test-job-worker', lease_until: after(10), error_json: null,
    }).execute()
    void recover

    expect(await expire()).toEqual([{ id: work.id, status: 'retry_scheduled' }])
    expect(await readRun()).toMatchObject({ finished_at: null, stop_reason: null })

    await reset(6)
    await updateRun().set({ lease_generation: 2 }).execute()
    expect(await expire()).toEqual([{ id: work.id, status: 'permanent_error' }])
    expect(await readRun()).toMatchObject({ finished_at: null, stop_reason: null })

    await reset(6)
    await updateRun().set({ lease_generation: 1 }).execute()
    const run = await readRun()
    await db.insertInto('agent_session_step').values({
      id: id(), tenant_id: tenantId, session_id: run.session_id, run_id: run.id, step_index: 1,
      tool_call_id: id(), tool_key: 'memory_commit', handler_kind: 'runtime_meta', status: 'completed',
      input_json: {}, normalized_input_json: {},
    } as never).execute()
    expect(await expire()).toEqual([{ id: work.id, status: 'permanent_error' }])
    expect(await readRun()).toMatchObject({ finished_at: null, stop_reason: null })

    await db.deleteFrom('agent_session_step').where('run_id', '=', run.id).execute()
    await reset(6)
    expect(await expire()).toEqual([{ id: work.id, status: 'permanent_error' }])
    expect(await readJob()).toMatchObject({ status: 'permanent_error' })
    expect(await readRun()).toMatchObject({
      finished_at: after(21), stop_reason: 'memory_pass_failed', lease_owner: null,
      error_json: { code: 'MEMORY_PASS_EXECUTION_FAILED', cause_code: 'PREPARED_WORK_LEASE_EXPIRED' },
    })
  })

  it.each(['skip', 'fail', 'expire'])('ends only an open, parked pass after its write receipt on %s', async mode => {
    const { work, after, readRun, updateRun, updateJob } = await memoryPassFixture()
    const ledger = new PreparedWorkLedgerService(db)
    const claim = { tenantId, preparedJobId: work.id, workerId: 'test-job-worker', leaseGeneration: 2 }
    const run = await readRun()
    await db.insertInto('agent_session_step').values({
      id: id(), tenant_id: tenantId, session_id: run.session_id, run_id: run.id, step_index: 1,
      tool_call_id: id(), tool_key: 'memory_commit', handler_kind: 'runtime_meta', status: 'completed',
      input_json: {}, normalized_input_json: {},
    } as never).execute()
    const settle = async (jobs: string[]) => {
      await updateJob().set({
        status: 'running', attempt: 6, lease_owner: claim.workerId, lease_generation: '2',
        lease_until: mode === 'expire' ? after(10) : new Date(Date.now() + 60_000),
        metrics_json: sql`metrics_json || ${JSON.stringify({ neighbor_wait: { jobs } })}::jsonb`,
      }).execute()
      if (mode === 'skip') expect(await ledger.skipClaimed({ ...claim, reason: 'pass_disabled' })).toBe(true)
      else if (mode === 'fail') expect(await ledger.fail({ ...claim, error: { code: 'TEST' }, retryAt: null })).toBe('permanent_error')
      else expect(await ledger.recoverExpired({ tenantId, preparedJobId: work.id, limit: 1, now: after(21) }))
        .toEqual([{ id: work.id, status: 'permanent_error' }])
    }
    await settle([])
    expect((await readRun()).finished_at).toBeNull()
    await updateRun().set({ lease_generation: 3 }).execute()
    await settle([id()])
    expect((await readRun()).finished_at).toBeNull()
    await updateRun().set({ lease_generation: 1 }).execute()
    await settle([id()])
    const ended = await readRun()
    expect(ended).toMatchObject({ finished_at: expect.any(Date), decision_state_after: 'done_candidate',
      stop_reason: mode === 'skip' ? 'memory_pass_skipped' : 'memory_pass_failed' })
    await settle([id()])
    expect(await readRun()).toEqual(ended)
    expect(await db.selectFrom('agent_session_step').select(['tool_key', 'status'])
      .where('run_id', '=', run.id).execute()).toEqual([{ tool_key: 'memory_commit', status: 'completed' }])
  })

  it('reclaims its own expired lease without depending on a rollout-gated recovery sweep', async () => {
    const ledger = new PreparedWorkLedgerService(db)
    const startedAt = new Date('2026-07-09T00:00:00.000Z')
    const work = await ledger.ensure({
      tenantId,
      lane: 'prepared.asset_extract',
      sourceHash: 'source-asset-retry',
      jobVersion: 'asset-text-extract.v1',
      idempotencyKey: `asset-retry-${id()}`,
      maxAttempts: 3,
      runAfter: startedAt,
    })
    const first = await ledger.claim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'expired-worker',
      leaseSeconds: 10,
      now: startedAt,
    })

    const reclaimed = await ledger.claim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'replacement-worker',
      leaseSeconds: 10,
      now: new Date(startedAt.getTime() + 11_000),
    })

    expect(first).toMatchObject({
      claimed: true,
      envelope: { attempt: 1, leaseGeneration: 1 },
    })
    expect(reclaimed).toMatchObject({
      claimed: true,
      envelope: { attempt: 2, leaseGeneration: 2 },
    })
  })

  it('quarantines expired legacy-backfill work instead of replaying it automatically', async () => {
    const ledger = new PreparedWorkLedgerService(db)
    const startedAt = new Date('2026-07-09T00:00:00.000Z')
    const work = await ledger.ensure({
      tenantId,
      lane: 'object.enrich',
      sourceHash: 'source-legacy',
      jobVersion: 'object-enrich.v1',
      idempotencyKey: `legacy-${id()}`,
      maxAttempts: 3,
      runAfter: startedAt,
      metrics: { legacy_backfill: true },
    })
    await ledger.claim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'recovery-test-worker',
      leaseSeconds: 10,
      now: startedAt,
    })

    const recovered = await ledger.recoverExpired({
      tenantId,
      limit: 10,
      now: new Date(startedAt.getTime() + 11_000),
    })
    const persisted = await db
      .selectFrom('prepared_job')
      .select(['status', 'error_json'])
      .where('id', '=', work.id)
      .executeTakeFirstOrThrow()

    expect(recovered).toEqual([{ id: work.id, status: 'permanent_error' }])
    expect(persisted.status).toBe('permanent_error')
    expect(persisted.error_json).toMatchObject({
      code: 'PREPARED_WORK_LEGACY_LEASE_EXPIRED',
    })
  })

  it('releases an unstarted source-claim race without consuming an execution attempt', async () => {
    const ledger = new PreparedWorkLedgerService(db)
    const startedAt = new Date('2026-07-09T00:00:00.000Z')
    const work = await ledger.ensure({
      tenantId,
      lane: 'object.enrich',
      sourceHash: 'source-race',
      jobVersion: 'object-enrich.v1',
      idempotencyKey: `race-${id()}`,
      maxAttempts: 3,
      runAfter: startedAt,
    })
    const claim = await ledger.claim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'recovery-test-worker',
      leaseSeconds: 10,
      now: startedAt,
    })

    const released = await ledger.releaseUnstartedClaim({
      tenantId,
      preparedJobId: work.id,
      workerId: 'recovery-test-worker',
      leaseGeneration: claim.envelope!.leaseGeneration,
      reason: 'source_claim_lost',
      runAfter: new Date(startedAt.getTime() + 5_000),
    })
    const persisted = await db
      .selectFrom('prepared_job')
      .select(['status', 'attempt', 'lease_owner', 'lease_until', 'metrics_json'])
      .where('id', '=', work.id)
      .executeTakeFirstOrThrow()

    expect(released).toBe(true)
    expect(persisted).toMatchObject({
      status: 'pending',
      attempt: 0,
      lease_owner: null,
      lease_until: null,
    })
    expect(persisted.metrics_json).toMatchObject({
      released_unstarted_reason: 'source_claim_lost',
    })
  })
})
