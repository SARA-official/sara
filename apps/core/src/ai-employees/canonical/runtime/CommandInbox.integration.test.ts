import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { WaitRequestService } from './WaitRequestService'
import {
  ADDRESSED_COMMAND_PENDING_EVENT_TYPE,
  buildRedirectCurrentRunTranscript,
  consumeRedirectCurrentRunCommands,
  receiveAddressedCommand,
  receiveRedirectCurrentRunCommand,
  REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE,
  withPendingRunInputTerminalFence,
} from './CommandInbox'

const tenantId = id()
const otherTenantId = id()
const agentId = id()
const hatId = id()
const userId = id()

interface RuntimeFixture {
  taskId: string
  sessionId: string
  runId: string
  leaseOwner: string
  leaseGeneration: number
}

describe('P09 redirect_current_run persistence and boundary application', () => {
  let db: Kysely<Database>
  let authorUserProfileId: string
  let fixture: RuntimeFixture
  let durabilityActivationBefore: string | undefined

  async function seedRuntime(
    input: {
      runFinishedAt?: Date | null
      sessionStatus?: string
    } = {}
  ): Promise<RuntimeFixture> {
    const now = new Date('2026-08-14T12:00:00.000Z')
    const seeded = {
      taskId: id(),
      sessionId: id(),
      runId: id(),
      leaseOwner: id(),
      leaseGeneration: 3,
    }
    await db
      .insertInto('task')
      .values({
        id: seeded.taskId,
        tenant_id: tenantId,
        title: 'P09 command inbox task',
        description: 'Isolated command boundary fixture.',
        status: 'in_progress',
        control_state: 'active',
        priority: 'medium',
        hat_id: hatId,
        assigned_agent_id: agentId,
        agent_loop_version: 'canonical',
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
    await db
      .insertInto('agent_session')
      .values({
        id: seeded.sessionId,
        tenant_id: tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: seeded.taskId,
        agent_id: agentId,
        agent_loop_version: 'canonical',
        status: input.sessionStatus ?? 'active',
        decision_state: input.runFinishedAt ? 'waiting_for_ai' : null,
        awaiting_input: false,
        lock_status: input.runFinishedAt ? 'yielding' : 'processing',
        session_version: 1,
        active_run_id: seeded.runId,
        next_recheck_at: null,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        compaction_generation: 0,
        consecutive_failures: 0,
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
    await db
      .insertInto('agent_session_run')
      .values({
        id: seeded.runId,
        session_id: seeded.sessionId,
        tenant_id: tenantId,
        run_type: 'scheduled_recheck',
        execution_mode: 'native',
        agent_loop_version: 'canonical',
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        executed_action_count: 0,
        lease_owner: seeded.leaseOwner,
        lease_generation: seeded.leaseGeneration,
        lease_expires_at: new Date('2026-08-14T14:00:00.000Z'),
        started_at: now,
        finished_at: input.runFinishedAt ?? null,
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
    return seeded
  }

  async function addUserComment(text: string, createdAt = new Date()): Promise<string> {
    const commentId = id()
    await db
      .insertInto('task_comment')
      .values({
        id: commentId,
        task_id: fixture.taskId,
        tenant_id: tenantId,
        parent_comment_id: null,
        body: text,
        author_user_profile_id: authorUserProfileId,
        author_agent_id: null,
        created_at: createdAt,
        updated_at: createdAt,
        deleted_at: null,
      })
      .execute()
    return commentId
  }

  async function receive(text: string, createdAt = new Date()) {
    const commentId = await addUserComment(text, createdAt)
    const result = await receiveRedirectCurrentRunCommand({
      db,
      tenantId,
      taskId: fixture.taskId,
      commentId,
      userId,
      text,
      now: () => createdAt,
    })
    return { commentId, result }
  }

  async function consume(
    input: {
      runId?: string
      leaseOwner?: string
      leaseGeneration?: number
      tenant?: string
      iteration?: number
    } = {}
  ) {
    return consumeRedirectCurrentRunCommands({
      db,
      tenantId: input.tenant ?? tenantId,
      sessionId: fixture.sessionId,
      runId: input.runId ?? fixture.runId,
      runLeaseOwner: input.leaseOwner ?? fixture.leaseOwner,
      runLeaseGeneration: input.leaseGeneration ?? fixture.leaseGeneration,
      iteration: input.iteration ?? 2,
      now: () => new Date('2026-08-14T12:10:00.000Z'),
    })
  }

  async function receiveAddressed(
    command: Parameters<typeof receiveAddressedCommand>[0]['command'],
    authorize: Parameters<typeof receiveAddressedCommand>[0]['authorize'] = async (_trx, context) =>
      context.actorId === userId
  ) {
    return receiveAddressedCommand({
      db,
      tenantId,
      operationId: fixture.sessionId,
      actorId: userId,
      command,
      authorize,
      now: () => new Date('2026-08-14T12:05:00.000Z'),
    })
  }

  beforeAll(async () => {
    // Receipt refuses and the boundary fences drop to their applied half unless
    // `AGENT_RUNTIME_DURABILITY_ENABLED` is set, and it is set in no environment. This suite
    // measures the durable mechanics, so activation is turned on process-locally here and restored
    // in `afterAll`. No `DRAFT_*.sql` is applied: the lease triple and `agent_session_wait` are in
    // the immutable Schema V1 baseline and the event envelope arrives as a registered Flyway
    // migration, so the suite measures the schema production has (TD-041).
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
    authorUserProfileId = userId
    await sql`
      INSERT INTO auth.users (
        id, aud, role, email, encrypted_password,
        raw_app_meta_data, raw_user_meta_data, created_at, updated_at
      ) VALUES (
        ${userId}, 'authenticated', 'authenticated', ${`p09-${userId}@example.test`}, '',
        ${JSON.stringify({ tenant_id: tenantId })}::jsonb,
        ${JSON.stringify({ tenant_id: tenantId, full_name: 'P09 User' })}::jsonb,
        NOW(), NOW()
      )
    `.execute(db)
    await sql`
      INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id, role)
      VALUES (
        ${authorUserProfileId}, ${userId}, ${`p09-${userId}@example.test`},
        'P09 User', ${tenantId}, 'user'
      )
    `.execute(db)
    const now = new Date()
    await db
      .insertInto('hats')
      .values({
        id: hatId,
        tenant_id: tenantId,
        name: 'P09 command inbox',
        description: 'Isolated P09 integration fixture.',
        links: {},
        icon: 'test',
        color: '#005f5b',
        sort_order: 1,
        prompt_fragment: null,
        is_default: false,
        is_system: false,
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'p09-command-inbox',
        agent_key: `p09-${agentId}`,
        display_name: 'P09 Command Inbox',
        role: 'project',
        capabilities: {},
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
  })

  beforeEach(async () => {
    fixture = await seedRuntime()
  })

  afterAll(async () => {
    // The managed test-db wrapper destroys this isolated clone. Avoid parent-row cleanup here:
    // deleting a run exercises the forced-RLS wait FK under the migration role, which is unrelated
    // to command-inbox behaviour and is unnecessary in a disposable database.
    await db.destroy()
    if (durabilityActivationBefore === undefined) {
      delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    } else {
      process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
    }
  })

  it('persists an active-run task message with the authoritative command.received event', async () => {
    const { commentId, result } = await receive('Use customer B for this current run.')
    expect(result).toMatchObject({ outcome: 'received', parked: false })

    const pending = await db
      .selectFrom('agent_session_pending_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(pending).toMatchObject({
      event_type: REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE,
      processed_at: null,
      event_payload: {
        received_run_id: fixture.runId,
        source: { kind: 'task_comment', comment_id: commentId },
        text: 'Use customer B for this current run.',
      },
    })
    const event = await db
      .selectFrom('agent_session_event')
      .select(['event_type', 'run_id', 'sequence', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(event).toMatchObject({
      event_type: 'command.received',
      run_id: fixture.runId,
      event_payload: { command_key: 'redirect_current_run', issued_by: 'user' },
    })
    expect(Number(event.sequence)).toBe(1)
  })

  it('applies at one safe boundary, records the run and iteration fence, and replays received then applied', async () => {
    await receive('Change the current plan before the next action.')
    const applied = await consume({ iteration: 2 })
    expect(applied).toMatchObject({ outcome: 'applied' })
    if (applied.outcome !== 'applied') throw new Error('command was not applied')
    expect(applied.commands.map((command) => command.text)).toEqual([
      'Change the current plan before the next action.',
    ])

    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select(['processed_at', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(pending.processed_at).not.toBeNull()
    expect(pending.event_payload.application).toMatchObject({
      run_id: fixture.runId,
      iteration: 2,
    })

    const ordered = await db
      .selectFrom('agent_session_event')
      .select(['event_type', 'sequence'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('sequence', 'is not', null)
      .orderBy('sequence', 'asc')
      .execute()
    expect(ordered.map((event) => event.event_type)).toEqual([
      'command.received',
      'command.applied',
    ])
    expect(ordered.map((event) => Number(event.sequence))).toEqual([1, 2])

    const replay = await db
      .selectFrom('agent_session_event')
      .select(['event_type', 'sequence'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('sequence', '>', String(ordered[0]!.sequence))
      .orderBy('sequence', 'asc')
      .execute()
    expect(replay.map((event) => event.event_type)).toEqual(['command.applied'])
  })

  it('preserves all redirect texts while the latest wins the current transcript direction', async () => {
    await receive('Keep the full supplier history.', new Date('2026-08-14T12:01:00.000Z'))
    await receive('Redirect the current work to customer B.', new Date('2026-08-14T12:02:00.000Z'))
    const applied = await consume({ iteration: 3 })
    if (applied.outcome !== 'applied') throw new Error('commands were not applied')

    expect(applied.commands.map((command) => command.text)).toEqual([
      'Keep the full supplier history.',
      'Redirect the current work to customer B.',
    ])
    const transcript = buildRedirectCurrentRunTranscript(applied.commands)
    expect(transcript.slice(0, 2).map((entry) => entry.message.content)).toEqual([
      'Keep the full supplier history.',
      'Redirect the current work to customer B.',
    ])
    expect(transcript.at(-1)?.message.content).toContain('newest redirect controls')
  })

  it('deduplicates receipt and consumes each command exactly once', async () => {
    const text = 'Apply this correction once.'
    const commentId = await addUserComment(text)
    const input = {
      db,
      tenantId,
      taskId: fixture.taskId,
      commentId,
      userId,
      text,
    }
    expect((await receiveRedirectCurrentRunCommand(input)).outcome).toBe('received')
    expect((await receiveRedirectCurrentRunCommand(input)).outcome).toBe('deduplicated')
    expect((await consume()).outcome).toBe('applied')
    expect((await consume()).outcome).toBe('none')

    const rows = await db
      .selectFrom('agent_session_event')
      .select('event_type')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .execute()
    expect(rows.filter((row) => row.event_type === 'command.received')).toHaveLength(1)
    expect(rows.filter((row) => row.event_type === 'command.applied')).toHaveLength(1)
  })

  it('persists versioned addressed receipts for every supported control command', async () => {
    const commands = [
      { kind: 'pause' as const },
      { kind: 'resume' as const },
      { kind: 'cancel' as const, reason: 'The result is no longer needed.' },
      {
        kind: 'amend' as const,
        scope: { customerIds: ['customer-2'] },
        explanation: 'Narrow scope.',
      },
      { kind: 'finish_now' as const },
    ]

    for (const [index, payload] of commands.entries()) {
      const result = await receiveAddressed({
        schema: 'sara.research-control.v1',
        requestKey: `control-${index + 1}`,
        expectedVersion: index + 1,
        payload,
      })
      expect(result).toMatchObject({
        outcome: 'received',
        receipt: {
          operationId: fixture.sessionId,
          requestKey: `control-${index + 1}`,
          expectedVersion: index + 1,
          acceptedVersion: index + 2,
          kind: payload.kind,
          state: 'received',
        },
      })
    }

    const rows = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_type', 'event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('event_type', '=', ADDRESSED_COMMAND_PENDING_EVENT_TYPE)
      .orderBy('created_at', 'asc')
      .execute()
    expect(rows).toHaveLength(commands.length)
    expect(rows.map((row) => row.event_payload.kind).sort()).toEqual(
      commands.map(({ kind }) => kind).sort()
    )
    expect(rows.every((row) => row.processed_at === null)).toBe(true)
  })

  it('lets exactly one concurrent same-version command win', async () => {
    const [first, second] = await Promise.all([
      receiveAddressed({
        schema: 'sara.research-control.v1',
        requestKey: 'concurrent-pause',
        expectedVersion: 1,
        payload: { kind: 'pause' },
      }),
      receiveAddressed({
        schema: 'sara.research-control.v1',
        requestKey: 'concurrent-finish',
        expectedVersion: 1,
        payload: { kind: 'finish_now' },
      }),
    ])

    expect([first.outcome, second.outcome].sort()).toEqual(['received', 'rejected'])
    expect([first, second].find((result) => result.outcome === 'rejected')).toMatchObject({
      code: 'CONTROL_VERSION_CONFLICT',
      actualVersion: 2,
    })
    const rows = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('event_type', '=', ADDRESSED_COMMAND_PENDING_EVENT_TYPE)
      .execute()
    expect(rows).toHaveLength(1)
  })

  it('replays an exact request after the version advances and rejects changed-payload reuse', async () => {
    const command = {
      schema: 'sara.research-control.v1' as const,
      requestKey: 'lost-response-retry',
      expectedVersion: 1,
      payload: { kind: 'cancel' as const, reason: 'Stop this research.' },
    }
    const received = await receiveAddressed(command)
    const replayed = await receiveAddressed(command)
    expect(received).toMatchObject({ outcome: 'received' })
    expect(replayed).toMatchObject({ outcome: 'replayed' })
    if (received.outcome !== 'received' || replayed.outcome !== 'replayed') {
      throw new Error('expected a received command and its exact replay')
    }
    expect(replayed.receipt).toEqual(received.receipt)

    await expect(
      receiveAddressed({ ...command, payload: { kind: 'cancel', reason: 'Changed reason.' } })
    ).resolves.toEqual({ outcome: 'rejected', code: 'IDEMPOTENCY_MISMATCH' })
  })

  it('checks current authority before exposing a replay receipt', async () => {
    const command = {
      schema: 'sara.research-control.v1' as const,
      requestKey: 'revoked-replay',
      expectedVersion: 1,
      payload: { kind: 'pause' as const },
    }
    expect((await receiveAddressed(command)).outcome).toBe('received')
    await expect(receiveAddressed(command, async () => false)).resolves.toEqual({
      outcome: 'rejected',
      code: 'CONTROL_NOT_AUTHORIZED',
    })
  })

  it('rejects provide_input for a stale input request without advancing version', async () => {
    await expect(
      receiveAddressed({
        schema: 'sara.research-control.v1',
        requestKey: 'stale-input',
        expectedVersion: 1,
        payload: {
          kind: 'provide_input',
          inputRequestId: id(),
          text: 'This answer belongs to an expired prompt.',
        },
      })
    ).resolves.toEqual({ outcome: 'rejected', code: 'INPUT_REQUEST_STALE' })

    const session = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session.session_version).toBe(1)
  })

  it('rejects malformed input request IDs before querying the durable wait relation', async () => {
    await expect(
      receiveAddressed({
        schema: 'sara.research-control.v1',
        requestKey: 'malformed-input',
        expectedVersion: 1,
        payload: {
          kind: 'provide_input',
          inputRequestId: 'not-a-uuid',
          text: 'This must not reach SQL.',
        },
      })
    ).resolves.toEqual({ outcome: 'rejected', code: 'INVALID_COMMAND' })
  })

  it('accepts provide_input only for the exact open input request', async () => {
    const waitService = new WaitRequestService(db)
    const opened = await waitService.openWait({
      kind: 'human_question',
      refs: {
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
      },
      payload: { ask_id: id() },
      deadlineAt: null,
    })
    expect(opened.outcome).toBe('opened')
    if (opened.outcome !== 'opened') throw new Error('input wait did not open')
    const session = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()

    await expect(
      receiveAddressed({
        schema: 'sara.research-control.v1',
        requestKey: 'current-input',
        expectedVersion: session.session_version,
        payload: {
          kind: 'provide_input',
          inputRequestId: opened.wait.requestId,
          text: 'Research customer B.',
        },
      })
    ).resolves.toMatchObject({
      outcome: 'received',
      receipt: { kind: 'provide_input', state: 'received' },
    })
  })

  it('rejects caller-supplied authority identities nested inside an amendment scope', async () => {
    const forbiddenScopes = [
      { filters: { tenant_id: otherTenantId } },
      { operation_id: fixture.sessionId },
      { nested: { sourceEntityId: fixture.taskId } },
      { nested: { agent_id: agentId } },
      { nested: { principalId: userId } },
      { nested: { target_session_id: fixture.sessionId } },
    ]

    for (const [index, scope] of forbiddenScopes.entries()) {
      await expect(
        receiveAddressed({
          schema: 'sara.research-control.v1',
          requestKey: `forged-scope-authority-${index}`,
          expectedVersion: 1,
          payload: {
            kind: 'amend',
            scope,
            explanation: 'Attempt to replace server-owned authority.',
          },
        })
      ).resolves.toEqual({ outcome: 'rejected', code: 'INVALID_COMMAND' })
    }
  })

  it('returns visible backpressure without dropping an accepted pending command', async () => {
    const receiveWithLimit = (requestKey: string, expectedVersion: number) =>
      receiveAddressedCommand({
        db,
        tenantId,
        operationId: fixture.sessionId,
        actorId: userId,
        command: {
          schema: 'sara.research-control.v1',
          requestKey,
          expectedVersion,
          payload: { kind: 'pause' },
        },
        authorize: async () => true,
        pendingLimit: 1,
      })

    expect((await receiveWithLimit('first-pending', 1)).outcome).toBe('received')
    await expect(receiveWithLimit('over-capacity', 2)).resolves.toEqual({
      outcome: 'rejected',
      code: 'COMMAND_BACKPRESSURE',
    })
    const rows = await db
      .selectFrom('agent_session_pending_event')
      .select('dedupe_key')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('event_type', '=', ADDRESSED_COMMAND_PENDING_EVENT_TYPE)
      .execute()
    expect(rows.map((row) => row.dedupe_key)).toEqual([
      `${ADDRESSED_COMMAND_PENDING_EVENT_TYPE}:first-pending`,
    ])
  })

  it('derives the command user identity from the persisted comment author', async () => {
    const text = 'Keep durable author provenance.'
    const commentId = await addUserComment(text)
    const result = await receiveRedirectCurrentRunCommand({
      db,
      tenantId,
      taskId: fixture.taskId,
      commentId,
      userId: id(),
      text,
    })
    expect(result).toEqual({ outcome: 'ignored', reason: 'comment_author_mismatch' })
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .execute()
    expect(pending).toEqual([])
  })

  it('does not resolve or schedule a parked wait and applies only on the next authorized resume', async () => {
    const parkedAt = new Date('2026-08-14T12:00:00.000Z')
    fixture = await seedRuntime({ runFinishedAt: parkedAt, sessionStatus: 'yielding' })
    const waitService = new WaitRequestService(db)
    const opened = await waitService.openWait({
      kind: 'dependency',
      refs: {
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
      },
      payload: { reason: 'authorized dependency remains open' },
      deadlineAt: null,
    })
    expect(opened.outcome).toBe('opened')
    if (opened.outcome !== 'opened') throw new Error('wait did not open')

    const received = await receive('Use this only after the dependency resumes the run.')
    expect(received.result).toMatchObject({ outcome: 'received', parked: true })
    const parkedSession = await db
      .selectFrom('agent_session')
      .select(['status', 'active_run_id', 'next_recheck_at'])
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    const parkedWait = await db
      .selectFrom('agent_session_wait')
      .select('status')
      .where('request_id', '=', opened.wait.requestId)
      .executeTakeFirstOrThrow()
    expect(parkedSession).toMatchObject({
      status: 'yielding',
      active_run_id: fixture.runId,
      next_recheck_at: null,
    })
    expect(parkedWait.status).toBe('open')

    expect(
      (
        await waitService.resolveWaitAsSystem({
          requestId: opened.wait.requestId,
          tenantId,
          mechanic: 'dependency',
          resolution: { outcome: 'dependency_satisfied' },
        })
      ).outcome
    ).toBe('resolved')
    const resumeRunId = id()
    const resumeLeaseOwner = id()
    await db
      .insertInto('agent_session_run')
      .values({
        id: resumeRunId,
        session_id: fixture.sessionId,
        tenant_id: tenantId,
        run_type: 'runtime_reentry',
        execution_mode: 'native',
        agent_loop_version: 'canonical',
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        executed_action_count: 0,
        lease_owner: resumeLeaseOwner,
        lease_generation: 1,
        lease_expires_at: new Date('2026-08-14T14:00:00.000Z'),
        started_at: new Date('2026-08-14T12:20:00.000Z'),
        finished_at: null,
        created_at: new Date('2026-08-14T12:20:00.000Z'),
        updated_at: new Date('2026-08-14T12:20:00.000Z'),
      } as never)
      .execute()
    await db
      .updateTable('agent_session')
      .set({
        status: 'active',
        lock_status: 'processing',
        active_run_id: resumeRunId,
        next_recheck_at: null,
      } as never)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .execute()

    const applied = await consumeRedirectCurrentRunCommands({
      db,
      tenantId,
      sessionId: fixture.sessionId,
      runId: resumeRunId,
      runLeaseOwner: resumeLeaseOwner,
      runLeaseGeneration: 1,
      iteration: 1,
      now: () => new Date('2026-08-14T12:21:00.000Z'),
    })
    expect(applied).toMatchObject({ outcome: 'applied' })
    const row = await db
      .selectFrom('agent_session_pending_event')
      .select('event_payload')
      .where('event_type', '=', REDIRECT_CURRENT_RUN_PENDING_EVENT_TYPE)
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(row.event_payload.application).toMatchObject({ run_id: resumeRunId, iteration: 1 })
  })

  it('lets cancellation win a boundary race without applying the pending command', async () => {
    await receive('This must not overtake cancellation.')
    await db
      .updateTable('agent_session')
      .set({ status: 'cancelled', active_run_id: null, lock_status: 'idle' } as never)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .execute()

    expect((await consume()).outcome).toBe('fenced')
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(pending.processed_at).toBeNull()
    const appliedCount = await db
      .selectFrom('agent_session_event')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('event_type', '=', 'command.applied')
      .executeTakeFirstOrThrow()
    expect(Number(appliedCount.count)).toBe(0)
  })

  it('rejects an expired run lease before consuming or emitting command.applied', async () => {
    await receive('An expired owner must not apply this.')
    await db
      .updateTable('agent_session_run')
      .set({ lease_expires_at: new Date('2026-08-14T12:09:59.000Z') })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()

    expect((await consume()).outcome).toBe('fenced')
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(pending.processed_at).toBeNull()
    const appliedCount = await db
      .selectFrom('agent_session_event')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('event_type', '=', 'command.applied')
      .executeTakeFirstOrThrow()
    expect(Number(appliedCount.count)).toBe(0)
  })

  it('rolls back command consumption when the unchanged generation lease expires at write time', async () => {
    await receive('Do not apply after the lease expires mid-boundary.')
    await db
      .updateTable('agent_session_run')
      .set({ lease_expires_at: new Date('2026-08-14T12:10:30.000Z') })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    const observations = [
      new Date('2026-08-14T12:10:00.000Z'),
      new Date('2026-08-14T12:11:00.000Z'),
    ]
    let observation = 0

    const result = await consumeRedirectCurrentRunCommands({
      db,
      tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      runLeaseOwner: fixture.leaseOwner,
      runLeaseGeneration: fixture.leaseGeneration,
      iteration: 2,
      now: () => observations[Math.min(observation++, observations.length - 1)]!,
    })

    expect(result.outcome).toBe('fenced')
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(pending.processed_at).toBeNull()
    const appliedCount = await db
      .selectFrom('agent_session_event')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('event_type', '=', 'command.applied')
      .executeTakeFirstOrThrow()
    expect(Number(appliedCount.count)).toBe(0)
  })

  it('atomically makes terminal state win admission instead of stranding a late command', async () => {
    const text = 'This arrives as the run terminalizes.'
    const commentId = await addUserComment(text)
    let releaseTerminal!: () => void
    let markTerminalLocked!: () => void
    const terminalLocked = new Promise<void>((resolve) => {
      markTerminalLocked = resolve
    })
    const terminalRelease = new Promise<void>((resolve) => {
      releaseTerminal = resolve
    })
    const terminal = withPendingRunInputTerminalFence({
      db,
      tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      runLeaseOwner: fixture.leaseOwner,
      runLeaseGeneration: fixture.leaseGeneration,
      now: () => new Date('2026-08-14T12:10:00.000Z'),
      terminalize: async (trx) => {
        markTerminalLocked()
        await terminalRelease
        await trx
          .updateTable('agent_session_run')
          .set({ finished_at: new Date('2026-08-14T12:10:00.000Z'), stop_reason: 'end_turn' })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', fixture.runId)
          .execute()
        await trx
          .updateTable('agent_session')
          .set({ status: 'completed', lock_status: 'idle' } as never)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', fixture.sessionId)
          .execute()
        return 'committed'
      },
    })
    await terminalLocked
    const lateReceipt = receiveRedirectCurrentRunCommand({
      db,
      tenantId,
      taskId: fixture.taskId,
      commentId,
      userId,
      text,
    })
    await new Promise<void>((resolve) => setImmediate(resolve))
    releaseTerminal()

    await expect(terminal).resolves.toEqual({ outcome: 'terminalized', value: 'committed' })
    await expect(lateReceipt).resolves.toEqual({ outcome: 'ignored', reason: 'session_terminal' })
    const stranded = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .execute()
    expect(stranded).toEqual([])
  })

  it('yields the atomic terminal handoff when a redirect committed first', async () => {
    await receive('Re-plan before terminal state.')
    let terminalCalled = false
    const terminal = await withPendingRunInputTerminalFence({
      db,
      tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      runLeaseOwner: fixture.leaseOwner,
      runLeaseGeneration: fixture.leaseGeneration,
      now: () => new Date('2026-08-14T12:10:00.000Z'),
      terminalize: async () => {
        terminalCalled = true
      },
    })
    expect(terminal).toEqual({ outcome: 'pending_input' })
    expect(terminalCalled).toBe(false)
    expect((await consume()).outcome).toBe('applied')
  })

  it('fences command consumption by tenant, session run, lease owner, and lease generation', async () => {
    await receive('Keep this command behind every runtime fence.')
    expect((await consume({ tenant: otherTenantId })).outcome).toBe('fenced')
    expect((await consume({ runId: id() })).outcome).toBe('fenced')
    expect((await consume({ leaseOwner: id() })).outcome).toBe('fenced')
    expect((await consume({ leaseGeneration: fixture.leaseGeneration + 1 })).outcome).toBe('fenced')
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(pending.processed_at).toBeNull()
  })
})
