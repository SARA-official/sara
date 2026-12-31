import { randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createTestDb, createTenantContextTestDb, ensureTenant } from '../tests/heartbeat/test-fixtures'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { ProactiveService } from './ProactiveService'
import { readProactiveBinding } from './ProactivePolicy'
import { captureProactiveDelta } from './ProactiveDelta'
import { ChatService } from './ChatService'
import { ChatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import { assertProactiveRuntimeOwner } from './ProactivePrivacy'
import type { FastifyRequest } from 'fastify'

const queue = vi.hoisted(() => ({
  add: vi.fn(async (_name: string, data: unknown, options: { jobId?: string }) => ({
    data,
    id: options.jobId,
  })),
  getJob: vi.fn(async () => null),
}))
vi.mock('../queues', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../queues')>()),
  getWorkPlannerQueue: () => queue,
  resolveAiEmployeeRunQueueForJob: async () => queue,
}))
const tenantId = randomUUID()
const firstUser = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2',
  otherUser = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const admin = createTestDb(),
  db = createTenantContextTestDb()
const asUser = <T>(userId: string, fn: () => T) =>
  runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'user', isPlatformAdmin: false }, fn)
beforeAll(async () => {
  await ensureTenant(admin, tenantId)
  for (const userId of [firstUser, otherUser])
    await sql`INSERT INTO user_roles (id,user_id,tenant_id,role,assigned_by,assigned_at) VALUES (${randomUUID()}::uuid,${userId}::uuid,${tenantId}::uuid,'user',NULL,now()) ON CONFLICT DO NOTHING`.execute(
      admin
    )
})
afterAll(async () => {
  await Promise.all([admin.destroy(), db.destroy()])
})

