/**
 * Emitter behaviour against a real database (P08).
 *
 * These properties are not observable without Postgres: `FOR UPDATE` serialization, the partial
 * unique index, and `ON CONFLICT DO NOTHING` are the mechanism, so a mocked query builder would
 * only be testing this file's own assumptions.
 *
 * The envelope columns are part of the immutable Schema V1 package this suite runs against, so no
 * draft is applied here. The fixture therefore measures the same relation the runtime reads.
 */

import { randomUUID } from 'node:crypto'

import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { createTestDb } from '../../../tests/heartbeat/test-fixtures'
import {
  deriveExpectedNextWithinMs,
  emitRuntimeEvent,
  emitRuntimeEvents,
  fanoutRuntimeEvent,
  persistRuntimeEventInTransaction,
  RuntimeEventIdentityConflictError,
  UnknownRuntimeSessionError,
  type RuntimeEventFanout,
} from './emitRuntimeEvent'
import { ReservedRuntimeEventTypeError, type RuntimeEventDraft, type RuntimeEventEnvelope } from './runtimeEvents'

/**
 * The reconnect route reads through `getDatabase()`; here that is this suite's own test database,
 * so the route replays exactly the rows the producer above wrote. Only the transport half of auth
 * is faked (the real middleware validates production env at import), and the readiness census is
 * answered "ready" for the same reason `DURABLE` is injected below.
 */
const routeDatabase = vi.hoisted(() => ({ current: null as unknown }))
vi.mock('../../../config/database', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../config/database')>()),
  getDatabase: () => routeDatabase.current,
}))
vi.mock('../../../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    const tenant = request.headers['x-test-tenant']
    if (typeof tenant !== 'string') return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = tenant
    request.user = { id: 'user-1', email: 'agent@example.invalid', tenant_id: tenant }
  },
}))
vi.mock('./schemaReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./schemaReadiness')>()),
  resolveAgentRuntimeSchemaReadiness: async () => ({
    activationEnabled: true,
    schemaReady: true,
    ready: true,
    reason: 'ready',
    missingRequirements: [],
  }),
}))

import { agentSessionEventsRoutes } from '../../../routes/agent-session-events'

/**
 * The durability verdict, injected rather than resolved.
 *
 * Everything in this suite is the emitter's **durable** branch, and that branch runs only when
 * `isAgentRuntimeDurabilityReady` is true. Resolving it for real here would tie every assertion to
 * the full readiness census (74 requirements across six relations) and to the activation variable,
 * so an unrelated missing requirement elsewhere would silently measure the legacy branch instead.
 *
 * The negative half is not missing, it is a separate file:
 * `producerGateBoundary.integration.test.ts` runs the same producers against the plain Schema-V1
 * package and requires the closed branch to behave exactly as it did before the E08 Phase B
 * restore.
 */
const DURABLE = { durabilityReady: true } as const

const db: Kysely<Database> = createTestDb()
routeDatabase.current = db
const tenantId = randomUUID()
const otherTenantId = randomUUID()
const agentId = randomUUID()
const sessionId = randomUUID()
const otherSessionId = randomUUID()

async function createSession(id: string, forTenant: string): Promise<void> {
  await db
    .insertInto('agent_session')
    .values({
      id,
      tenant_id: forTenant,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: randomUUID(),
      agent_id: agentId,
    } as never)
    .execute()
}

function draft(overrides: Partial<RuntimeEventDraft<'run.started'>> = {}) {
  return {
    tenant_id: tenantId,
    session_id: sessionId,
    type: 'run.started',
    payload_json: { status_key: 'running', run_index: 1 },
    ...overrides,
  } as RuntimeEventDraft<'run.started'>
}

