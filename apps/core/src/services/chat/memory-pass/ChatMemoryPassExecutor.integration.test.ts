import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { assertTenantContextTestDatabaseEnvironment } from '../../../tests/heartbeat/tenant-context-test-database'
import { createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { TenantSettingsService } from '../../TenantSettingsService'
import { runWithDatabaseTenantContext } from '../../DatabaseTenantContext'
import { PreparedWorkLedgerService } from '../../prepared-work/PreparedWorkLedgerService'
import { PreparedLaneExecutionService } from '../../prepared-work/PreparedLaneExecutionService'
import { CHAT_MEMORY_PASS_SETTING_KEY } from '../../../settings/paretoRegistry'
import { ChatMemoryPassExecutor } from './ChatMemoryPassExecutor'
import {
  CHAT_MEMORY_PASS_VARIANT, chatMemoryPassRunId, enqueueChatMemoryPass,
  ensureChatMemoryPassJob, type ChatMemoryPassSource,
} from './ChatMemoryPassTrigger'

// The real ledger/worker recovery stays under test; only provider egress is replaced.
vi.mock('./ChatMemoryPassModel', () => ({ runChatMemoryPassModel: vi.fn(async () => ({
  proposals: { entries: [] }, rawArguments: { entries: [] }, model: 'isolated-memory-pass',
  protocol: 'openai_chat_completions', usage: { input_tokens: 12, output_tokens: 2 },
  cacheBoundary: 'no_main_wire', snapshotSha256: null,
})) }))

// Run only through `pnpm test-db run --mode schema-v1 ...`. No Demo process is killed,
// and the production/test-tenant id is only seeded inside that disposable database.
const tenantId = '81d0c5d3-fd55-4670-a4b7-6a6491dcac54'
const within = <T>(operation: () => T): T => runWithDatabaseTenantContext({
  tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
}, operation)

function redactDiagnostic(value: string): string {
  const secrets = new Set<string>()
  for (const [key, candidate] of Object.entries(process.env)) {
    if (!candidate || !/(?:PASSWORD|SECRET|(?:^|_)TOKEN$|API_KEY|DATABASE_URL|REDIS_URL|CONNECTION_STRING)/i.test(key)) continue
    secrets.add(candidate)
    try {
      const password = new URL(candidate).password
      if (password) { secrets.add(password); secrets.add(decodeURIComponent(password)) }
    } catch { /* Plain credential values are already included above. */ }
  }
  let redacted = value
  for (const secret of [...secrets].sort((a, b) => b.length - a.length)) {
    redacted = redacted.split(secret).join('[redacted-credential]')
  }
  return redacted.replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>]+/gi, '[redacted-url]')
}

