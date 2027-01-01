import { randomUUID } from 'node:crypto'

import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { isAgentRuntimeDurabilityReady } from '../runtime/schemaReadiness'
import { subprocessReviewedResultIdentity } from './result'
import {
  assertSubprocessResultRuntimeInputBudget,
  buildSubprocessResultRuntimeMessage,
  consumeSubprocessResultPendingInputs,
  SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_COUNT,
  type SubprocessResultRuntimeInput,
} from './resultPendingInput'

vi.mock('../runtime/schemaReadiness', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../runtime/schemaReadiness')>()),
  isAgentRuntimeDurabilityReady: vi.fn(),
  // The `agent_subprocess_*` read fence is not what these wiring tests measure.
  assertAgentRuntimeDurabilityAvailable: vi.fn(async () => undefined),
}))

function runtimeInput(overrides: Partial<SubprocessResultRuntimeInput> = {}) {
  return {
    contextBlockId: randomUUID(),
    pendingEventId: randomUUID(),
    subprocessId: randomUUID(),
    resultId: randomUUID(),
    terminalStatus: 'completed' as const,
    resultJson: { schema: 'sara.test-subprocess-result.v1', answer_ref: 'object:answer:1' },
    evidenceRefs: [{ evidence_ref: 'evidence:1' }],
    artifactRefs: [],
    createdRefs: [],
    unresolved: [],
    nextActions: [],
    createdAt: new Date('2026-08-14T12:00:00.000Z'),
    ...overrides,
  } satisfies SubprocessResultRuntimeInput
}

describe('P11 bounded subprocess result loop input', () => {
  it('exposes the bounded result contract without child transcript, objective, or authority', () => {
    const message = buildSubprocessResultRuntimeMessage(
      runtimeInput({ terminalStatus: 'needs_input', resultJson: { question_ref: 'question:1' } })
    )
    const parsed = JSON.parse(message.content) as Record<string, unknown>

    expect(parsed).toMatchObject({
      type: 'subprocess_result_available',
      terminal_status: 'needs_input',
      result_json: { question_ref: 'question:1' },
      review_revision_hash: null,
      review_revision_hash_unavailable_reason: 'result_json_schema_missing_or_invalid',
    })
    expect(parsed.semantics).toContain('not successful work completion')
    expect(parsed).not.toHaveProperty('child_transcript')
    expect(parsed).not.toHaveProperty('objective')
    expect(parsed).not.toHaveProperty('messages')
  })

  it('exposes the canonical result-json revision hash and its exact scope', () => {
    const resultJson = {
      schema: 'sara.test-subprocess-result.v1',
      answer_ref: 'object:answer:1',
    }
    const message = buildSubprocessResultRuntimeMessage(
      runtimeInput({ resultJson, evidenceRefs: [{ evidence_ref: 'evidence:other' }] })
    )
    const parsed = JSON.parse(message.content) as Record<string, unknown>

    expect(parsed.review_revision_hash).toBe(
      subprocessReviewedResultIdentity(resultJson).review_revision_hash
    )
    expect(parsed.review_revision_hash_scope).toContain('result_json only')
    expect(parsed.review_revision_hash_scope).toContain('terminal_status')
  })

  it('fails closed when accepted historical results exceed the aggregate canonical-byte budget', () => {
    const inputs = Array.from({ length: SUBPROCESS_RESULT_RUNTIME_INPUT_MAX_COUNT }, (_, index) =>
      runtimeInput({ resultJson: { index, value: 'x'.repeat(4_500) } })
    )
    expect(() => assertSubprocessResultRuntimeInputBudget(inputs)).toThrow(
      'aggregate result input exceeds'
    )
  })
})

/**
 * Only transport is faked: Kysely compiles the real statements and the row sets handed back in
 * order decide the branch. The durability gate is the one mocked seam, driven both ways.
 */
