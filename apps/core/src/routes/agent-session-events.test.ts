/**
 * Reconnect-read contract (P08, AR11-REPLAY).
 *
 * The database is faked here on purpose: what this suite is about is the *contract* the frontend
 * codes against — 404 versus empty-200, the head sequence travelling with the tail, decimal-string
 * sequences, explicit reset instead of a silent gap, tenant scoping, pagination — and those are
 * decisions this route makes, not decisions Postgres makes. The fake honours the two filters the
 * route relies on (`sequence >` and `sequence =`) and the limit, so a reattach can be exercised as
 * two real requests against one stored stream. The SQL-level ordering guarantees are proven against
 * a real database in `ai-employees/canonical/runtime/emitRuntimeEvent.integration.test.ts`.
 */

import Fastify from 'fastify'
import type { FastifyReply, FastifyRequest } from 'fastify'
import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '33333333-3333-4333-8333-333333333333'
const SESSION_ID = '22222222-2222-4222-8222-222222222222'

/** 2^53 + 1: the first integer a JavaScript `number` cannot represent. */
const BEYOND_SAFE = '9007199254740993'

const dbState = vi.hoisted(() => ({
  /** Rows the session lookup finds. Empty means "unknown session". */
  session: [] as { id: string }[],
  /**
   * Value the max(sequence) query reports. `undefined` derives it from `events`, which is what a
   * consistent read produces; an explicit value models an inconsistent or pruned store.
   */
  head: undefined as string | null | undefined,
  /** The session's stored event rows, in sequence order. */
  events: [] as Record<string, unknown>[],
  /** Every `.where(...)` triple the route issued, so scoping can be asserted. */
  whereCalls: [] as unknown[][],
  lastLimit: null as number | null,
  selectCalls: 0,
  /** Tables queried outside the read transaction. The route must not issue any. */
  selectsOutsideTransaction: [] as string[],
  transaction: null as { isolation: string | null; access: string | null } | null,
  readiness: {
    activationEnabled: true,
    schemaReady: true,
    ready: true,
    reason: 'ready',
    missingRequirements: [],
  } as {
    activationEnabled: boolean
    schemaReady: boolean
    ready: boolean
    reason: string
    missingRequirements: string[]
  },
}))

vi.mock('../config/database', () => {
  /** Chainable stand-in: builder methods return the chain, terminals answer from `dbState`. */
  function builder(table: string) {
    const filters: unknown[][] = []
    let limit: number | null = null
    let selectsHead = false
    const chain: Record<string, unknown> = {}
    for (const method of ['selectAll', 'orderBy', 'distinctOn']) {
      chain[method] = () => chain
    }
    chain.select = (selection: unknown) => {
      if (typeof selection === 'function') selectsHead = true
      return chain
    }
    chain.where = (...args: unknown[]) => {
      dbState.whereCalls.push(args)
      filters.push(args)
      return chain
    }
    chain.limit = (value: number) => {
      dbState.lastLimit = value
      limit = value
      return chain
    }
    const matchingEvents = () => {
      let rows = dbState.events
      for (const [column, operator, value] of filters) {
        if (column !== 'sequence' || typeof value !== 'string') continue
        if (operator === '>')
          rows = rows.filter((row) => BigInt(String(row.sequence)) > BigInt(value))
        if (operator === '=') rows = rows.filter((row) => String(row.sequence) === value)
      }
      return limit === null ? rows : rows.slice(0, limit)
    }
    const head = () => {
      if (dbState.head !== undefined) return dbState.head
      const last = dbState.events.at(-1)
      return last ? String(last.sequence) : null
    }
    chain.execute = async () => (table === 'agent_session' ? dbState.session : matchingEvents())
    chain.executeTakeFirst = async () => {
      if (table === 'agent_session') return dbState.session[0]
      if (selectsHead) return { head_sequence: head() }
      return matchingEvents()[0]
    }
    return chain
  }

  function database(inTransaction: boolean): Record<string, unknown> {
    return {
      selectFrom: (table: string) => {
        dbState.selectCalls += 1
        if (!inTransaction) dbState.selectsOutsideTransaction.push(table)
        return builder(table)
      },
      transaction: () => {
        const state = { isolation: null as string | null, access: null as string | null }
        const tx = {
          setIsolationLevel: (level: string) => {
            state.isolation = level
            return tx
          },
          setAccessMode: (mode: string) => {
            state.access = mode
            return tx
          },
          execute: async (callback: (trx: unknown) => Promise<unknown>) => {
            dbState.transaction = state
            return callback(database(true))
          },
        }
        return tx
      },
    }
  }

  return { getDatabase: () => database(false) }
})

