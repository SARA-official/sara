import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * / #447 — `INVALID_EXECUTION_CONTEXT`: "The Tool Broker session is unavailable".
 *
 * Measured on the live DB, superuser: 16 runs carry this code across all 297 `tool_broker_run`
 * rows, all tenants, all time. Every one of them has a session row that EXISTS, has NOT expired,
 * and was already terminalized 3.4–63.3 s before the run that then failed. So the class is a
 * wrong-state row — not a missing row, not a TTL, not a credential binding, not a race.
 *
 * But those 16 runs are TWO populations with two different causes, and the tests below are
 * split to match. Treating them as one is what a "16 of 16" fixture would encode:
 *
 * ── Subset A — unlinked / `failed`: 11 runs, 5 sessions ────────────────────────────────────
 *   1. The chat runtime opens ONE turn-scoped `tool_broker_session` and hands its id to every
 *      Broker tool call in the turn (`runtime.toolBrokerSessionId`). Nothing ever clears it.
 *   2. A read that fails BEFORE a `tool_broker_run` row exists — `AMBIGUOUS_CONNECTOR` on all
 *      5 sessions, raised while resolving the pinned target — reaches
 *      `releaseUnlinkedSemanticReadSession`, which sees `last_broker_run_id IS NULL` and closes
 *      the session as `failed`. It assumed it owned a session it merely borrowed.
 *   3. `failed` is absorbing, so every later read in the turn hits `markBrokerRunActive`'s
 *      `... WHERE status IN ('active','idle','compacted')`, matches zero rows, and is reported
 *      as INVALID_EXECUTION_CONTEXT with `retryable: true` — the model retries into a state
 *      that can never become linkable. In the #517 transcript that is steps 2, 3 and 5.
 *   This is the subset the OWNERSHIP arm of the fix addresses.
 *
 * ── Subset B — linked / `cancelled`: 5 runs, 2 sessions (both 2026-07-27) ──────────────────
 *   These sessions have `last_broker_run_id` SET, and `releaseUnlinkedSemanticReadSession`
 *   returns early on exactly that condition and only ever writes `'failed'` — so it CANNOT be
 *   their cause. Their terminal event is `session.cancelled {"reason":"connected_search_cancel"}`:
 *   `toolBrokerRunTools.ts` cancels one background run and unconditionally closes the whole
 *   turn-scoped session with it, while the turn is still live and still reading.
 *   The ownership arm does nothing here. Only the LIVENESS arm recovers the turn, and it
 *   recovers it without fixing the cause — filed separately, not closed by this change.
 *
 * Why "one shared session per turn" and not "a capability-scoped fault": both subset-B sessions
 * fail TWO DIFFERENT providers within one session (dolibarr and pipedrive). No fault scoped to
 * a capability, connection, or adapter produces that.
 */

const closeSession = vi.hoisted(() => vi.fn())
const startOrReuse = vi.hoisted(() => vi.fn())
const brokerRead = vi.hoisted(() => vi.fn())
const connectorReadiness = vi.hoisted(() => vi.fn())
const harnessReadiness = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/ToolBrokerSessionService', async () => {
  const actual = await vi.importActual<any>('../../../../toolbroker/ToolBrokerSessionService')
  return {
    ...actual,
    ToolBrokerSessionService: class {
      close = closeSession
      startOrReuse = startOrReuse
    },
  }
})

vi.mock('../../../../toolbroker/ToolBrokerService', () => ({
  ToolBrokerService: class {
    read = brokerRead
  },
}))

vi.mock('../../../../toolbroker/runtime', () => ({
  getToolBrokerConnectorReadiness: connectorReadiness,
  getToolBrokerHarnessReadiness: harnessReadiness,
}))

import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import {
  createToolBrokerSessionTurnFinalizer,
  isCanonicalToolBrokerPreExecutionFailure,
} from '../../runtime/loop'
import { executeCanonicalAgentToolBrokerTool } from './toolBrokerTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const TURN_SESSION_ID = '445c5f3e-0000-4000-8000-000000000001'

/** Minimal chainable Kysely stand-in returning one canned row per table. */
function fakeDb(rows: Record<string, unknown>) {
  const builder = (table: string): any => {
    const chain: any = {
      selectAll: () => chain,
      select: () => chain,
      where: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      executeTakeFirst: async () => rows[table] ?? undefined,
      execute: async () => (rows[table] ? [rows[table]] : []),
    }
    return chain
  }
  return { selectFrom: (table: string) => builder(table) }
}