describe('Proactive private ownership and pause lifecycle', () => {
  it('keeps independent private bindings out of discovery and denies foreign direct access and fixed-thread mutation', async () => {
    const service = new ProactiveService(db),
      chat = new ChatService(db)
    const first = await asUser(firstUser, () => service.getOrInitialize(tenantId, firstUser))
    const before = await asUser(otherUser, () => chat.listThreads(tenantId, otherUser))
    const other = await asUser(otherUser, () => service.getOrInitialize(tenantId, otherUser))
    const after = await asUser(otherUser, () => chat.listThreads(tenantId, otherUser))
    expect(new Set([first.settings.agent_id, other.settings.agent_id]).size).toBe(2)
    expect(new Set([first.settings.thread_id, other.settings.thread_id]).size).toBe(2)
    expect(new Set([first.settings.session_id, other.settings.session_id]).size).toBe(2)
    expect(after.total).toBe(before.total)
    expect(
      after.threads.some((thread) =>
        [first.settings.thread_id, other.settings.thread_id].includes(thread.id)
      )
    ).toBe(false)
    expect(
      await asUser(otherUser, () =>
        chat.getThreadById(first.settings.thread_id, tenantId, otherUser)
      )
    ).toBeNull()
    await expect(
      asUser(otherUser, () =>
        readProactiveBinding(db, tenantId, first.settings.thread_id, otherUser)
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      asUser(otherUser, () =>
        assertProactiveRuntimeOwner({
          tenantId,
          user: { id: otherUser },
          params: { sessionId: first.settings.session_id },
          query: {},
        } as unknown as FastifyRequest)
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    await expect(
      asUser(otherUser, () =>
        chat.updateThread(other.settings.thread_id, tenantId, { visibility: 'tenant' }, otherUser)
      )
    ).rejects.toMatchObject({ code: 'PROACTIVE_THREAD_FIXED' })
    await expect(
      asUser(otherUser, () => chat.deleteThread(other.settings.thread_id, tenantId, otherUser))
    ).rejects.toMatchObject({ code: 'PROACTIVE_THREAD_FIXED' })
    await expect(
      asUser(otherUser, () => chat.deleteThread(first.settings.thread_id, tenantId, otherUser))
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('preserves the authenticated RLS owner when adding a canonical operation identity', async () => {
    const service = new ProactiveService(db)
    const first = await asUser(firstUser, () => service.getOrInitialize(tenantId, firstUser))
    const withDispatchIdentity = <T>(run: () => T) => runWithDatabaseTenantContext({
      ...getDatabaseTenantContext(),
      canonicalAgentOperation: { tenantId, userId: firstUser, agentId: first.settings.agent_id,
        sessionId: first.settings.session_id, runId: randomUUID(), threadId: first.settings.thread_id,
        turnId: null, leaseOwner: null, leaseGeneration: null },
    }, run)
    await expect(asUser(firstUser, () => withDispatchIdentity(() =>
      readProactiveBinding(db, tenantId, first.settings.thread_id, firstUser)
    ))).resolves.toMatchObject({ settings: { thread_id: first.settings.thread_id } })
    // An internal operation's principal is not authority to change the inherited DB user.
    await expect(asUser(otherUser, () => withDispatchIdentity(() =>
      readProactiveBinding(db, tenantId, first.settings.thread_id, otherUser)
    ))).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('durably cancels a queued wake on Pause, admits manual dialog while OFF, and re-enables the same session', async () => {
    const service = new ProactiveService(db)
    const initial = await asUser(otherUser, () => service.getOrInitialize(tenantId, otherUser))
    const active = await asUser(otherUser, () =>
      service.updateSettings(tenantId, otherUser, initial.config_revision, {
        system_prompt: 'Isolated private employee.',
        enabled: true,
      })
    )
    const wake = await asUser(otherUser, () =>
      service.requestWake(tenantId, otherUser, randomUUID())
    )
    const event = await admin
      .selectFrom('agent_session_pending_event')
      .selectAll()
      .where('id', '=', wake.wake_id!)
      .executeTakeFirstOrThrow()
    const paused = await asUser(otherUser, () =>
      service.updateSettings(tenantId, otherUser, active.config_revision, { enabled: false })
    )
    const cancelled = await admin
      .selectFrom('chat_turn')
      .selectAll()
      .where('id', '=', event.event_payload.chat_turn_id)
      .executeTakeFirstOrThrow()
    expect(cancelled.status).toBe('cancelled')
    expect(cancelled.terminal_reason).toBe('proactive_paused')
    expect(
      (await asUser(otherUser, () => service.requestWake(tenantId, otherUser, randomUUID()))).status
    ).toBe('disabled')
    const messageId = randomUUID()
    await admin
      .insertInto('chat_messages')
      .values({
        id: messageId,
        thread_id: paused.settings.thread_id,
        role: 'user',
        content: 'Manual dialog while automatic waking is OFF.',
      } as never)
      .execute()
    const lifecycle = new ChatTurnLifecycleService(db, null, null, null, false)
    const manual = await asUser(otherUser, () =>
      lifecycle.createOrGet({
        tenantId,
        threadId: paused.settings.thread_id,
        userMessageId: messageId,
        requestedByUserId: otherUser,
        agentId: paused.settings.agent_id,
        agentSessionId: paused.settings.session_id,
        agentLoopVersion: 'canonical',
      })
    )
    const dispatch = await asUser(otherUser, () =>
      lifecycle.dispatchNext({
        tenantId,
        threadId: paused.settings.thread_id,
        sessionId: paused.settings.session_id,
      })
    )
    expect(dispatch?.turn.id).toBe(manual.id)
    const resumed = await asUser(otherUser, () =>
      service.updateSettings(tenantId, otherUser, paused.config_revision, { enabled: true })
    )
    expect(resumed.settings.session_id).toBe(initial.settings.session_id)
    expect(resumed.settings.thread_id).toBe(initial.settings.thread_id)
  })
  it('captures stable authorized pages, replays a failed batch, and delivers the remaining page after success', async () => {
    const service = new ProactiveService(db)
    const { settings } = await asUser(firstUser, () => service.getOrInitialize(tenantId, firstUser))
    const threadId = randomUUID()
    await admin
      .insertInto('chat_threads')
      .values({
        id: threadId,
        tenant_id: tenantId,
        owner_user_id: firstUser,
        title: 'Isolated delta source',
        visibility: 'private',
      } as never)
      .execute()
    const at = new Date(Date.now() + 1000)
    const ids = Array.from({ length: 27 }, () => randomUUID()).sort()
    await admin
      .insertInto('chat_messages')
      .values(
        ids.map((id) => ({
          id,
          thread_id: threadId,
          role: 'user',
          content: 'Isolated change',
          created_at: at,
          ai_context_enabled: true,
        })) as never
      )
      .execute()
    const batch = await asUser(firstUser, () =>
      captureProactiveDelta(db, tenantId, firstUser, settings)
    )
    const activity = batch.deltas.find((delta) => delta.source === 'activity')!
    expect(activity).toMatchObject({ count: 25, count_kind: 'page', total: null, has_more: true })
    expect((activity.refs as Array<{ source_ref: string }>).map((ref) => ref.source_ref)).toEqual(
      ids.slice(0, 25).map((id) => `chat_message:${id}`)
    )
    const failedId = randomUUID()
    await admin
      .insertInto('agent_session_pending_event')
      .values({
        id: failedId,
        tenant_id: tenantId,
        session_id: settings.session_id,
        event_type: 'proactive.wakeup',
        // A real wake stores its principal, cause and mail window. Without the window the
        // replay reads mail again instead of repeating the captured page.
        event_payload: {
          ...batch,
          outcome: 'failed',
          execution_principal: firstUser,
          session_wake_cause: {
            schema: 'sara.session-wake-cause.v1',
            cause_id: failedId,
            session_id: settings.session_id,
          },
          source_pages: {
            mail: {
              from: settings.delta_started_at,
              through: at.toISOString(),
              cursor: null,
              mail_age_from: settings.delta_started_at,
            },
          },
        },
        created_at: new Date(),
        processed_at: new Date(),
      } as never)
      .execute()
    const retry = await asUser(firstUser, () =>
      captureProactiveDelta(db, tenantId, firstUser, settings)
    )
    expect(retry).toMatchObject({
      deltas: batch.deltas,
      activity_cursor: batch.activity_cursor,
      retry_of: failedId,
    })
    await admin
      .updateTable('agent_session_pending_event')
      .set({ event_payload: { ...batch, outcome: 'completed' } })
      .where('id', '=', failedId)
      .execute()
    const next = await asUser(firstUser, () =>
      captureProactiveDelta(db, tenantId, firstUser, settings)
    )
    const remaining = next.deltas.find((delta) => delta.source === 'activity')!
    expect(remaining).toMatchObject({ count: 2, count_kind: 'page', total: null, has_more: false })
    expect((remaining.refs as Array<{ source_ref: string }>).map((ref) => ref.source_ref)).toEqual(
      ids.slice(25).map((id) => `chat_message:${id}`)
    )
  })
  it('rotates only an idle paused binding and retains private read-only history without racing source admission', async () => {
    const service = new ProactiveService(db), chat = new ChatService(db)
    const initial = await asUser(firstUser, () => service.getOrInitialize(tenantId, firstUser))
    const configured = await asUser(firstUser, () => service.updateSettings(tenantId, firstUser, initial.config_revision, {
      system_prompt: 'Keep my isolated employee identity.', wake_prompt: 'Use my saved wake instruction.',
      interval_minutes: 30, tool_denylist: ['task_create'], enabled: true,
    }))
    await expect(asUser(firstUser, () => service.resetSession(tenantId, firstUser, configured.config_revision)))
      .rejects.toMatchObject({ code: 'PROACTIVE_RESET_REQUIRES_PAUSE' })
    const paused = await asUser(firstUser, () => service.updateSettings(tenantId, firstUser, configured.config_revision, { enabled: false }))
    const old = paused.settings
    const pendingMessage = await asUser(firstUser, () => chat.createMessage(old.thread_id, tenantId,
      { role: 'user', content: 'Isolated input awaiting admission.' } as never, firstUser))
    await expect(asUser(firstUser, () => service.resetSession(tenantId, firstUser, paused.config_revision)))
      .rejects.toMatchObject({ code: 'PROACTIVE_RESET_BUSY' })
    const lifecycle = new ChatTurnLifecycleService(db, null, null, null, false)
    const turn = await asUser(firstUser, () => lifecycle.createOrGet({ tenantId,
      threadId: old.thread_id, userMessageId: pendingMessage.id, requestedByUserId: firstUser,
      agentId: old.agent_id, agentSessionId: old.session_id,
      agentLoopVersion: paused.session.agent_loop_version,
    }))
    await expect(asUser(firstUser, () => service.resetSession(tenantId, firstUser, paused.config_revision)))
      .rejects.toMatchObject({ code: 'PROACTIVE_RESET_BUSY' })
    // The fixture explicitly uses the existing canonical stop; reset never invokes cancellation.
    expect((await asUser(firstUser, () => lifecycle.cancelThread({ tenantId, threadId: old.thread_id }))).cancelledTurnIds).toContain(turn.id)
    await admin.transaction().execute(async trx => {
      await trx.selectFrom('agent_session').select('id').where('id', '=', old.session_id).forUpdate().execute()
      await expect(asUser(firstUser, () => service.resetSession(tenantId, firstUser, paused.config_revision)))
        .rejects.toMatchObject({ code: 'PROACTIVE_RESET_BUSY' })
    })
    const contextId = randomUUID()
    await admin.insertInto('agent_session_context_block').values({ id: contextId, tenant_id: tenantId,
      session_id: old.session_id, block_type: 'chat_owner_prompt', generation: 0,
      content: 'Retained isolated context.', metadata: {}, created_at: new Date() } as never).execute()
    const rotations = await asUser(firstUser, () => Promise.allSettled([
      service.resetSession(tenantId, firstUser, paused.config_revision),
      service.resetSession(tenantId, firstUser, paused.config_revision),
    ]))
    expect(rotations.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect(rotations.find(result => result.status === 'rejected')).toMatchObject({
      reason: { code: 'PROACTIVE_STALE_REVISION' },
    })
    const fresh = (rotations.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<ProactiveService['resetSession']>>>).value
    for (const field of ['system_prompt', 'wake_prompt', 'model', 'tool_denylist', 'delta_sources', 'interval_minutes'] as const)
      expect(fresh.settings[field]).toEqual(old[field])
    expect(fresh.settings).toMatchObject({ agent_id: old.agent_id, enabled: false,
      config_revision: paused.config_revision + 1, last_wake_id: null })
    expect(fresh.settings.thread_id).not.toBe(old.thread_id)
    expect(fresh.settings.session_id).not.toBe(old.session_id)
    expect(fresh.session.active_run_id).toBeNull()
    expect(fresh.session.next_recheck_at).toBeNull()
    expect((await admin.selectFrom('chat_messages').select('id').where('thread_id', '=', fresh.settings.thread_id).execute())).toEqual([])
    expect((await admin.selectFrom('agent_session_context_block').select('id').where('session_id', '=', fresh.settings.session_id).execute())).toEqual([])
    expect(await admin.selectFrom('agent_session_context_block').select('id').where('id', '=', contextId).executeTakeFirst()).toBeTruthy()
    expect(await admin.selectFrom('chat_messages').select('id').where('id', '=', pendingMessage.id).executeTakeFirst()).toBeTruthy()
    expect((await asUser(firstUser, () => chat.getThreadById(old.thread_id, tenantId, firstUser)))?.is_archived).toBe(true)
    expect(await asUser(otherUser, () => chat.getThreadById(old.thread_id, tenantId, otherUser))).toBeNull()
    expect(await asUser(firstUser, () => chat.getThreadById(old.thread_id, tenantId))).toBeNull()
    for (const archived of [false, true]) {
      const ordinary = await asUser(firstUser, () => chat.listThreads(tenantId, firstUser, { archived }))
      expect(ordinary.threads.some(thread => [old.thread_id, fresh.settings.thread_id].includes(thread.id))).toBe(false)
    }
    await expect(asUser(firstUser, () => chat.updateThread(old.thread_id, tenantId, { visibility: 'tenant' }, firstUser)))
      .rejects.toMatchObject({ code: 'PROACTIVE_THREAD_FIXED' })
    await expect(asUser(firstUser, () => chat.deleteThread(old.thread_id, tenantId, firstUser)))
      .rejects.toMatchObject({ code: 'PROACTIVE_THREAD_FIXED' })
    await expect(asUser(firstUser, () => chat.createMessage(old.thread_id, tenantId,
      { role: 'user', content: 'Must not reopen retired context.' } as never, firstUser)))
      .rejects.toMatchObject({ code: 'PROACTIVE_THREAD_RETIRED' })
    await expect(asUser(firstUser, () => chat.toggleMessageContext(pendingMessage.id, tenantId, firstUser, false)))
      .rejects.toMatchObject({ code: 'PROACTIVE_THREAD_RETIRED' })
    await expect(asUser(otherUser, () => assertProactiveRuntimeOwner({ tenantId, user: { id: otherUser },
      params: { sessionId: old.session_id }, query: {} } as unknown as FastifyRequest)))
      .rejects.toMatchObject({ code: 'NOT_FOUND' })
    // A source commit and a second rotation may race; exactly one can win the shared lock.
    const race = await asUser(firstUser, () => Promise.allSettled([
      chat.createMessage(fresh.settings.thread_id, tenantId,
        { role: 'user', content: 'Isolated concurrent source.' } as never, firstUser),
      service.resetSession(tenantId, firstUser, fresh.config_revision),
    ]))
    expect(race.filter(result => result.status === 'fulfilled')).toHaveLength(1)
    expect((race.find(result => result.status === 'rejected') as PromiseRejectedResult).reason.code)
      .toMatch(/^PROACTIVE_(RESET_BUSY|THREAD_RETIRED)$/)
  })
})