vi.mock('../ai-employees/canonical/runtime/schemaReadiness', () => ({
  resolveAgentRuntimeSchemaReadiness: async () => dbState.readiness,
}))

vi.mock('../middleware/auth', () => ({
  // Only the transport half is faked; the route's own tenant handling stays real. Importing the
  // actual middleware would eagerly validate production env before the fake database is installed.
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    const tenant = request.headers['x-test-tenant']
    if (typeof tenant !== 'string') {
      return reply.status(401).send({ error: 'Unauthorized' })
    }
    request.tenantId = tenant
    request.user = { id: 'user-1', email: 'agent@example.invalid', tenant_id: tenant }
  },
}))

import { agentSessionEventsRoutes } from './agent-session-events'

async function buildApp() {
  const app = Fastify()
  await app.register(agentSessionEventsRoutes)
  return app
}

function eventRow(sequence: number | string, overrides: Record<string, unknown> = {}) {
  return {
    event_id: `event-${sequence}`,
    session_id: SESSION_ID,
    tenant_id: TENANT_ID,
    run_id: null,
    step_id: null,
    sequence: String(sequence),
    expected_next_within_ms: 45_000,
    event_type: 'run.started',
    event_payload: { status_key: 'running', run_index: String(sequence) },
    occurred_at: new Date('2026-08-14T10:00:00.000Z'),
    created_at: new Date('2026-08-14T10:00:00.000Z'),
    ...overrides,
  }
}

function stream(...sequences: (number | string)[]) {
  return sequences.map((sequence) => eventRow(sequence))
}

async function get(url: string, tenant: string | null = TENANT_ID) {
  const app = await buildApp()
  const response = await app.inject({
    method: 'GET',
    url,
    headers: tenant ? { 'x-test-tenant': tenant } : {},
  })
  await app.close()
  return response
}

const eventsUrl = `/api/agent-sessions/${SESSION_ID}/events`

