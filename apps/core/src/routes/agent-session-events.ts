import * as agentSessionRepository from '../db/repositories/agentSession'
import { protectProactiveRuntimeRoutes } from '../services/ProactivePrivacy'
/**
 * Reconnect read for the runtime event envelope (P08, spec C4).
 *
 * "Give me this session's events after sequence N, in order." This is how a client that lost its
 * stream catches up without replaying from zero, and it is the reason the emitter is persist-first:
 * because the row is committed before anyone is notified, a dropped socket costs nothing — whatever
 * the client missed is still here.
 *
 * ## Contract
 *
 * `GET /api/agent-sessions/:sessionId/events?since=<sequence>&since_event_id=<event id>&limit=<n>`
 *
 * Every sequence on this wire — `since`, `head_sequence`, each event's `sequence` — is a canonical
 * **decimal string**. The column is Postgres `bigint`; a JSON number rounds above 2^53, and a
 * rounded watermark silently skips or repeats events. Clients compare sequences as `BigInt`.
 *
 * 200 — the tail after `since`, **plus the session's high-water sequence from the same read**:
 * ```json
 * { "session_id": "...", "since": "12", "head_sequence": "17", "events": [ ...5 events... ],
 *   "has_more": false }
 * ```
 *
 * The head and the tail come from one `repeatable read` snapshot, so they agree by construction:
 *
 * - **caught up** — 200 with `events: []` and `head_sequence === since`. Nothing was missed; the
 *   client resumes waiting.
 * - **continuous tail** — the events are exactly `since + 1, since + 2, …` with no hole, and when
 *   `has_more` is false the last one *is* `head_sequence`. When `has_more` is true the client asks
 *   again from the last sequence it received.
 *
 * 409 `REPLAY_RESET_REQUIRED` — the server cannot prove the tail continues the client's cursor, so
 * it refuses to hand out a partial catch-up that would read as complete. The body names why:
 *
 * - `cursor_ahead_of_head` — `since` is beyond anything this session ever allocated. The cursor
 *   belongs to some other stream, or to one that was reset.
 * - `cursor_unknown` — `since_event_id` was sent and the event stored at `since` is not that event
 *   (or is gone). The client's last-seen event is not in this stream at that position, so resuming
 *   after it would splice two histories together.
 * - `sequence_gap` — an ordinal between `since` and the head is missing (retention, expiry or a
 *   deleted row). The events after the hole exist, but applying them would jump.
 *
 * The client's response to every reason is the same: drop its local tail, re-read the canonical
 * snapshot, and attach again from the high-water that snapshot carries. The reason is diagnostic,
 * not a branch point.
 *
 * An unknown session — or one belonging to another tenant, which is indistinguishable on purpose —
 * is **404**, never an empty 200. A client must be able to tell "nothing new" from "this session is
 * gone" without guessing, because the two demand opposite behaviour: keep polling, or stop.
 *
 * Rows written before the envelope existed — plus explicitly quarantined free-form diagnostic,
 * compaction, chat-materialization and cutover writers — carry a null `sequence` and are invisible
 * here. That is deliberate: this endpoint is authoritative only for the closed P08 lifecycle
 * vocabulary. A null-sequence row has no place in that total order; legacy rows stay readable
 * through the existing session-history paths until their writers meet the measured removal gate.
 */

import { FastifyInstance } from 'fastify'
import { z } from 'zod'

import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import {
  canonicalRuntimeEventSequence,
  isRuntimeEventType,
  parseRuntimeEventSequence,
  type RuntimeEventType,
} from '../ai-employees/canonical/runtime/runtimeEvents'
import { resolveAgentRuntimeSchemaReadiness } from '../ai-employees/canonical/runtime/schemaReadiness'

const DEFAULT_LIMIT = 200
const MAX_LIMIT = 500

const paramsSchema = z.object({
  sessionId: z.string().uuid(),
})