class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  constructor(private readonly responses: unknown[][]) {}
  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(compiledQuery)
        const rows = (this.responses[this.executed.length - 1] ?? []) as R[]
        return { rows, numAffectedRows: BigInt(rows.length) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streamQuery is not used by pending-input consumption')
      },
    }
  }
}

function fakeDb(responses: unknown[][]): { db: Kysely<Database>; driver: RecordingDriver } {
  const driver = new RecordingDriver(responses)
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

describe('P11 pending-input run-lease fence follows the durability gate', () => {
  const boundaryAt = new Date('2026-08-14T12:10:00.000Z')
  const writeAt = new Date('2026-08-14T12:11:00.000Z')
  const subprocessId = randomUUID()
  const resultId = randomUUID()
  const liveSession = [
    {
      id: 'session-1',
      agent_id: 'agent-1',
      status: 'active',
      lock_status: 'processing',
      session_version: 4,
      active_run_id: 'run-1',
    },
  ]
  const liveRun = [{ id: 'run-1', finished_at: null }]
  const pendingResult = [
    {
      id: randomUUID(),
      created_at: boundaryAt,
      event_payload: {
        subprocess_ref: { ref_kind: 'subprocess', ref_id: subprocessId },
        result_ref: { ref_kind: 'subprocess_result', ref_id: resultId },
        terminal_status: 'completed',
      },
    },
  ]
  const deliveredBinding = [
    {
      result_id: resultId,
      subprocess_id: subprocessId,
      terminal_status: 'completed',
      outbox_state: 'delivered',
      parent_session_id: 'session-1',
      owner_employee_id: 'agent-1',
    },
  ]

  afterEach(() => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockReset()
  })

  function consume(db: Kysely<Database>) {
    const clock = [boundaryAt, writeAt]
    let tick = 0
    return consumeSubprocessResultPendingInputs({
      db,
      tenantId: 'tenant-1',
      sessionId: 'session-1',
      runId: 'run-1',
      runLeaseOwner: 'owner-1',
      runLeaseGeneration: 3,
      expectedSessionVersion: 4,
      now: () => clock[Math.min(tick++, clock.length - 1)]!,
    })
  }

  function runReads(driver: RecordingDriver): CompiledQuery[] {
    return driver.executed.filter((query) => query.sql.includes('from "agent_session_run"'))
  }

  it('fences the boundary lock and the write-time re-read on the lease when the gate is open', async () => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockResolvedValue(true)
    // The write-time re-read matches nothing: the unchanged generation expired mid-boundary.
    const { db, driver } = fakeDb([liveSession, liveRun, pendingResult, deliveredBinding, []])

    await expect(consume(db)).resolves.toEqual({ outcome: 'fenced', inputs: [] })

    const [boundary, write] = runReads(driver)
    for (const read of [boundary!, write!]) {
      expect(read.sql).toContain('"lease_owner" = ')
      expect(read.sql).toContain('"lease_generation" = ')
      expect(read.sql).toContain('"lease_expires_at" > ')
      expect(read.parameters).toEqual(expect.arrayContaining(['owner-1', 3]))
    }
    // Pre-withdrawal clocks: the boundary's `observedAt`, then the next injected observation.
    expect(boundary!.sql).toContain('for no key update')
    expect(boundary!.parameters).toContain(boundaryAt)
    expect(write!.parameters).toContain(writeAt)
    expect(driver.executed.some((query) => query.sql.includes('agent_session_context_block'))).toBe(
      false
    )
  })

  it('names no lease column when the gate is closed', async () => {
    vi.mocked(isAgentRuntimeDurabilityReady).mockResolvedValue(false)
    const { db, driver } = fakeDb([liveSession, liveRun, pendingResult, deliveredBinding, []])

    await expect(consume(db)).resolves.toEqual({ outcome: 'fenced', inputs: [] })

    const reads = runReads(driver)
    expect(reads).toHaveLength(2)
    for (const read of reads) {
      expect(read.sql).toContain('"finished_at"')
      expect(read.sql).not.toMatch(/lease_(owner|generation|expires_at)/)
    }
  })
})