describe('GET /api/agent-sessions/:sessionId/events', () => {
  beforeEach(() => {
    dbState.session = [{ id: SESSION_ID }]
    dbState.head = undefined
    dbState.events = []
    dbState.whereCalls = []
    dbState.lastLimit = null
    dbState.selectCalls = 0
    dbState.selectsOutsideTransaction = []
    dbState.transaction = null
    dbState.readiness = {
      activationEnabled: true,
      schemaReady: true,
      ready: true,
      reason: 'ready',
      missingRequirements: [],
    }
  })

  describe('authentication and scoping', () => {
    it('rejects an unauthenticated request', async () => {
      const response = await get(eventsUrl, null)
      expect(response.statusCode).toBe(401)
    })

    it('scopes every query by the caller tenant and the requested session', async () => {
      dbState.events = stream(1, 2, 3)
      await get(`${eventsUrl}?since=2&since_event_id=event-2`)

      const tenantScopes = dbState.whereCalls.filter(
        (call) => call[0] === 'tenant_id' && call[2] === TENANT_ID
      )
      // Session lookup, head query, cursor proof and tail query each scope by tenant.
      expect(tenantScopes).toHaveLength(4)
      const sessionScopes = dbState.whereCalls.filter(
        (call) => (call[0] === 'session_id' || call[0] === 'id') && call[2] === SESSION_ID
      )
      expect(sessionScopes).toHaveLength(4)
    })

    it("reports another tenant's session as absent rather than forbidden", async () => {
      // The lookup is tenant-scoped, so a foreign session simply is not found. Answering 403 would
      // confirm the id exists and turn this endpoint into a session-id oracle.
      dbState.session = []
      dbState.events = stream(1, 2)
      const response = await get(eventsUrl, OTHER_TENANT_ID)

      expect(response.statusCode).toBe(404)
      expect(response.json().error.code).toBe('NOT_FOUND')
      expect(response.json().events).toBeUndefined()
      // Refused before any event row is read: the foreign stream is not even measured.
      expect(dbState.selectCalls).toBe(1)
    })

    it('refuses a cursor from another session instead of continuing after it', async () => {
      // A client that swapped sessions (or tenants) still holds the old stream's last event. Its
      // sequence may well exist here; its identity does not, and splicing would mix histories.
      dbState.events = stream(1, 2, 3)
      const response = await get(`${eventsUrl}?since=2&since_event_id=other-session-event-2`)

      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({
        error: { code: 'REPLAY_RESET_REQUIRED' },
        reset: {
          reason: 'cursor_unknown',
          session_id: SESSION_ID,
          since: '2',
          head_sequence: '3',
          since_event_id: 'other-session-event-2',
          stored_event_id: 'event-2',
        },
      })
    })
  })

  describe('one consistent read', () => {
    it('reads session, head and tail inside one repeatable-read, read-only transaction', async () => {
      dbState.events = stream(1, 2)
      const response = await get(eventsUrl)

      expect(response.statusCode).toBe(200)
      expect(dbState.transaction).toEqual({ isolation: 'repeatable read', access: 'read only' })
      expect(dbState.selectsOutsideTransaction).toEqual([])
    })
  })

  describe('unknown session versus no new events', () => {
    it.each([
      {
        activationEnabled: false,
        schemaReady: false,
        reason: 'activation_disabled',
      },
      {
        activationEnabled: true,
        schemaReady: false,
        reason: 'schema_incomplete',
      },
    ])('returns 503 and performs no P08 replay query when readiness is $reason', async (state) => {
      dbState.readiness = { ...state, ready: false, missingRequirements: [] }

      const response = await get(eventsUrl)

      expect(response.statusCode).toBe(503)
      expect(response.json()).toMatchObject({
        error: { code: 'AGENT_RUNTIME_SCHEMA_UNAVAILABLE' },
        readiness: {
          activation_enabled: state.activationEnabled,
          schema_ready: false,
          reason: state.reason,
        },
      })
      expect(dbState.selectCalls).toBe(0)
    })

    it('answers 404 for an unknown session', async () => {
      dbState.session = []
      const response = await get(eventsUrl)

      expect(response.statusCode).toBe(404)
      expect(response.json().error.code).toBe('NOT_FOUND')
    })

    it('answers 200 with an empty tail and a head when there is nothing new', async () => {
      dbState.events = stream(5, 6, 7)

      const response = await get(`${eventsUrl}?since=7`)
      const body = response.json()

      // The distinction the design session asked for: "caught up" is a success with a head that
      // equals the watermark, and it must not look like "session gone".
      expect(response.statusCode).toBe(200)
      expect(body.events).toEqual([])
      expect(body.head_sequence).toBe('7')
      expect(body.since).toBe('7')
      expect(body.has_more).toBe(false)
    })

    it('reports head 0 for a session that has never emitted', async () => {
      const response = await get(eventsUrl)

      expect(response.statusCode).toBe(200)
      expect(response.json().head_sequence).toBe('0')
      expect(response.json().events).toEqual([])
    })
  })

  describe('the tail', () => {
    it('returns events with the head sequence alongside', async () => {
      dbState.events = stream(1, 2, 3)

      const response = await get(`${eventsUrl}?since=1`)
      const body = response.json()

      expect(response.statusCode).toBe(200)
      expect(body.head_sequence).toBe('3')
      expect(body.events.map((event: { sequence: string }) => event.sequence)).toEqual(['2', '3'])
    })

    it('carries every sequence as an exact decimal string, beyond 2^53 too', async () => {
      // Replaces "coerces the bigint sequence to a number", which asserted the defect: through
      // `Number`, 9007199254740993 and 9007199254740992 are the same value, so the watermark
      // below would point at an event the client already has and the next one would repeat.
      dbState.events = stream('9007199254740992', BEYOND_SAFE, '9007199254740994')

      const response = await get(`${eventsUrl}?since=9007199254740992`)
      const body = response.json()

      expect(response.statusCode).toBe(200)
      expect(body.since).toBe('9007199254740992')
      expect(body.head_sequence).toBe('9007199254740994')
      expect(body.events.map((event: { sequence: string }) => event.sequence)).toEqual([
        BEYOND_SAFE,
        '9007199254740994',
      ])
      expect(typeof body.events[0].sequence).toBe('string')
      expect(typeof body.head_sequence).toBe('string')
      // The watermark reaches SQL as the exact decimal, not a rounded neighbour.
      const sequenceFilter = dbState.whereCalls.find(
        (call) => call[0] === 'sequence' && call[1] === '>'
      )
      expect(sequenceFilter?.[2]).toBe('9007199254740992')
    })

    it('accepts the largest bigint as a watermark', async () => {
      dbState.events = stream('9223372036854775807')
      const response = await get(`${eventsUrl}?since=9223372036854775807`)

      expect(response.statusCode).toBe(200)
      expect(response.json()).toMatchObject({ head_sequence: '9223372036854775807', events: [] })
    })

    it('returns the Core-owned expected-next cadence without accepting a client override', async () => {
      dbState.events = [eventRow(1, { expected_next_within_ms: 12_345 })]

      const body = await get(eventsUrl).then((response) => response.json())
      expect(body.events[0].expected_next_within_ms).toBe(12_345)
    })

    it('applies the since watermark exclusively', async () => {
      dbState.events = stream(1, 2, 3)
      const body = await get(`${eventsUrl}?since=2`).then((response) => response.json())

      const sequenceFilter = dbState.whereCalls.find(
        (call) => call[0] === 'sequence' && call[1] === '>'
      )
      expect(sequenceFilter?.[2]).toBe('2')
      expect(body.events.map((event: { sequence: string }) => event.sequence)).toEqual(['3'])
    })

    it('excludes legacy rows that carry no sequence', async () => {
      await get(eventsUrl)

      const notNullFilter = dbState.whereCalls.find(
        (call) => call[0] === 'sequence' && call[1] === 'is not'
      )
      expect(notNullFilter).toBeDefined()
      expect(notNullFilter?.[2]).toBeNull()
    })

    it('marks the payload type as known when it is in the frozen union', async () => {
      dbState.events = stream(1)

      const body = await get(eventsUrl).then((response) => response.json())
      expect(body.events[0].type).toBe('run.started')
      expect(body.events[0].known_type).toBe(true)
    })

    it('returns an unknown type rather than dropping the event', async () => {
      dbState.events = [eventRow(1, { event_type: 'run.teleported' })]

      const body = await get(eventsUrl).then((response) => response.json())

      // A newer server can emit a type this reader was not compiled against. Saying so beats
      // silently swallowing an event the client may well be waiting for.
      expect(body.events[0].type).toBe('run.teleported')
      expect(body.events[0].known_type).toBe(false)
    })

    it('falls back to created_at when a row predates occurred_at', async () => {
      dbState.events = [eventRow(1, { occurred_at: null })]

      const body = await get(eventsUrl).then((response) => response.json())
      expect(body.events[0].occurred_at).toBe('2026-08-14T10:00:00.000Z')
    })
  })

  describe('reattach', () => {
    it('continues exactly after the cursor: no event twice, none skipped', async () => {
      dbState.events = stream(1, 2, 3, 4, 5)

      const first = await get(`${eventsUrl}?limit=2`).then((response) => response.json())
      expect(first.events.map((event: { sequence: string }) => event.sequence)).toEqual(['1', '2'])
      expect(first.has_more).toBe(true)

      // The client disconnects holding event-2, and reattaches naming it.
      const last = first.events.at(-1)
      const second = await get(
        `${eventsUrl}?since=${last.sequence}&since_event_id=${last.event_id}`
      )
      const body = second.json()

      expect(second.statusCode).toBe(200)
      expect(body.events.map((event: { sequence: string }) => event.sequence)).toEqual([
        '3',
        '4',
        '5',
      ])
      expect(body.has_more).toBe(false)
      expect(body.events.at(-1).sequence).toBe(body.head_sequence)

      const replayed = [...first.events, ...body.events].map(
        (event: { event_id: string }) => event.event_id
      )
      expect(new Set(replayed).size).toBe(replayed.length)
      expect(replayed).toEqual(['event-1', 'event-2', 'event-3', 'event-4', 'event-5'])
    })

    it('repeats the same answer for the same cursor', async () => {
      dbState.events = stream(1, 2, 3)

      const once = await get(`${eventsUrl}?since=1&since_event_id=event-1`)
      const twice = await get(`${eventsUrl}?since=1&since_event_id=event-1`)

      expect(twice.json()).toEqual(once.json())
    })
  })

  describe('no silent gap', () => {
    it('requires a reset when the cursor is beyond the head', async () => {
      dbState.events = stream(1, 2, 3)
      const response = await get(`${eventsUrl}?since=7`)

      expect(response.statusCode).toBe(409)
      expect(response.json()).toMatchObject({
        error: { code: 'REPLAY_RESET_REQUIRED' },
        reset: { reason: 'cursor_ahead_of_head', since: '7', head_sequence: '3' },
      })
      // Not an empty 200: a client must never read this as "caught up".
      expect(response.json().events).toBeUndefined()
    })

    it('requires a reset when events after the cursor were removed (retention/expiry)', async () => {
      // Events 3 and 4 are gone; 5 and 6 remain. Returning [5, 6] would be a partial catch-up
      // that reads as complete.
      dbState.events = stream(1, 2, 5, 6)
      const response = await get(`${eventsUrl}?since=2`)

      expect(response.statusCode).toBe(409)
      expect(response.json().reset).toMatchObject({
        reason: 'sequence_gap',
        since: '2',
        head_sequence: '6',
        expected_sequence: '3',
        received_sequence: '5',
      })
      expect(response.json().events).toBeUndefined()
    })

    it('requires a reset for a hole in the middle of the tail', async () => {
      dbState.events = stream(1, 2, 4)
      const response = await get(eventsUrl)

      expect(response.statusCode).toBe(409)
      expect(response.json().reset).toMatchObject({
        reason: 'sequence_gap',
        expected_sequence: '3',
        received_sequence: '4',
      })
    })

    it('requires a reset when a complete tail stops short of the head', async () => {
      dbState.events = stream(1, 2)
      dbState.head = '4'
      const response = await get(eventsUrl)

      expect(response.statusCode).toBe(409)
      expect(response.json().reset).toMatchObject({
        reason: 'sequence_gap',
        head_sequence: '4',
        expected_sequence: '3',
        received_sequence: null,
      })
    })

    it('requires a reset when the cursor event is no longer stored', async () => {
      dbState.events = stream(3, 4)
      dbState.head = '4'
      const response = await get(`${eventsUrl}?since=2&since_event_id=event-2`)

      expect(response.statusCode).toBe(409)
      expect(response.json().reset).toMatchObject({
        reason: 'cursor_unknown',
        since_event_id: 'event-2',
        stored_event_id: null,
      })
    })
  })

  describe('pagination', () => {
    it('measures has_more by over-fetching one row', async () => {
      dbState.events = Array.from({ length: 400 }, (_, index) => eventRow(index + 1))

      const body = await get(eventsUrl).then((response) => response.json())

      expect(dbState.lastLimit).toBe(201)
      expect(body.events).toHaveLength(200)
      expect(body.has_more).toBe(true)
      expect(body.head_sequence).toBe('400')
    })

    it('honours an explicit limit', async () => {
      dbState.events = stream(1, 2)

      const body = await get(`${eventsUrl}?limit=2`).then((response) => response.json())

      expect(dbState.lastLimit).toBe(3)
      expect(body.events).toHaveLength(2)
      expect(body.has_more).toBe(false)
    })
  })

  describe('validation', () => {
    it('rejects a non-uuid session id', async () => {
      const response = await get('/api/agent-sessions/not-a-uuid/events')
      expect(response.statusCode).toBe(400)
      expect(response.json().error.code).toBe('VALIDATION_ERROR')
    })

    it.each(['-1', '1e3', '007', '1.5', ' 7', '0x10', '', '9223372036854775808'])(
      'rejects the non-canonical or out-of-range since %j instead of coercing it',
      async (since) => {
        const response = await get(`${eventsUrl}?since=${encodeURIComponent(since)}`)
        expect(response.statusCode).toBe(400)
        expect(response.json().error.code).toBe('VALIDATION_ERROR')
        expect(dbState.selectCalls).toBe(0)
      }
    )

    it('rejects since_event_id without a positive since', async () => {
      const response = await get(`${eventsUrl}?since_event_id=event-1`)
      expect(response.statusCode).toBe(400)
    })

    it('rejects a limit above the ceiling', async () => {
      const response = await get(`${eventsUrl}?limit=5000`)
      expect(response.statusCode).toBe(400)
    })
  })
})