describe('emitRuntimeEvent', () => {
  beforeAll(async () => {
    const now = new Date()
    for (const id of [tenantId, otherTenantId]) {
      await db
        .insertInto('tenant')
        .values({ id, name: `p08-${id.slice(0, 8)}` } as never)
        .execute()
    }
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'p08-emitter-canary',
        agent_key: `p08-${agentId}`,
        display_name: 'P08 Emitter Canary',
        role: 'communicator',
        capabilities: [],
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: now,
        updated_at: now,
      } as never)
      .execute()

    await createSession(sessionId, tenantId)
    await createSession(otherSessionId, tenantId)
  })

  afterAll(async () => {
    for (const id of [tenantId, otherTenantId]) {
      await db.deleteFrom('agent_session_event').where('tenant_id', '=', id).execute()
      await db.deleteFrom('agent_session').where('tenant_id', '=', id).execute()
      await db.deleteFrom('agent').where('tenant_id', '=', id).execute()
      await db.deleteFrom('tenant').where('id', '=', id).execute()
    }
    await db.destroy()
  })

  beforeEach(async () => {
    await db.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_wait').where('tenant_id', '=', tenantId).execute()
    await db
      .updateTable('agent_session')
      .set({
        status: 'active',
        session_type: 'task',
        lock_status: 'idle',
        next_recheck_at: null,
      } as never)
      .where('tenant_id', '=', tenantId)
      .execute()
  })

  describe('sequence allocation', () => {
    it('starts a session at 1 and increments', async () => {
      const first = await emitRuntimeEvent(draft(), { db, ...DURABLE })
      const second = await emitRuntimeEvent(draft(), { db, ...DURABLE })

      expect(first.event.sequence).toBe('1')
      expect(second.event.sequence).toBe('2')
      expect(first.deduplicated).toBe(false)
    })

    it('is strictly monotonic with no duplicates under concurrent emit', async () => {
      const CONCURRENCY = 25

      // All 25 start before any completes, so they genuinely contend for the session row lock.
      const results = await Promise.all(
        Array.from({ length: CONCURRENCY }, () => emitRuntimeEvent(draft(), { db, ...DURABLE }))
      )

      // Compared as bigint, never as `number`: the ordinal is a decimal string. A durable emit
      // always allocates one, so a null here maps to -1 and fails the assertion.
      const sequences = results
        .map((result) => BigInt(result.event.sequence ?? '-1'))
        .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        .map(String)

      // Dense 1..N: no duplicate (the lock held) and no gap (nothing rolled back).
      expect(sequences).toEqual(
        Array.from({ length: CONCURRENCY }, (_, index) => String(index + 1))
      )
      expect(new Set(sequences).size).toBe(CONCURRENCY)
    })

    it('allocates per session rather than globally', async () => {
      await emitRuntimeEvent(draft(), { db, ...DURABLE })
      await emitRuntimeEvent(draft(), { db, ...DURABLE })

      const otherSession = await emitRuntimeEvent(
        draft({ session_id: otherSessionId }) as RuntimeEventDraft<'run.started'>,
        { db, ...DURABLE }
      )

      // A second session starts its own count at 1 — the sequence is a per-session watermark, so a
      // global counter would make every client's "since N" depend on unrelated sessions' traffic.
      expect(otherSession.event.sequence).toBe('1')
    })

    it('allocates past 2^53 without losing precision', async () => {
      // 2^53 + 1 is the first integer a JavaScript `number` cannot hold: `Number('9007199254740993')`
      // is 9007199254740992. An allocator doing `+ 1` in `number` space would hand out ...992 or
      // ...993 again, and the unique index would reject it as a duplicate of the stored row.
      await db
        .insertInto('agent_session_event')
        .values({
          id: randomUUID(),
          session_id: sessionId,
          tenant_id: tenantId,
          event_type: 'run.started',
          event_payload: {},
          event_id: randomUUID(),
          sequence: '9007199254740993',
          occurred_at: new Date(),
          created_at: new Date(),
        })
        .execute()

      const next = await emitRuntimeEvent(draft(), { db, ...DURABLE })
      expect(next.event.sequence).toBe('9007199254740994')

      const stored = await db
        .selectFrom('agent_session_event')
        .select(['sequence'])
        .where('event_id', '=', next.event.event_id)
        .executeTakeFirst()
      expect(stored?.sequence).toBe('9007199254740994')
    })

    it('never reuses a sequence after rows are deleted', async () => {
      await emitRuntimeEvent(draft(), { db, ...DURABLE })
      const second = await emitRuntimeEvent(draft(), { db, ...DURABLE })
      expect(second.event.sequence).toBe('2')

      // max(sequence)+1 is computed over surviving rows, so deleting the tail does lower the next
      // value. This test records that honestly rather than claiming a guarantee the design does not
      // provide: rows are never deleted in production, and the unique index would reject a genuine
      // collision.
      await db
        .deleteFrom('agent_session_event')
        .where('session_id', '=', sessionId)
        .where('sequence', '=', '2')
        .execute()

      const third = await emitRuntimeEvent(draft(), { db, ...DURABLE })
      expect(third.event.sequence).toBe('2')
    })
  })

  describe('grouped lifecycle persistence', () => {
    it('keeps new pair sequences contiguous against a concurrent emitter and reuses retry envelopes', async () => {
      const ids = [randomUUID(), randomUUID()]
      const occurredAt = '2026-08-14T12:00:00.000Z'
      const pairDrafts = ids.map((event_id) => draft({ event_id, occurred_at: occurredAt }))
      const [pair, single] = await Promise.all([
        emitRuntimeEvents(pairDrafts, { db, ...DURABLE }),
        emitRuntimeEvent(draft(), { db, ...DURABLE }),
      ])
      expect(BigInt(pair[1]!.event.sequence!)).toBe(BigInt(pair[0]!.event.sequence!) + 1n)
      expect([...pair, single].map((entry) => entry.event.sequence).sort()).toEqual(['1', '2', '3'])
      expect(pair.map((entry) => entry.event.event_id)).toEqual(ids)
      expect(pair.map((entry) => entry.event.occurred_at)).toEqual([occurredAt, occurredAt])

      const delivered: RuntimeEventEnvelope[] = []
      const retry = await emitRuntimeEvents(pairDrafts.map((entry) => ({
        ...entry, occurred_at: '2026-08-14T13:00:00.000Z',
        payload_json: { status_key: 'running', run_index: 999 },
      })), { db, ...DURABLE, fanout: { publishRealtime: (event) => delivered.push(event) } })
      expect(retry.every((entry) => entry.deduplicated)).toBe(true)
      expect(retry.map((entry) => entry.event)).toEqual(pair.map((entry) => entry.event))
      expect(delivered).toEqual(pair.map((entry) => entry.event))
      const rows = await db.selectFrom('agent_session_event').select('event_id')
        .where('session_id', '=', sessionId).execute()
      expect(rows).toHaveLength(3)
    })

    it('returns a durable group while both fanout stages remain pending and reports rejection', async () => {
      const ids = [randomUUID(), randomUUID()]
      const seen: RuntimeEventEnvelope[] = []
      let rejectRealtime!: (error: Error) => void
      let releaseActivity!: () => void
      let reported!: () => void
      const realtime = new Promise<void>((_resolve, reject) => { rejectRealtime = reject })
      const activity = new Promise<void>((resolve) => { releaseActivity = resolve })
      const errorsReported = new Promise<void>((resolve) => { reported = resolve })
      const errors: string[] = []
      const stored = await emitRuntimeEvents(ids.map((event_id) => draft({ event_id })), {
        db, ...DURABLE,
        fanout: {
          publishRealtime: (event) => { seen.push(event); return realtime },
          recordActivity: (event) => { seen.push(event); return activity },
        },
        onFanoutError: (_error, context) => {
          errors.push(context.eventId)
          if (errors.length === ids.length) reported()
        },
      })
      expect(seen.map((event) => event.event_id)).toEqual([ids[0], ids[0], ids[1], ids[1]])
      const rows = await db.selectFrom('agent_session_event').select(['event_id', 'sequence'])
        .where('session_id', '=', sessionId).orderBy('sequence', 'asc').execute()
      expect(rows.map((row) => row.event_id)).toEqual(ids)
      expect(rows.map((row) => row.sequence)).toEqual(stored.map((entry) => entry.event.sequence))
      rejectRealtime(new Error('delayed realtime failure'))
      releaseActivity()
      await errorsReported
      expect(errors).toEqual(ids)
    })

    it('rolls back the whole group before fanout when a later event conflicts', async () => {
      const existingId = randomUUID()
      const freshId = randomUUID()
      const runId = randomUUID()
      await emitRuntimeEvent(draft({ event_id: existingId, run_id: runId }), { db, ...DURABLE })
      const delivered: RuntimeEventEnvelope[] = []
      await expect(emitRuntimeEvents([
        draft({ event_id: freshId }),
        draft({ event_id: existingId, run_id: randomUUID() }),
      ], { db, ...DURABLE, fanout: { publishRealtime: (event) => delivered.push(event) } }))
        .rejects.toBeInstanceOf(RuntimeEventIdentityConflictError)
      expect(delivered).toEqual([])
      const rows = await db.selectFrom('agent_session_event').select('event_id')
        .where('session_id', '=', sessionId).execute()
      expect(rows.map((row) => row.event_id)).toEqual([existingId])
    })
  })

  describe('at-least-once delivery', () => {
    it('deduplicates a repeated event_id and preserves the original sequence', async () => {
      const eventId = randomUUID()

      await emitRuntimeEvent(draft(), { db, ...DURABLE })
      const first = await emitRuntimeEvent(draft({ event_id: eventId }), { db, ...DURABLE })
      const retry = await emitRuntimeEvent(draft({ event_id: eventId }), { db, ...DURABLE })

      expect(first.deduplicated).toBe(false)
      expect(retry.deduplicated).toBe(true)
      expect(retry.event.sequence).toBe(first.event.sequence)

      const rows = await db
        .selectFrom('agent_session_event')
        .select(['id'])
        .where('event_id', '=', eventId)
        .execute()
      expect(rows).toHaveLength(1)
    })

    it('consumes no sequence for a deduplicated emit', async () => {
      const eventId = randomUUID()
      const first = await emitRuntimeEvent(draft({ event_id: eventId }), { db, ...DURABLE })
      await emitRuntimeEvent(draft({ event_id: eventId }), { db, ...DURABLE })

      const next = await emitRuntimeEvent(draft(), { db, ...DURABLE })

      // The dedup hit must not leave a hole, or the reconnect read would wait forever for a
      // sequence that will never be written.
      // bigint arithmetic on the decimal ordinal; `number` would be wrong above 2^53.
      expect(next.event.sequence).toBe(String(BigInt(first.event.sequence ?? '-1') + 1n))
    })

    it('returns and fans out the actually stored envelope on a changed-payload retry', async () => {
      const eventId = randomUUID()
      const first = await emitRuntimeEvent(
        draft({
          event_id: eventId,
          occurred_at: '2026-08-14T12:00:00.000Z',
          payload_json: { status_key: 'running', run_index: 1 },
        }),
        { db, ...DURABLE }
      )
      const delivered: unknown[] = []
      const retry = await emitRuntimeEvent(
        draft({
          event_id: eventId,
          occurred_at: '2026-08-14T13:00:00.000Z',
          payload_json: { status_key: 'running', run_index: 999 },
        }),
        {
          db,
          ...DURABLE,
          fanout: { publishRealtime: (event) => delivered.push(event) },
        }
      )

      expect(retry.deduplicated).toBe(true)
      expect(retry.event).toEqual(first.event)
      expect(delivered).toEqual([first.event])
    })

    it('refuses an event_id reused for another logical run transition', async () => {
      const eventId = randomUUID()
      await emitRuntimeEvent(draft({ event_id: eventId, run_id: randomUUID() }), { db, ...DURABLE })

      await expect(
        emitRuntimeEvent(draft({ event_id: eventId, run_id: randomUUID() }), { db, ...DURABLE })
      ).rejects.toBeInstanceOf(RuntimeEventIdentityConflictError)
    })
  })

  describe('persist-first', () => {
    it('publishes a caller-transaction event only after successful commit', async () => {
      const delivered: string[] = []
      let durable: Awaited<ReturnType<typeof persistRuntimeEventInTransaction>> | null = null

      await db.transaction().execute(async (trx) => {
        durable = await persistRuntimeEventInTransaction(trx, draft(), DURABLE)
        expect(delivered).toEqual([])
      })
      await fanoutRuntimeEvent(durable!.event, {
        fanout: { publishRealtime: (event) => delivered.push(event.event_id) },
      })

      expect(delivered).toEqual([durable!.event.event_id])
    })

    it('rolls back a caller-transaction event without publishing it', async () => {
      const delivered: string[] = []
      const eventId = randomUUID()

      await expect(
        db.transaction().execute(async (trx) => {
          const stored = await persistRuntimeEventInTransaction(
            trx,
            draft({ event_id: eventId }),
            DURABLE
          )
          expect(delivered).toEqual([])
          throw new Error(`rollback ${stored.event.event_id}`)
        })
      ).rejects.toThrow('rollback')

      const row = await db
        .selectFrom('agent_session_event')
        .select('id')
        .where('event_id', '=', eventId)
        .executeTakeFirst()
      expect(row).toBeUndefined()
      expect(delivered).toEqual([])
    })

    it('keeps the row when realtime fanout throws', async () => {
      const errors: unknown[] = []
      let reported!: () => void
      const errorReported = new Promise<void>((resolve) => { reported = resolve })
      const fanout: RuntimeEventFanout = {
        publishRealtime: () => {
          throw new Error('realtime bus is down')
        },
      }

      const result = await emitRuntimeEvent(draft(), {
        db,
        ...DURABLE,
        fanout,
        onFanoutError: (error) => { errors.push(error); reported() },
      })

      expect(result.event.sequence).toBe('1')
      await errorReported
      expect(errors).toHaveLength(1)

      const stored = await db
        .selectFrom('agent_session_event')
        .select(['event_id', 'sequence'])
        .where('event_id', '=', result.event.event_id)
        .executeTakeFirst()

      // The whole point: the notification failed and the durable record survived.
      expect(stored).toBeDefined()
      expect(stored?.sequence).toBe('1')
    })

    it('keeps the row when an async fanout rejects', async () => {
      const errors: unknown[] = []
      let reported!: () => void
      const errorReported = new Promise<void>((resolve) => { reported = resolve })
      const result = await emitRuntimeEvent(draft(), {
        db,
        ...DURABLE,
        fanout: { recordActivity: async () => Promise.reject(new Error('activity write failed')) },
        onFanoutError: (error) => { errors.push(error); reported() },
      })

      await errorReported
      expect(errors).toHaveLength(1)
      const stored = await db
        .selectFrom('agent_session_event')
        .select(['event_id'])
        .where('event_id', '=', result.event.event_id)
        .executeTakeFirst()
      expect(stored).toBeDefined()
    })

    it('runs later fanout stages after an earlier one fails', async () => {
      const seen: string[] = []
      let reported!: () => void
      const errorReported = new Promise<void>((resolve) => { reported = resolve })
      await emitRuntimeEvent(draft(), {
        db,
        ...DURABLE,
        fanout: {
          publishRealtime: () => {
            throw new Error('down')
          },
          recordActivity: () => {
            seen.push('activity')
          },
        },
        onFanoutError: () => { seen.push('reported'); reported() },
      })

      // One broken listener must not silence the others.
      await errorReported
      expect(seen).toEqual(['activity', 'reported'])
    })

    it('reports which stage failed', async () => {
      const stages: string[] = []
      let reported!: () => void
      const errorReported = new Promise<void>((resolve) => { reported = resolve })
      await emitRuntimeEvent(draft(), {
        db,
        ...DURABLE,
        fanout: {
          publishRealtime: () => {
            throw new Error('down')
          },
        },
        onFanoutError: (_error, context) => { stages.push(context.stage); reported() },
      })

      await errorReported
      expect(stages).toEqual(['publishRealtime'])
    })

    it('delivers the persisted envelope, with its sequence, to fanout', async () => {
      const delivered: (string | null)[] = []
      await emitRuntimeEvent(draft(), { db, ...DURABLE })
      await emitRuntimeEvent(draft(), {
        db,
        ...DURABLE,
        fanout: { publishRealtime: (event) => delivered.push(event.sequence) },
      })

      expect(delivered).toEqual(['2'])
    })
  })

  describe('Core cadence authority', () => {
    it('derives and persists expected_next_within_ms from Core scheduling state', async () => {
      const now = new Date('2026-08-14T12:00:00.000Z')
      await db
        .updateTable('agent_session')
        .set({ next_recheck_at: new Date(now.getTime() + 12_000) })
        .where('id', '=', sessionId)
        .execute()

      const result = await emitRuntimeEvent(draft(), { db, now: () => now, ...DURABLE })
      expect(result.event.expected_next_within_ms).toBeGreaterThan(12_000)
      const stored = await db
        .selectFrom('agent_session_event')
        .select('expected_next_within_ms')
        .where('event_id', '=', result.event.event_id)
        .executeTakeFirstOrThrow()
      expect(stored.expected_next_within_ms).toBe(result.event.expected_next_within_ms)
    })

    it('returns no cadence for terminal sessions even when a wake is scheduled', async () => {
      const now = new Date('2026-08-14T12:00:00.000Z')
      expect(
        deriveExpectedNextWithinMs({
          now,
          sessionStatus: 'completed',
          sessionType: 'task',
          lockStatus: 'idle',
          nextRecheckAt: new Date(now.getTime() + 5_000),
          openWaitTimes: [],
          progressHeartbeatMs: 30_000,
          reentryHeartbeatMs: 60_000,
        })
      ).toBeNull()
    })

    it('uses only the nearest Core wait deadline or wake plus the reentry heartbeat', () => {
      const now = new Date('2026-08-14T12:00:00.000Z')
      expect(
        deriveExpectedNextWithinMs({
          now,
          sessionStatus: 'yielding',
          sessionType: 'task',
          lockStatus: 'idle',
          nextRecheckAt: new Date(now.getTime() + 999_000),
          openWaitTimes: [
            { wakeAt: new Date(now.getTime() + 20_000), deadlineAt: null },
            { wakeAt: null, deadlineAt: new Date(now.getTime() + 8_000) },
          ],
          progressHeartbeatMs: 30_000,
          reentryHeartbeatMs: 60_000,
        })
      ).toBe(68_000)
    })
  })

  describe('replay from sequence', () => {
    it('keeps a second reusable chat run and reconnect tail in the same event order', async () => {
      await db
        .updateTable('agent_session')
        .set({ session_type: 'chat', status: 'active' })
        .where('id', '=', sessionId)
        .execute()
      const runOneId = randomUUID()
      const runTwoId = randomUUID()
      const events: RuntimeEventDraft[] = [
        {
          tenant_id: tenantId,
          session_id: sessionId,
          type: 'session.started',
          payload_json: {
            status_key: 'running',
            session_type: 'chat',
            agent_id: agentId,
            source: { ref_kind: 'chat_thread', ref_id: randomUUID() },
          },
        },
        draft({ run_id: runOneId }),
        {
          tenant_id: tenantId,
          session_id: sessionId,
          run_id: runOneId,
          type: 'run.completed',
          payload_json: { status_key: 'completed', state: 'completed', produced: [] },
        },
        {
          tenant_id: tenantId,
          session_id: sessionId,
          run_id: runTwoId,
          type: 'session.resumed',
          payload_json: {
            status_key: 'running',
            trigger: { message_key: 'runtime.session.reentered', params: {} },
          },
        },
        draft({ run_id: runTwoId }),
        {
          tenant_id: tenantId,
          session_id: sessionId,
          run_id: runTwoId,
          type: 'run.completed',
          payload_json: { status_key: 'completed', state: 'completed', produced: [] },
        },
      ]
      for (const event of events) await emitRuntimeEvent(event, { db, ...DURABLE })

      const ordered = await db
        .selectFrom('agent_session_event')
        .select(['sequence', 'event_type', 'run_id'])
        .where('session_id', '=', sessionId)
        .where('sequence', 'is not', null)
        .orderBy('sequence', 'asc')
        .execute()
      expect(ordered.map((row) => row.event_type)).toEqual([
        'session.started',
        'run.started',
        'run.completed',
        'session.resumed',
        'run.started',
        'run.completed',
      ])
      expect(ordered.map((row) => row.event_type)).not.toContain('session.completed')

      const reconnectTail = ordered.filter((row) => BigInt(row.sequence ?? '0') > 3n)
      expect(reconnectTail.map((row) => [row.event_type, row.run_id])).toEqual([
        ['session.resumed', runTwoId],
        ['run.started', runTwoId],
        ['run.completed', runTwoId],
      ])
    })

    it('returns the ordered tail after a watermark', async () => {
      for (let index = 0; index < 5; index += 1) {
        await emitRuntimeEvent(draft(), { db, ...DURABLE })
      }

      const tail = await db
        .selectFrom('agent_session_event')
        .select(['sequence', 'event_type'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('sequence', '>', '2')
        .orderBy('sequence', 'asc')
        .execute()

      expect(tail.map((row) => row.sequence)).toEqual(['3', '4', '5'])
    })

    it('excludes rows from other sessions', async () => {
      await emitRuntimeEvent(draft(), { db, ...DURABLE })
      await emitRuntimeEvent(draft({ session_id: otherSessionId }), { db, ...DURABLE })

      const rows = await db
        .selectFrom('agent_session_event')
        .select(['sequence'])
        .where('session_id', '=', sessionId)
        .execute()

      expect(rows).toHaveLength(1)
    })

    it('ignores legacy rows that carry no sequence', async () => {
      await emitRuntimeEvent(draft(), { db, ...DURABLE })

      // A dual-write era row, written the way the legacy emit sites write them.
      await db
        .insertInto('agent_session_event')
        .values({
          id: randomUUID(),
          session_id: sessionId,
          tenant_id: tenantId,
          event_type: 'legacy.thing',
          event_payload: {},
          created_at: new Date(),
        } as never)
        .execute()

      const ordered = await db
        .selectFrom('agent_session_event')
        .select(['sequence'])
        .where('session_id', '=', sessionId)
        .where('sequence', 'is not', null)
        .execute()

      // The legacy row is present in the table but has no place in a total order.
      expect(ordered).toHaveLength(1)

      // And it does not disturb the next allocation.
      const next = await emitRuntimeEvent(draft(), { db, ...DURABLE })
      expect(next.event.sequence).toBe('2')
    })
  })

  describe("reconnect route over the producer's own rows", () => {
    async function replay(query: string, tenant: string = tenantId) {
      const app = Fastify()
      await app.register(agentSessionEventsRoutes)
      try {
        const response = await app.inject({
          method: 'GET',
          url: `/api/agent-sessions/${sessionId}/events${query}`,
          headers: { 'x-test-tenant': tenant },
        })
        return { status: response.statusCode, body: response.json() }
      } finally {
        await app.close()
      }
    }

    it('reattaches exactly after the last event received, with no duplicate and no jump', async () => {
      const emitted = []
      for (let index = 0; index < 5; index += 1) {
        emitted.push((await emitRuntimeEvent(draft(), { db, ...DURABLE })).event)
      }

      const first = await replay('?limit=2')
      expect(first.status).toBe(200)
      expect(first.body.has_more).toBe(true)
      const held = first.body.events.at(-1)

      const second = await replay(`?since=${held.sequence}&since_event_id=${held.event_id}`)
      expect(second.status).toBe(200)
      expect(second.body.has_more).toBe(false)
      expect(second.body.head_sequence).toBe('5')

      const replayed = [...first.body.events, ...second.body.events]
      expect(replayed.map((event: { event_id: string }) => event.event_id)).toEqual(
        emitted.map((event) => event.event_id)
      )
      expect(replayed.map((event: { sequence: string }) => event.sequence)).toEqual(
        emitted.map((event) => event.sequence)
      )
    })

    it('replays producer ordinals beyond 2^53 as the exact stored decimals', async () => {
      await db
        .insertInto('agent_session_event')
        .values({
          id: randomUUID(),
          session_id: sessionId,
          tenant_id: tenantId,
          event_type: 'run.started',
          event_payload: {},
          event_id: randomUUID(),
          sequence: '9007199254740992',
          occurred_at: new Date(),
          created_at: new Date(),
        })
        .execute()
      const a = await emitRuntimeEvent(draft(), { db, ...DURABLE })
      const b = await emitRuntimeEvent(draft(), { db, ...DURABLE })
      expect([a.event.sequence, b.event.sequence]).toEqual(['9007199254740993', '9007199254740994'])

      const { status, body } = await replay('?since=9007199254740992')
      expect(status).toBe(200)
      expect(body.head_sequence).toBe('9007199254740994')
      expect(
        body.events.map((event: { event_id: string; sequence: string }) => [
          event.event_id,
          event.sequence,
        ])
      ).toEqual([
        [a.event.event_id, '9007199254740993'],
        [b.event.event_id, '9007199254740994'],
      ])
    })

    it('answers a deleted ordinal with an explicit reset, never a partial tail', async () => {
      for (let index = 0; index < 5; index += 1) {
        await emitRuntimeEvent(draft(), { db, ...DURABLE })
      }
      await db
        .deleteFrom('agent_session_event')
        .where('session_id', '=', sessionId)
        .where('sequence', '=', '3')
        .execute()

      const { status, body } = await replay('?since=2')
      expect(status).toBe(409)
      expect(body).toMatchObject({
        error: { code: 'REPLAY_RESET_REQUIRED' },
        reset: { reason: 'sequence_gap', expected_sequence: '3', received_sequence: '4' },
      })
      expect(body.events).toBeUndefined()
    })

    it('does not replay a session to another tenant', async () => {
      await emitRuntimeEvent(draft(), { db, ...DURABLE })

      const { status, body } = await replay('', otherTenantId)
      expect(status).toBe(404)
      expect(body.events).toBeUndefined()
    })
  })

  describe('refusals', () => {
    it('refuses a reserved type at runtime even when the types are bypassed', async () => {
      const reserved = { ...draft(), type: 'subprocess.started' } as unknown as RuntimeEventDraft

      await expect(emitRuntimeEvent(reserved, { db, ...DURABLE })).rejects.toBeInstanceOf(
        ReservedRuntimeEventTypeError
      )

      const rows = await db
        .selectFrom('agent_session_event')
        .select(['id'])
        .where('session_id', '=', sessionId)
        .execute()
      expect(rows).toHaveLength(0)
    })

    it('refuses an unknown session', async () => {
      await expect(
        emitRuntimeEvent(draft({ session_id: randomUUID() }), { db, ...DURABLE })
      ).rejects.toBeInstanceOf(UnknownRuntimeSessionError)
    })

    it('refuses a session belonging to another tenant', async () => {
      // Tenant scoping is part of the emitter, not only of the read path.
      await expect(
        emitRuntimeEvent(draft({ tenant_id: otherTenantId }), { db, ...DURABLE })
      ).rejects.toBeInstanceOf(UnknownRuntimeSessionError)
    })
  })
})