function readContext(db: unknown) {
  const data = {
    provider: 'moco',
    entity: 'invoice',
    mode: 'latest_n',
    count: 5,
  }
  return {
    input: {
      tenantId,
      agentId: 'agent-1',
      userId: 'user-1',
      toolName: 'connected_system_read',
      payload: data,
      runtime: {
        sessionId: 'agent-session-1',
        runId: 'agent-run-1',
        chatThreadId: 'thread-1',
        chatTurnId: 'turn-1',
        sourceMessageId: 'message-1',
        toolBrokerSessionId: TURN_SESSION_ID,
      },
    },
    db,
    parsed: { data },
  } as any
}

describe('Tool Broker turn-scoped session lifecycle', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  beforeEach(() => {
    vi.clearAllMocks()
    connectorReadiness.mockResolvedValue({ ready: true, feature_enabled: true })
    harnessReadiness.mockResolvedValue({ ready: true })
    startOrReuse.mockResolvedValue({ session: { id: 'freshly-provisioned-session' } })
    brokerRead.mockRejectedValue(
      new ToolBrokerError({
        code: 'AMBIGUOUS_CONNECTOR',
        message: 'More than one connected provider can satisfy this semantic read.',
        retryable: false,
      })
    )
  })

  /**
   * Subset A — 11 of 16 runs, 5 of 7 sessions. Real shape: `status='failed'`,
   * `last_broker_run_id IS NULL`, terminal event
   * `session.failed {"error_code":"AMBIGUOUS_CONNECTOR"}`.
   */
  describe('subset A — unlinked/failed (11 of 16 runs, 5 of 7 sessions)', () => {
    const unlinkedFailedSession = { status: 'active', last_broker_run_id: null }

    it('does not terminalize the turn`s shared session when a read fails before any run row exists', () => {
      // The exact step-1 failure from the #517 transcript, in the state the session is in at
      // that moment: still `active`, no run row yet, and owned by the chat runtime.
      const db = fakeDb({ tool_broker_session: unlinkedFailedSession })

      return executeCanonicalAgentToolBrokerTool(readContext(db)).then((result) => {
        expect(result).toContain('AMBIGUOUS_CONNECTOR')
        // Pre-fix this closes TURN_SESSION_ID as `failed`, which is what makes every remaining
        // read in the turn fail with INVALID_EXECUTION_CONTEXT.
        expect(closeSession).not.toHaveBeenCalled()
      })
    })

    it('keeps the borrowed session active when admission reports TOOL_DISABLED', async () => {
      connectorReadiness.mockResolvedValue({ ready: false, feature_enabled: false })
      brokerRead.mockRejectedValue(
        new ToolBrokerError({
          code: 'TOOL_DISABLED',
          message: 'The semantic read is disabled for this connector.',
          retryable: false,
        })
      )
      const db = fakeDb({ tool_broker_session: unlinkedFailedSession })

      const result = await executeCanonicalAgentToolBrokerTool(readContext(db))

      expect(result).toContain('TOOL_DISABLED')
      expect(closeSession).not.toHaveBeenCalled()
    })

    it('still closes a session this call provisioned itself and never linked to a run', async () => {
      // Non-regression arm. No runtime session id: this tool call owns what it starts, so the
      // cleanup must still run or an unlinked session lingers until it expires.
      const db = fakeDb({ tool_broker_session: unlinkedFailedSession })
      const ctx = readContext(db)
      ctx.input.runtime.toolBrokerSessionId = null

      await executeCanonicalAgentToolBrokerTool(ctx)

      expect(startOrReuse).toHaveBeenCalledTimes(1)
      expect(closeSession).toHaveBeenCalledTimes(1)
      expect(closeSession.mock.calls[0]![0]).toMatchObject({
        sessionId: 'freshly-provisioned-session',
        status: 'failed',
      })
    })

    it('recovers the rest of the turn once the session has been terminalized as failed', async () => {
      // The 2nd and 3rd reads of a subset-A turn. Pre-fix the dead id is handed straight back
      // and every one of them is INVALID_EXECUTION_CONTEXT.
      const db = fakeDb({
        tool_broker_session: { status: 'failed', last_broker_run_id: null },
      })
      brokerRead.mockResolvedValue({ suggested_sources: [], records: [] })

      await executeCanonicalAgentToolBrokerTool(readContext(db))

      expect(startOrReuse).toHaveBeenCalledTimes(1)
      expect(brokerRead.mock.calls[0]![0]).toMatchObject({
        toolBrokerSessionId: 'freshly-provisioned-session',
      })
    })
  })

  /**
   * Subset B — 5 of 16 runs, 2 of 7 sessions, both 2026-07-27. Real shape: `status='cancelled'`
   * and `last_broker_run_id` **SET**, terminal event
   * `session.cancelled {"reason":"connected_search_cancel"}`.
   *
   * The fixture carries the set `last_broker_run_id` deliberately. With it null these cases
   * would silently become subset-A cases and would credit the ownership arm for a population it
   * does not touch.
   */
  describe('subset B — linked/cancelled by connected_search_cancel (5 of 16 runs, 2 of 7 sessions)', () => {
    const linkedCancelledSession = {
      status: 'cancelled',
      last_broker_run_id: 'ae3a5e4c-e707-453f-abb3-9971ef283ea6',
    }

    it('is not caused by the ownership defect: the release helper never reaches this session', async () => {
      // Discriminates the two subsets. `releaseUnlinkedSemanticReadSession` returns early when
      // `last_broker_run_id` is set and only ever writes `failed`, so it is not what cancelled
      // these — true before this change and after it. The ownership arm cannot be credited here.
      const db = fakeDb({ tool_broker_session: linkedCancelledSession })

      const result = await executeCanonicalAgentToolBrokerTool(readContext(db))

      expect(result).toContain('AMBIGUOUS_CONNECTOR')
      expect(closeSession).not.toHaveBeenCalled()
    })

    it('recovers the turn from a cancel it did not cause, without fixing the cancel', async () => {
      // What the liveness arm actually buys for subset B: the next read stops being handed a
      // dead id. `connected_search_cancel` still closes the whole turn-scoped session when it
      // cancels one run — that cause is untouched here and is filed on its own.
      const db = fakeDb({ tool_broker_session: linkedCancelledSession })
      brokerRead.mockResolvedValue({ suggested_sources: [], records: [] })

      const result = await executeCanonicalAgentToolBrokerTool(readContext(db))

      expect(startOrReuse).toHaveBeenCalledTimes(1)
      expect(brokerRead).toHaveBeenCalledTimes(1)
      expect(brokerRead.mock.calls[0]![0]).toMatchObject({
        toolBrokerSessionId: 'freshly-provisioned-session',
      })
      expect(result).toContain('freshly-provisioned-session')
    })

    it('recovers a second, different provider in the same turn', async () => {
      // Both subset-B sessions fail two different providers (dolibarr and pipedrive) after one
      // cancel. This is the shape that rules out a capability-scoped fault, so it is pinned.
      const db = fakeDb({ tool_broker_session: linkedCancelledSession })
      brokerRead.mockResolvedValue({ suggested_sources: [], records: [] })

      const first = readContext(db)
      first.parsed.data.provider = 'dolibarr'
      first.input.payload = first.parsed.data
      await executeCanonicalAgentToolBrokerTool(first)

      const second = readContext(db)
      second.parsed.data.provider = 'pipedrive'
      second.input.payload = second.parsed.data
      await executeCanonicalAgentToolBrokerTool(second)

      expect(brokerRead).toHaveBeenCalledTimes(2)
      for (const call of brokerRead.mock.calls) {
        expect(call[0]).toMatchObject({ toolBrokerSessionId: 'freshly-provisioned-session' })
      }
    })
  })

  describe('applies to both subsets', () => {
    it('keeps canonical loop observer/finalizer wiring in batch and single paths', () => {
      const source = readFileSync(join(__dirname, '../../runtime/loop.ts'), 'utf8')
      const seamStart = source.indexOf('const executeOneToolCall = async (')
      const seamEnd = source.indexOf(
        'const { emitRunTerminal, persistCommittedTerminalEvents, markTerminalEmitted }',
        seamStart
      )
      const batchStart = source.indexOf('if (turn.toolCalls.length > 1) {')
      const singleStart = source.indexOf('const toolCall = turn.toolCalls[0]')
      const resultStatusStart = source.indexOf('const resultStatus = async')
      expect(seamStart).toBeGreaterThanOrEqual(0)
      expect(seamEnd).toBeGreaterThan(seamStart)
      expect(batchStart).toBeGreaterThanOrEqual(0)
      expect(resultStatusStart).toBeGreaterThanOrEqual(0)
      expect(resultStatusStart).toBeLessThan(batchStart)
      expect(singleStart).toBeGreaterThan(batchStart)

      const seam = source.slice(seamStart, seamEnd)
      const batch = source.slice(batchStart, singleStart)
      const single = source.slice(singleStart)

      // Session provisioning for Broker reads lives in the one dispatch seam; the batch path adds
      // a pre-dispatch provision so concurrent reads share it. Both paths dispatch via the seam.
      expect(seam).toContain("toolCall.name === 'workspace_read'")
      expect(seam).toContain('await ensureToolBrokerSessionForCurrentTurn()')
      expect(batch).toContain("'workspace_read'")
      expect(batch.match(/executeOneToolCall\(\{/g)).toHaveLength(1)
      expect(single.match(/executeOneToolCall\(\{/g)).toHaveLength(1)

      // The observer that arms turn finalization runs once per settled result on each path, outside
      // the seam, so refused and thrown seam outcomes are observed too.
      expect(seam).not.toContain('observeToolBrokerPreExecutionFailure(')
      expect(batch.match(/observeToolBrokerPreExecutionFailure\(/g)).toHaveLength(1)
      expect(single.match(/observeToolBrokerPreExecutionFailure\(/g)).toHaveLength(1)
      const finalization = source.slice(
        resultStatusStart,
        source.indexOf('const {', resultStatusStart)
      )
      expect(finalization).toContain('finalizeUnlinkedToolBrokerSession')
      expect(finalization).toContain('await finalizeUnlinkedToolBrokerSession?.()')
    })

    it('arms finalization for failed workspace reads but not unrelated or successful tools', () => {
      const failure = JSON.stringify({
        error_code: 'UPSTREAM_UNAVAILABLE',
        message: 'The upstream provider is unavailable.',
      })
      const success = JSON.stringify({ records: [] })

      expect(isCanonicalToolBrokerPreExecutionFailure('workspace_read', failure)).toBe(true)
      expect(isCanonicalToolBrokerPreExecutionFailure('connected_system_read', failure)).toBe(true)
      expect(isCanonicalToolBrokerPreExecutionFailure('connected_result_read', failure)).toBe(true)
      expect(isCanonicalToolBrokerPreExecutionFailure('workspace_read', success)).toBe(false)
      expect(isCanonicalToolBrokerPreExecutionFailure('chat_message_create', failure)).toBe(false)
    })

    it('reuses a healthy turn session without provisioning a second one', async () => {
      const db = fakeDb({
        tool_broker_session: { status: 'idle', last_broker_run_id: 'run-1' },
      })
      brokerRead.mockResolvedValue({ suggested_sources: [], records: [] })

      await executeCanonicalAgentToolBrokerTool(readContext(db))

      expect(startOrReuse).not.toHaveBeenCalled()
      expect(brokerRead.mock.calls[0]![0]).toMatchObject({
        toolBrokerSessionId: TURN_SESSION_ID,
      })
    })

    it('terminalizes an unlinked borrowed session exactly once at turn finalization', async () => {
      const db = fakeDb({ tool_broker_session: { status: 'active', last_broker_run_id: null } })
      const finalize = createToolBrokerSessionTurnFinalizer({
        db: db as any,
        tenantId,
        sessionId: TURN_SESSION_ID,
        baselineBrokerRunId: null,
        shouldFinalize: () => true,
      })

      await finalize()
      await finalize()

      expect(closeSession).toHaveBeenCalledTimes(1)
      expect(closeSession).toHaveBeenCalledWith({
        tenantId,
        sessionId: TURN_SESSION_ID,
        status: 'failed',
        safePayload: { reason: 'pre_execution_failure' },
      })
    })

    it('does not terminalize a borrowed session that already has a Broker run', async () => {
      const db = fakeDb({
        tool_broker_session: { status: 'active', last_broker_run_id: 'run-1' },
      })
      const finalize = createToolBrokerSessionTurnFinalizer({
        db: db as any,
        tenantId,
        sessionId: TURN_SESSION_ID,
        baselineBrokerRunId: null,
        shouldFinalize: () => true,
      })

      await finalize()

      expect(closeSession).not.toHaveBeenCalled()
    })

    it('uses the turn baseline so a reused historical run does not hide a new pre-run failure', async () => {
      const db = fakeDb({
        tool_broker_session: { status: 'active', last_broker_run_id: 'historical-run' },
      })
      const finalize = createToolBrokerSessionTurnFinalizer({
        db: db as any,
        tenantId,
        sessionId: TURN_SESSION_ID,
        baselineBrokerRunId: 'historical-run',
        shouldFinalize: () => true,
      })

      await finalize()

      expect(closeSession).toHaveBeenCalledTimes(1)
      expect(closeSession).toHaveBeenCalledWith(
        expect.objectContaining({ safePayload: { reason: 'pre_execution_failure' } })
      )
    })

    it('observes a finalization failure without throwing into the turn', async () => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      closeSession.mockRejectedValueOnce(new Error('session store unavailable'))
      const db = fakeDb({ tool_broker_session: { status: 'active', last_broker_run_id: null } })
      const finalize = createToolBrokerSessionTurnFinalizer({
        db: db as any,
        tenantId,
        sessionId: TURN_SESSION_ID,
        baselineBrokerRunId: null,
        shouldFinalize: () => true,
      })

      await expect(finalize()).resolves.toBeUndefined()

      expect(warning).toHaveBeenCalledWith(
        '[Canonical agent runtime] Failed to finalize Tool Broker session',
        expect.objectContaining({
          session_id: TURN_SESSION_ID,
          reason: 'pre_execution_failure',
          error: 'session store unavailable',
        })
      )
      warning.mockRestore()
    })

    it('observes a missing session without throwing into the turn', async () => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const finalize = createToolBrokerSessionTurnFinalizer({
        db: fakeDb({}) as any,
        tenantId,
        sessionId: TURN_SESSION_ID,
        baselineBrokerRunId: null,
        shouldFinalize: () => true,
      })

      await expect(finalize()).resolves.toBeUndefined()

      expect(warning).toHaveBeenCalledWith(
        '[Canonical agent runtime] Failed to finalize Tool Broker session',
        expect.objectContaining({
          session_id: TURN_SESSION_ID,
          reason: 'pre_execution_failure',
          error: 'session_missing_during_turn_finalization',
        })
      )
      warning.mockRestore()
    })

    it('observes a null close result without throwing into the turn', async () => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      closeSession.mockResolvedValueOnce(null)
      const finalize = createToolBrokerSessionTurnFinalizer({
        db: fakeDb({ tool_broker_session: { status: 'active', last_broker_run_id: null } }) as any,
        tenantId,
        sessionId: TURN_SESSION_ID,
        baselineBrokerRunId: null,
        shouldFinalize: () => true,
      })

      await expect(finalize()).resolves.toBeUndefined()

      expect(warning).toHaveBeenCalledWith(
        '[Canonical agent runtime] Failed to finalize Tool Broker session',
        expect.objectContaining({
          session_id: TURN_SESSION_ID,
          reason: 'pre_execution_failure',
          error: 'session_close_returned_null',
        })
      )
      warning.mockRestore()
    })

    it('observes session inspection rejection without throwing into the turn', async () => {
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
      const inspectionDb = {
        selectFrom: () => ({
          select: () => ({
            where: () => ({
              where: () => ({
                executeTakeFirst: vi.fn().mockRejectedValue(new Error('inspection unavailable')),
              }),
            }),
          }),
        }),
      }
      const finalize = createToolBrokerSessionTurnFinalizer({
        db: inspectionDb as any,
        tenantId,
        sessionId: TURN_SESSION_ID,
        baselineBrokerRunId: null,
        shouldFinalize: () => true,
      })

      await expect(finalize()).resolves.toBeUndefined()

      expect(warning).toHaveBeenCalledWith(
        '[Canonical agent runtime] Failed to finalize Tool Broker session',
        expect.objectContaining({
          session_id: TURN_SESSION_ID,
          reason: 'pre_execution_failure',
          error: 'inspection unavailable',
        })
      )
      warning.mockRestore()
    })
  })
})