const querySchema = z.object({
  /**
   * Exclusive watermark, as a canonical decimal string. Omit or `0` to read from the beginning.
   * Parsed as `bigint`; never coerced through `number`, which would round it above 2^53.
   */
  since: z
    .string()
    .refine((value) => parseRuntimeEventSequence(value) !== null)
    .optional(),
  /**
   * The `event_id` the client holds at `since`. Optional; when sent, the server proves the cursor
   * names that exact event before continuing after it.
   */
  since_event_id: z.string().min(1).max(200).optional(),
  limit: z.coerce.number().int().min(1).max(MAX_LIMIT).optional(),
})

export type ReplayResetReason = 'cursor_ahead_of_head' | 'cursor_unknown' | 'sequence_gap'

interface RuntimeEventReadRow {
  event_id: string
  session_id: string
  tenant_id: string
  run_id: string | null
  step_id: string | null
  /** Canonical decimal string; see the module contract. */
  sequence: string
  expected_next_within_ms: number | null
  type: RuntimeEventType | string
  known_type: boolean
  occurred_at: string
  payload_json: unknown
}

export async function agentSessionEventsRoutes(fastify: FastifyInstance) {
  protectProactiveRuntimeRoutes(fastify)
  fastify.get(
    '/api/agent-sessions/:sessionId/events',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['agent-runtime'],
        description:
          "Replay a session's runtime events after a sequence watermark, with the current head sequence.",
      },
    },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({
          error: { code: 'UNAUTHORIZED', message: 'Tenant context is required' },
        })
      }

      const params = paramsSchema.safeParse(request.params)
      if (!params.success) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'sessionId must be a uuid' },
        })
      }

      const query = querySchema.safeParse(request.query)
      if (!query.success) {
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'Invalid since, since_event_id or limit' },
        })
      }

      const sessionId = params.data.sessionId
      const since = parseRuntimeEventSequence(query.data.since ?? '0') ?? 0n
      const sinceEventId = query.data.since_event_id ?? null
      if (sinceEventId !== null && since === 0n) {
        // Sequence 0 is "before the first event"; there is no event there to name.
        return reply.status(400).send({
          error: { code: 'VALIDATION_ERROR', message: 'since_event_id requires since > 0' },
        })
      }
      const limit = query.data.limit ?? DEFAULT_LIMIT
      const db = getDatabase()
      const schemaReadiness = await resolveAgentRuntimeSchemaReadiness({ db })
      if (!schemaReadiness.ready) {
        return reply.status(503).send({
          error: {
            code: 'AGENT_RUNTIME_SCHEMA_UNAVAILABLE',
            message: 'Agent runtime event replay is not available',
          },
          readiness: {
            activation_enabled: schemaReadiness.activationEnabled,
            schema_ready: schemaReadiness.schemaReady,
            reason: schemaReadiness.reason,
          },
        })
      }

      // One snapshot for the ownership check, the high-water, the cursor proof and the tail. Under
      // `repeatable read` an emit that commits between these statements is invisible to all of
      // them, so the head cannot run ahead of the tail (which would read as a gap) and the tail
      // cannot run ahead of the head (which would read as an event beyond the stream's end).
      const read = await db
        .transaction()
        .setIsolationLevel('repeatable read')
        .setAccessMode('read only')
        .execute(async (trx) => {
          // Ownership check, scoped by tenant. A session in another tenant is reported as absent
          // rather than forbidden, so this endpoint cannot be used to probe for session ids.
          const session = await agentSessionRepository.eventsReadSessionIdentity(agentSessionRepository.agentSessionScope(tenantId, trx), sessionId)
          if (!session) return null

          const headRow = await trx
            .selectFrom('agent_session_event')
            .select(({ fn }) => [fn.max('sequence').as('head_sequence')])
            .where('tenant_id', '=', tenantId)
            .where('session_id', '=', sessionId)
            .executeTakeFirst()

          const cursorRow =
            sinceEventId === null
              ? undefined
              : await trx
                  .selectFrom('agent_session_event')
                  .select(['event_id'])
                  .where('tenant_id', '=', tenantId)
                  .where('session_id', '=', sessionId)
                  .where('sequence', '=', since.toString())
                  .executeTakeFirst()

          // `limit + 1` so has_more is measured rather than guessed from a full page.
          const rows = await trx
            .selectFrom('agent_session_event')
            .select([
              'event_id',
              'session_id',
              'tenant_id',
              'run_id',
              'step_id',
              'sequence',
              'expected_next_within_ms',
              'event_type',
              'event_payload',
              'occurred_at',
              'created_at',
            ])
            .where('tenant_id', '=', tenantId)
            .where('session_id', '=', sessionId)
            .where('sequence', 'is not', null)
            .where('sequence', '>', since.toString())
            .orderBy('sequence', 'asc')
            .limit(limit + 1)
            .execute()

          return { headRow, cursorRow, rows }
        })

      if (!read) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Agent session not found' },
        })
      }

      const rawHead = read.headRow?.head_sequence
      const head = rawHead == null ? 0n : BigInt(canonicalRuntimeEventSequence(String(rawHead)))
      const page = read.rows.slice(0, limit)
      const hasMore = read.rows.length > limit

      const resetRequired = (reason: ReplayResetReason, detail: Record<string, string | null>) =>
        reply.status(409).send({
          error: {
            code: 'REPLAY_RESET_REQUIRED',
            message: 'The event cursor cannot be continued; re-read the snapshot and reattach',
          },
          reset: {
            reason,
            session_id: sessionId,
            since: since.toString(),
            head_sequence: head.toString(),
            ...detail,
          },
        })

      if (since > head) {
        return resetRequired('cursor_ahead_of_head', {})
      }
      if (sinceEventId !== null && read.cursorRow?.event_id !== sinceEventId) {
        return resetRequired('cursor_unknown', {
          since_event_id: sinceEventId,
          stored_event_id: read.cursorRow?.event_id ?? null,
        })
      }

      // Continuity is proven, not assumed: the allocator is dense (max + 1 under the session row
      // lock), so every ordinal from since + 1 up to the head must be present. A hole means rows
      // were removed after the client's cursor, and skipping over it would be a silent gap.
      const events: RuntimeEventReadRow[] = []
      let expected = since + 1n
      for (const row of page) {
        const sequence = canonicalRuntimeEventSequence(String(row.sequence))
        if (BigInt(sequence) !== expected) {
          return resetRequired('sequence_gap', {
            expected_sequence: expected.toString(),
            received_sequence: sequence,
          })
        }
        expected += 1n
        events.push({
          event_id: row.event_id ?? row.session_id,
          session_id: row.session_id,
          tenant_id: row.tenant_id,
          run_id: row.run_id,
          step_id: row.step_id,
          sequence,
          expected_next_within_ms: row.expected_next_within_ms,
          type: row.event_type,
          // `known_type` tells the client whether this value is in the frozen union it was
          // compiled against. A row from a newer server carries a type this reader does not know;
          // saying so explicitly is better than dropping the event or letting the client fail a
          // lookup.
          known_type: isRuntimeEventType(row.event_type),
          occurred_at: (row.occurred_at ?? row.created_at).toISOString(),
          payload_json: row.event_payload ?? {},
        })
      }
      // A complete (not has_more) tail must end at the head; anything short of it is a hole at the
      // end of the range, which is still a gap.
      if (!hasMore && expected - 1n !== head) {
        return resetRequired('sequence_gap', {
          expected_sequence: expected.toString(),
          received_sequence: null,
        })
      }

      return reply.send({
        session_id: sessionId,
        since: since.toString(),
        head_sequence: head.toString(),
        events,
        has_more: hasMore,
      })
    }
  )
}
