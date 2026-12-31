/**
 * The create-then-transition round trip of `ToolBrokerAtomicUnitChatContextRunRecorder`, against a
 * REAL PostgreSQL store (issue 0951).
 *
 * Every unit test around this recorder so far handed it a fake `runs` collaborator, so the two
 * calls it makes were only ever asserted as call arguments. In production the create landed and the
 * transition did not: three `tool_broker_run` rows for `atomic-units.canonical-agent-context` sat at
 * `status='created'` with `coverage_json = {}` and `metrics_json = {}`, and nothing anywhere said
 * so. A fake cannot see that, because a fake has no row.
 *
 * These tests therefore drive the production classes -- `ToolBrokerRunService` over a real Kysely
 * pool -- and assert against the ROW, not against a spy.
 */

import { randomUUID } from 'node:crypto'

import { Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { ToolBrokerRunService } from '../../toolbroker/ToolBrokerRunService'
import {
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_KEY,
  ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
  type AtomicUnitCanonicalAgentInjectionCoverage,
} from './AtomicUnitCanonicalAgentInjectionDisclosure'
import {
  ToolBrokerAtomicUnitChatContextRunRecorder,
  type AtomicUnitChatContextBrokerRunTelemetry,
} from './AtomicUnitChatContextBrokerRunRecorder'

/**
 * No `describe.skip` fallback, deliberately.
 *
 * A spec that quietly skips itself when the admin database URL is missing produces a green run that
 * asserted nothing, and the scheduled workflow that selects this file always sets that URL -- so an
 * absent URL is a broken lane, not an expected condition. #837's RLS proof had exactly that guard
 * and was counted as acceptance evidence while running nowhere. This throws instead.
 */
function requireDatabaseUrl(): string {
  const url =
    process.env.SARA_TEST_ADMIN_DATABASE_URL ||
    process.env.TEST_DATABASE_URL ||
    process.env.SARA_MIGRATION_DATABASE_URL
  if (!url) {
    throw new Error(
      'No admin database URL. Run this through `pnpm test:integration:core`, which provisions an isolated database and sets SARA_TEST_ADMIN_DATABASE_URL.'
    )
  }
  return url
}

const CAPABILITY_ID = 'atomic-units.canonical-agent-context'
const CAPABILITY_VERSION = '1.0.0'

interface ToolBrokerRunRow {
  id: string
  status: string
  status_message: string | null
  coverage_json: Record<string, unknown>
  metrics_json: Record<string, unknown>
  error_json: Record<string, unknown> | null
  completed_at: Date | null
}

function coverage(
  overrides: Partial<AtomicUnitCanonicalAgentInjectionCoverage> = {}
): AtomicUnitCanonicalAgentInjectionCoverage {
  return {
    schema: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
    scope: 'atomic_canonical_agent_injection',
    enabled: true,
    rollout_cell_id: 'cell-integration',
    rollout_stage: 'canary',
    rollout_decision_revision: 'rev-1',
    fallback_reason: null,
    included_unit_count: 3,
    omitted_item_count: 0,
    omitted_unit_count: 0,
    continuation_ref: null,
    prompt_budget_cap_chars: 4_000,
    ...overrides,
  }
}

function recordingTelemetry(): {
  telemetry: AtomicUnitChatContextBrokerRunTelemetry
  warnings: Array<{ fields: Record<string, unknown>; message: string }>
} {
  const warnings: Array<{ fields: Record<string, unknown>; message: string }> = []
  return {
    warnings,
    telemetry: {
      warn(fields, message) {
        warnings.push({ fields, message })
      },
    },
  }
}

describe.sequential('Atomic chat-context Broker run recorder against a real store', () => {
  const { Pool } = pg
  let pool: pg.Pool
  let db: Kysely<any>
  let tenantId: string

  async function onlyRunForTenant(): Promise<ToolBrokerRunRow> {
    const result = await pool.query<ToolBrokerRunRow>(
      `SELECT id, status, status_message, coverage_json, metrics_json, error_json, completed_at
         FROM tool_broker_run WHERE tenant_id = $1 ORDER BY created_at ASC`,
      [tenantId]
    )
    expect(result.rowCount).toBe(1)
    return result.rows[0]!
  }

  async function readRun(runId: string): Promise<ToolBrokerRunRow> {
    const result = await pool.query<ToolBrokerRunRow>(
      `SELECT id, status, status_message, coverage_json, metrics_json, error_json, completed_at
         FROM tool_broker_run WHERE id = $1`,
      [runId]
    )
    expect(result.rowCount).toBe(1)
    return result.rows[0]!
  }

  beforeAll(async () => {
    pool = new Pool({ connectionString: requireDatabaseUrl(), max: 4 })
    db = new Kysely<any>({ dialect: new PostgresDialect({ pool }) })
    tenantId = randomUUID()
    await pool.query(`INSERT INTO tenant (id, name) VALUES ($1, $2)`, [
      tenantId,
      'broker-run-recorder-integration',
    ])
  })

  afterAll(async () => {
    if (tenantId) {
      await pool.query(`DELETE FROM tool_broker_run WHERE tenant_id = $1`, [tenantId])
      await pool.query(`DELETE FROM tenant WHERE id = $1`, [tenantId])
    }
    await db?.destroy()
  })

  it('drives the canonical-agent injection run all the way to its terminal row', async () => {
    const { telemetry, warnings } = recordingTelemetry()
    const recorder = ToolBrokerAtomicUnitChatContextRunRecorder.forDatabase(db, telemetry)

    const runId = await recorder.recordCanonicalAgentInjection({
      tenant_id: tenantId,
      user_id: null,
      agent_session_id: null,
      agent_session_run_id: null,
      capability_id: CAPABILITY_ID,
      capability_version: CAPABILITY_VERSION,
      status: 'completed',
      status_message: 'atomic canonical-agent injection applied at canary',
      // The path production is actually on: the injection ran, so there is no fallback reason, so
      // the recorder has no error to persist. That is the input that never survived the transition.
      intent: { operation: 'atomic_canonical_agent_injection' },
      coverage: coverage(),
    })

    // The row first, because the row is the defect. Issue 0951 is a run that stops at `created`
    // with an empty coverage_json, and that is what this assertion reads out of the real table.
    const row = await onlyRunForTenant()
    expect(row.status).toBe('completed')
    expect(row.completed_at).not.toBeNull()
    expect(row.status_message).toBe('atomic canonical-agent injection applied at canary')
    expect(row.coverage_json).toMatchObject({
      schema: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_COVERAGE_SCHEMA,
      included_unit_count: 3,
    })
    expect(row.metrics_json).toMatchObject({
      included_unit_count: 3,
      prompt_budget_cap_chars: 4000,
    })
    // No fallback reason means no error envelope, and SQL NULL is the only representation the
    // `tool_broker_run_error_object` check constraint accepts for "no error".
    expect(row.error_json).toBeNull()

    expect(runId).toBe(row.id)
    expect(warnings).toEqual([])
  })

  it('leaves no silent half-written row when the transition cannot be applied', async () => {
    const { telemetry, warnings } = recordingTelemetry()
    const runs = new ToolBrokerRunService(db)
    let createdRunId: string | null = null

    // A real transition failure, produced by the real store: something else moves the run out of
    // `created` between the create and the transition, so the `from: ['created']` guard no longer
    // matches and `transition` raises. This is the shape the production rows are in -- the row
    // exists, the outcome never reached it.
    const collaborator: Pick<
      ToolBrokerRunService,
      'create' | 'transition' | 'attachAgentSessionRun'
    > = {
      create: async (input) => {
        const run = await runs.create(input)
        createdRunId = run.id
        await runs.transition({
          tenantId: input.tenantId,
          runId: run.id,
          from: ['created'],
          to: 'planning',
          statusMessage: 'moved by a concurrent writer',
        })
        return run
      },
      transition: (input) => runs.transition(input),
      attachAgentSessionRun: (input) => runs.attachAgentSessionRun(input),
    }
    const recorder = new ToolBrokerAtomicUnitChatContextRunRecorder(collaborator, telemetry)

    const runId = await recorder.recordCanonicalAgentInjection({
      tenant_id: tenantId,
      user_id: null,
      agent_session_id: null,
      agent_session_run_id: null,
      capability_id: CAPABILITY_ID,
      capability_version: CAPABILITY_VERSION,
      status: 'completed',
      status_message: 'atomic canonical-agent injection applied at canary',
      intent: { operation: 'atomic_canonical_agent_injection' },
      coverage: coverage(),
    })

    expect(runId).toBeNull()
    expect(createdRunId).not.toBeNull()

    // 1. The failure is reported, and it says WHICH run and WHICH step, so the half-written row can
    //    be found. `error_name` alone ("Error") identifies nothing.
    expect(warnings).toHaveLength(1)
    expect(warnings[0]!.fields).toMatchObject({
      tenant_id: tenantId,
      capability_id: CAPABILITY_ID,
      stage: 'transition',
      adapter_key: ATOMIC_UNIT_CANONICAL_AGENT_INJECTION_ADAPTER_KEY,
      broker_run_id: createdRunId,
    })

    // 2. The row itself carries the failure. A run that cannot record its outcome must not be
    //    indistinguishable, in the table, from a run that is still in flight.
    const row = await readRun(createdRunId!)
    expect(row.status).toBe('failed')
    expect(row.completed_at).not.toBeNull()
    expect(row.error_json).toMatchObject({ code: 'BROKER_RUN_OUTCOME_NOT_RECORDED' })
  })
})