describe('chat memory pass recovery in isolated Schema V1', () => {
  let db: Kysely<Database>
  let settings: TenantSettingsService
  let originalSetting: Record<string, unknown> | null
  let createdTenant = false
  let createdMembership = false
  let userId: string, otherUserId: string
  let source: ChatMemoryPassSource
  const transactionErrors: Array<Record<string, unknown>> = []
  const fixtures: Array<{ source: ChatMemoryPassSource; agentId: string }> = []
  const flags = (enabled: boolean) => settings.upsertSetting({ tenantId,
    key: CHAT_MEMORY_PASS_SETTING_KEY, value: { enabled, dry_run: true, catalog_variant: false },
    actorKind: 'service', reason: 'Isolated memory pass fixture',
  })

  beforeAll(async () => {
    assertTenantContextTestDatabaseEnvironment({
      integrationTests: process.env.SARA_INTEGRATION_TESTS,
      databaseIdentity: process.env.SARA_TEST_DATABASE_IDENTITY,
      testDatabaseUrl: process.env.TEST_DATABASE_URL,
      adminDatabaseUrl: process.env.SARA_TEST_ADMIN_DATABASE_URL,
      runtimeDatabaseUrl: process.env.DATABASE_URL,
    })
    db = createTestDb()
    const transaction = db.transaction.bind(db)
    db.transaction = () => {
      const builder = transaction()
      const execute = builder.execute.bind(builder)
      builder.execute = async work => {
        try { return await execute(work) }
        catch (error) {
          const failure = error as Error & { code?: string; table?: string; constraint?: string }
          transactionErrors.push({ message: failure.message, code: failure.code ?? null,
            table: failure.table ?? null, constraint: failure.constraint ?? null })
          throw error
        }
      }
      return builder
    }
    settings = new TenantSettingsService(db)
    createdTenant = !await db.selectFrom('tenant').select('id').where('id', '=', tenantId).executeTakeFirst()
    await ensureTenant(db, tenantId)
    originalSetting = await settings.getSetting(tenantId, CHAT_MEMORY_PASS_SETTING_KEY)
    const users = await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY created_at, id LIMIT 2`.execute(db)
    expect(users.rows, 'Schema V1 template must supply two synthetic auth users').toHaveLength(2)
    ;[userId, otherUserId] = users.rows.map(row => row.id)
    createdMembership=(await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${tenantId}::uuid,${userId}::uuid,'user') ON CONFLICT DO NOTHING RETURNING user_id`.execute(db)).rows.length>0
  })

  beforeEach(async () => {
    transactionErrors.length = 0
    await flags(false)
    const now = new Date(), agentId = id()
    source = { tenantId, turnId: id(), threadId: id(), sessionId: id(), sourceRunId: id(),
      requestedByUserId: userId, userMessageId: id(), replyMessageId: id() }
    fixtures.push({ source, agentId })
    await db.insertInto('agent').values({ id: agentId, tenant_id: tenantId,
      name: 'Memory pass isolated fixture', agent_key: `memory-pass-${agentId}`,
      display_name: 'Memory pass fixture', role: 'communicator', status: 'active', created_by: 'system' } as never).execute()
    await db.insertInto('chat_threads').values({ id: source.threadId, tenant_id: tenantId,
      owner_user_id: userId, title: 'TEST isolated memory pass', visibility: 'private' } as never).execute()
    await db.insertInto('agent_session').values({ id: source.sessionId, tenant_id: tenantId,
      session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: source.threadId,
      agent_id: agentId, status: 'idle', active_run_id: null } as never).execute()
    await db.insertInto('agent_session_run').values({ id: source.sourceRunId, tenant_id: tenantId,
      session_id: source.sessionId, run_type: 'manual', execution_mode: 'native',
      agent_loop_version: 'canonical', started_at: now, finished_at: now,
      tool_scope_snapshot_json: { kind: 'chat' } } as never).execute()
    await db.insertInto('chat_messages').values([
      { id: source.userMessageId, thread_id: source.threadId, role: 'user',
        content: 'Synthetic read-only question.', agent_session_id: source.sessionId,
        message_params: { origin: 'acceptance', test_actor: 'lane:kern-d' } },
      { id: source.replyMessageId, thread_id: source.threadId, role: 'assistant',
        content: 'Synthetic delivered reply.', agent_session_id: source.sessionId,
        agent_session_run_id: source.sourceRunId },
    ] as never).execute()
    await db.insertInto('chat_turn').values({ id: source.turnId, tenant_id: tenantId,
      thread_id: source.threadId, user_message_id: source.userMessageId, requested_by_user_id: userId,
      agent_id: agentId, agent_session_id: source.sessionId, status: 'completed',
      terminal_reason: 'assistant_reply_persisted', final_message_id: source.replyMessageId,
      completed_at: now, active_run_id: null } as never).execute()
    await db.updateTable('agent_session_run').set({ chat_turn_id: source.turnId })
      .where('id', '=', source.sourceRunId).where('tenant_id', '=', tenantId).execute()
  })

  afterAll(async () => {
    if (!db) return
    try {
      for (const fixture of fixtures) {
        await db.deleteFrom('prepared_job').where('tenant_id', '=', tenantId)
          .where('idempotency_key', '=', `chat-memory-pass:${fixture.source.turnId}`).execute()
        await db.deleteFrom('chat_turn').where('tenant_id', '=', tenantId).where('id', '=', fixture.source.turnId).execute()
        await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).where('id', '=', fixture.source.sessionId).execute()
        await db.deleteFrom('chat_threads').where('tenant_id', '=', tenantId).where('id', '=', fixture.source.threadId).execute()
        await db.deleteFrom('agent').where('tenant_id', '=', tenantId).where('id', '=', fixture.agentId).execute()
      }
      if (originalSetting) await settings.upsertSetting({ tenantId, key: CHAT_MEMORY_PASS_SETTING_KEY,
        value: originalSetting, actorKind: 'service', reason: 'Restore isolated fixture setting' })
      else await db.deleteFrom('tenant_settings').where('tenant_id', '=', tenantId)
        .where('key', '=', CHAT_MEMORY_PASS_SETTING_KEY).execute()
      if (createdMembership) await sql`DELETE FROM user_roles WHERE tenant_id=${tenantId}::uuid AND user_id=${userId}::uuid`.execute(db)
      if (createdTenant) await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    } finally { await db.destroy() }
  })

  const passRuns = () => db.selectFrom('agent_session_run').selectAll()
    .where('tenant_id', '=', tenantId).where('chat_turn_id', '=', source.turnId)
    .where(sql<boolean>`tool_scope_snapshot_json ->> 'kind' = ${CHAT_MEMORY_PASS_VARIANT}`).execute()
  const interventions = () => db.selectFrom('agent_session_event').select('event_payload')
    .where('tenant_id', '=', tenantId).where('session_id', '=', source.sessionId)
    .where('event_type', '=', 'harness.intervention').execute()
  const state = async () => ({
    turn: await db.selectFrom('chat_turn').selectAll().where('tenant_id', '=', tenantId)
      .where('id', '=', source.turnId).executeTakeFirstOrThrow(),
    session: await db.selectFrom('agent_session').selectAll().where('tenant_id', '=', tenantId)
      .where('id', '=', source.sessionId).executeTakeFirstOrThrow(),
  })
  const jobDiagnostic = async (preparedJobId: string) => {
    const job = await db.selectFrom('prepared_job')
      .select(['id', 'status', 'attempt', 'max_attempts', 'error_json', 'metrics_json',
        'source_job_table', 'source_job_id', 'job_version', 'lease_owner', 'lease_generation'])
      .where('tenant_id', '=', tenantId).where('id', '=', preparedJobId)
      .where('idempotency_key', '=', `chat-memory-pass:${source.turnId}`).executeTakeFirst()
    return { ...job, transaction_errors: transactionErrors,
      metrics_json: job ? { memory_pass: job.metrics_json?.memory_pass } : null }
  }

  it('ends both 20-second attempts immediately as failed without changing the answer', () => within(async () => {
    await flags(true)
    const before=await state(), jobId=await ensureChatMemoryPassJob(db,source)
    expect(jobId).toBeTruthy()
    const workerId='s2f-timeout-fixture',ledger=new PreparedWorkLedgerService(db)
    const claim=await ledger.claim({tenantId,preparedJobId:jobId!,workerId,leaseSeconds:30})
    expect(claim.claimed).toBe(true)
    const times:number[]=[]
    const executor=new ChatMemoryPassExecutor(db,async()=>{
      times.push(Date.now())
      await new Promise(resolve=>setTimeout(resolve,21_000))
      throw Object.assign(new Error('MEMORY_PASS_TIMEOUT'),{code:'TIMEOUT',providerCallStarted:true})
    })
    const outcome=await executor.executeClaimed({tenantId,preparedJobId:jobId!,workerId,leaseGeneration:claim.envelope!.leaseGeneration})
    expect(outcome.completed,JSON.stringify(await jobDiagnostic(jobId!))).toBe(true)
    expect(times).toHaveLength(2)
    expect(times[1]!-times[0]!).toBeGreaterThanOrEqual(19_900)
    expect(times[1]!-times[0]!).toBeLessThan(21_000)
    const run=await passRuns()
    expect(run).toHaveLength(1)
    const step=await db.selectFrom('agent_session_step').select('result_json').where('tenant_id','=',tenantId).where('run_id','=',run[0]!.id).executeTakeFirstOrThrow()
    expect(step.result_json).toMatchObject({tool_result:{entries:[],pass:{status:'failed',failed_reason:'TIMEOUT',attempt:2}}})
    expect(await state()).toEqual(before)
  }),60_000)

  it('creates no job, pass run or intervention when the tenant switch is off', () => within(async () => {
    const before = await state()
    expect(await enqueueChatMemoryPass(db, source)).toBeNull()
    expect(await db.selectFrom('prepared_job').select('id').where('tenant_id', '=', tenantId)
      .where('idempotency_key', '=', `chat-memory-pass:${source.turnId}`).execute()).toEqual([])
    expect(await passRuns()).toEqual([])
    expect(await interventions()).toEqual([])
    expect(await state()).toEqual(before)
  }))

  it('records an enabled foreign-thread skip with one empty receipt and one intervention', () => within(async () => {
    await flags(true)
    await db.updateTable('chat_threads').set({ owner_user_id: otherUserId })
      .where('tenant_id', '=', tenantId).where('id', '=', source.threadId).execute()
    const before = await state()
    const preparedJobId = await enqueueChatMemoryPass(db, source)
    expect(preparedJobId).toBeTruthy()
    expect(await enqueueChatMemoryPass(db, source)).toBe(preparedJobId)
    const runs = await passRuns()
    expect(runs, redactDiagnostic(JSON.stringify(await jobDiagnostic(preparedJobId!)))).toHaveLength(1)
    expect(runs[0]).toMatchObject({ run_type: 'system', chat_turn_id: source.turnId })
    const steps = await db.selectFrom('agent_session_step').selectAll().where('tenant_id', '=', tenantId)
      .where('run_id', '=', runs[0]!.id).execute()
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatchObject({ tool_key: 'memory_commit', handler_kind: 'runtime_meta',
      result_json: { tool_result: { entries: [], pass: {
        status: 'skipped', reason: 'thread_not_owned', dry_run: true,
      } } } })
    expect(await interventions()).toMatchObject([{ event_payload: { kind: 'memory_pass_skipped', reason: 'thread_not_owned' } }])
    expect(await state()).toEqual(before)
  }))

  it('recovers a killed lane child through prepared.advance dispatch and fences its stale attempt', () => within(async () => {
    await flags(true)
    const before = await state(), ledger = new PreparedWorkLedgerService(db)
    const job = await ledger.ensure({ tenantId, lane: 'prepared.atomic_unit', jobVersion: CHAT_MEMORY_PASS_VARIANT,
      requirementKey: null, sourceJobTable: 'chat_turn', sourceJobId: source.turnId,
      sourceHash: createHash('sha256').update(`${source.turnId}:${source.replyMessageId}`).digest('hex'),
      idempotencyKey: `chat-memory-pass:${source.turnId}`, priorityClass: 'p1', maxAttempts: 2,
      metrics: { memory_pass: { source_run_id: source.sourceRunId, session_id: source.sessionId,
        thread_id: source.threadId, requested_by_user_id: source.requestedByUserId,
        user_message_id: source.userMessageId, reply_message_id: source.replyMessageId,
        pass_run_id: chatMemoryPassRunId(tenantId, source.turnId), dry_run: true,
        catalog_variant: false, status: 'queued', reason: null } },
    })
    const sourceTime = new Date(before.turn.created_at).getTime()
    const sourceCutoffAt = new Date(sourceTime - 1), excludedCutoffAt = new Date(sourceTime + 1)
    const dispatcher = new PreparedLaneExecutionService(db)
    expect((await dispatcher.discoverRunnable({ tenantIds: [tenantId], lanes: ['prepared.atomic_unit'],
      limit: 100, sourceCutoffAt: excludedCutoffAt })).some(row => row.id === job.id)).toBe(false)
    expect((await ledger.claim({ tenantId, preparedJobId: job.id, workerId: 's2a-fenced-source',
      leaseSeconds: 30, sourceCutoffAt: excludedCutoffAt })).claimed).toBe(false)
    const workerId = `s2a-isolated-crash:${job.id}`
    const fixtureModule = new URL('../../../tests/heartbeat/test-fixtures.ts', import.meta.url).href
    const ledgerModule = new URL('../../prepared-work/PreparedWorkLedgerService.ts', import.meta.url).href
    const contextModule = new URL('../../DatabaseTenantContext.ts', import.meta.url).href
    // The child crosses a committed lease boundary before the kill. It executes no provider,
    // changes no shared process, and never receives a production database URL from this harness.
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', `
      const fixtureModule = await import(${JSON.stringify(fixtureModule)});
      const { createTestDb } = fixtureModule.default ?? fixtureModule;
      const ledgerModule = await import(${JSON.stringify(ledgerModule)});
      const { PreparedWorkLedgerService } = ledgerModule.default ?? ledgerModule;
      const contextModule = await import(${JSON.stringify(contextModule)});
      const { runWithDatabaseTenantContext } = contextModule.default ?? contextModule;
      const db = createTestDb();
      const claim = await runWithDatabaseTenantContext(${JSON.stringify({
        tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
      })}, () => new PreparedWorkLedgerService(db).claim({ ...${JSON.stringify({
        tenantId, preparedJobId: job.id, workerId, leaseSeconds: 30,
      })}, sourceCutoffAt: new Date(${JSON.stringify(sourceCutoffAt.toISOString())}) }));
      if (!claim.claimed || !claim.envelope) {
        const envelope = claim.envelope;
        console.error(JSON.stringify({ diagnostic: 'isolated_memory_pass_nonclaim',
          claimed: claim.claimed, reason: claim.reason, admissionReason: claim.admissionReason,
          envelope: envelope ? { id: envelope.id, lane: envelope.lane, jobVersion: envelope.jobVersion,
            sourceJobTable: envelope.sourceJobTable, sourceJobId: envelope.sourceJobId,
            attempt: envelope.attempt, maxAttempts: envelope.maxAttempts,
            leaseGeneration: envelope.leaseGeneration } : null }));
        process.exit(2);
      }
      process.send({ leaseGeneration: claim.envelope.leaseGeneration, leaseUntil: claim.leaseUntil });
      setInterval(() => {}, 1000);
    `], { cwd: fileURLToPath(new URL('../../../../../../', import.meta.url)),
      stdio: ['ignore', 'ignore', 'pipe', 'ipc'] })
    const childStderr: Buffer[] = []
    child.stderr!.on('data', (chunk: Buffer) => childStderr.push(Buffer.from(chunk)))
    const childDiagnostic = (code: number | null, signal: NodeJS.Signals | null) =>
      redactDiagnostic(JSON.stringify({ exit_code: code, signal,
        stderr: Buffer.concat(childStderr).toString('utf8') }))
    let abandoned: { leaseGeneration: number; leaseUntil: string }
    try {
      abandoned = await new Promise<{ leaseGeneration: number; leaseUntil: string }>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error(
          `Isolated child lease barrier timed out: ${childDiagnostic(child.exitCode, child.signalCode)}`)), 10_000)
        const finish = (error?: Error, value?: { leaseGeneration: number; leaseUntil: string }) => {
          clearTimeout(timeout)
          if (error) reject(error)
          else resolve(value!)
        }
        child.once('message', message => {
          const value = message as { leaseGeneration?: unknown; leaseUntil?: unknown }
          if (typeof value.leaseGeneration === 'number' && typeof value.leaseUntil === 'string') {
            finish(undefined, { leaseGeneration: value.leaseGeneration, leaseUntil: value.leaseUntil })
          } else finish(new Error(`Isolated child did not return a fenced lease: ${childDiagnostic(child.exitCode, child.signalCode)}`))
        })
        child.once('error', error => finish(new Error(redactDiagnostic(
          `Isolated claim child failed to start: ${error.message}`))))
        // close follows stderr drain; keep the complete useful diagnostic before cleanup.
        child.once('close', (code, signal) => finish(new Error(
          `Isolated claim child exited before its lease barrier: ${childDiagnostic(code, signal)}`)))
      })
      const exited = once(child, 'exit')
      expect(child.kill('SIGKILL')).toBe(true)
      expect((await exited)[1]).toBe('SIGKILL')
    } finally { if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL') }
    expect(await passRuns()).toEqual([])
    // Canonical clock seam: advance only this disposable recovery's observation time.
    const recoveredAt = new Date(new Date(abandoned!.leaseUntil).getTime() + 1)
    expect(await ledger.recoverExpired({ tenantId, preparedJobId: job.id,
      lanes: ['prepared.atomic_unit'], limit: 1, now: recoveredAt, sourceCutoffAt: excludedCutoffAt })).toEqual([])
    expect(await ledger.recoverExpired({ tenantId, preparedJobId: job.id,
      lanes: ['prepared.atomic_unit'], limit: 1, now: recoveredAt, sourceCutoffAt })).toEqual([{ id: job.id, status: 'retry_scheduled' }])
    expect((await dispatcher.discoverRunnable({ tenantIds: [tenantId], lanes: ['prepared.atomic_unit'],
      limit: 100, now: recoveredAt, sourceCutoffAt }))
      .some(row => row.id === job.id)).toBe(true)
    const secondWorker = `s2a-isolated-recovery:${job.id}`
    const claim = await ledger.claim({ tenantId, preparedJobId: job.id, workerId: secondWorker,
      leaseSeconds: 30, now: recoveredAt, sourceCutoffAt })
    expect(claim.claimed).toBe(true)
    expect(claim.envelope!.leaseGeneration).toBeGreaterThan(abandoned!.leaseGeneration)
    const stale = await new ChatMemoryPassExecutor(db).executeClaimed({ tenantId,
      preparedJobId: job.id, workerId, leaseGeneration: abandoned!.leaseGeneration })
    expect(stale.completed).toBe(false)
    expect(await passRuns()).toEqual([])
    expect((await dispatcher.executeClaimed({ tenantId, preparedJobId: job.id, workerId: secondWorker,
      leaseGeneration: claim.envelope!.leaseGeneration })).completed).toBe(true)
    expect(await enqueueChatMemoryPass(db, source)).toBe(job.id)
    const jobs = await db.selectFrom('prepared_job').selectAll().where('tenant_id', '=', tenantId)
      .where('idempotency_key', '=', `chat-memory-pass:${source.turnId}`).execute()
    expect(jobs).toHaveLength(1)
    expect(jobs[0]).toMatchObject({ status: 'completed', attempt: 2, max_attempts: 2, priority_class: 'p1' })
    const runs = await passRuns()
    expect(runs).toHaveLength(1)
    expect(runs[0]).toMatchObject({ run_type: 'system', chat_turn_id: source.turnId,
      tool_scope_snapshot_json: { kind: 'chat_memory_pass', tools: ['memory_commit'] } })
    const steps = await db.selectFrom('agent_session_step').selectAll().where('tenant_id', '=', tenantId)
      .where('run_id', '=', runs[0]!.id).execute()
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatchObject({ step_index: 1, tool_key: 'memory_commit', handler_kind: 'runtime_meta',
      result_json: { tool_result: { entries: [], pass: { status: 'completed', reason: 'dry_run', dry_run: true } } } })
    expect(await interventions()).toEqual([])
    expect(await state()).toEqual(before)
  }))
})
