import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { describe, expect, it } from 'vitest'
import type { Database } from '../../config/database'
import {
  InitiativeReadGatewayService,
  OPEN_TASK_STATUSES,
  parseHatRef,
  parseInitiativeRecordRef,
} from './InitiativeReadGatewayService'

const TENANT = '00000000-0000-4000-8000-000000000001'
const RELAUNCH = '44444444-4444-4444-8444-444444444444'

/**
 * A Kysely over a driver that records every statement and answers from a queue.
 *
 * The same harness the email and contact gateway tests use, for the same reason: the interesting
 * assertions here are about the SQL that was issued, and a mock that only returns rows cannot see
 * it.
 */
function recordingDb(responses: Array<{ rows: unknown[] }> = []) {
  const queries: CompiledQuery[] = []
  const queue = [...responses]
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        // The transaction-settings statement is not one of the reads, so it never consumes a
        // queued response; otherwise every test would have to pad its fixtures with a blank.
        if (query.sql.includes('set_config')) return { rows: [] }
        return queue.shift() ?? { rows: [] }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by initiative reads')
      },
    }) as never

  return {
    db: new Kysely<Database>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (db) => new PostgresIntrospector(db),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    }),
    queries,
  }
}

function initiativeRow(overrides: Record<string, unknown> = {}) {
  return {
    id: RELAUNCH,
    name: 'Website Relaunch',
    code: 'WR-1',
    status: 'active',
    type: 'campaign',
    priority: 1,
    start_date: '2026-01-01',
    end_date: null,
    target_date: '2026-12-31',
    mission_title: 'Sichtbarkeit',
    owner_label: 'Nora Sonntag',
    lead_agent_label: 'SARA',
    ...overrides,
  }
}

function detailRow(overrides: Record<string, unknown> = {}) {
  return {
    ...initiativeRow(),
    hat_id: 'b61532d1-4128-4f31-8b32-1fc19386c6af',
    definition: 'Der Relaunch der Unternehmenswebsite.',
    mission_statement: 'Mehr Sichtbarkeit im Verband.',
    mission_support_mode: 'coaching',
    mission_energy_profile: 'steady',
    risk_level: 'medium',
    estimated_weeks: 12,
    budget_planned: '50000.00',
    budget_external: '20000.00',
    budget_internal: '30000.00',
    kpi_recorded: true,
    archived_at: null,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    updated_at: new Date('2026-08-01T00:00:00.000Z'),
    ...overrides,
  }
}

/** Every statement this gateway issued, transaction control excluded. */
function statements(queries: CompiledQuery[]): string[] {
  return queries
    .map((query) => query.sql)
    .filter((sql) => !/^(begin|commit|rollback)/i.test(sql.trim()))
}

describe('parseInitiativeRecordRef', () => {
  it('accepts the initiative, project and bare spellings', () => {
    expect(parseInitiativeRecordRef(`initiative:${RELAUNCH}`)).toBe(RELAUNCH)
    expect(parseInitiativeRecordRef(`project:${RELAUNCH}`)).toBe(RELAUNCH)
    expect(parseInitiativeRecordRef(RELAUNCH.toUpperCase())).toBe(RELAUNCH)
  })

  it('fails loudly on anything else rather than resolving to nothing', () => {
    expect(() => parseInitiativeRecordRef('initiative:website-relaunch')).toThrow(/record_ref/)
    expect(() => parseHatRef('the strategy hat')).toThrow(/hat_ref/)
  })
})

describe('InitiativeReadGatewayService.overview', () => {
  it('sets the statement budget but no plan-cache mode before it reads anything', async () => {
    const { db, queries } = recordingDb([{ rows: [initiativeRow()] }])

    await new InitiativeReadGatewayService(db).overview({ tenantId: TENANT })

    const issued = statements(queries)
    // The budget stays in the head; the custom plan moved to the email address
    // read only, and this keyset carries a named-plan marker instead.
    expect(issued[0]).toContain('set_config')
    expect(issued[0]).toContain('statement_timeout')
    expect(issued[0]).not.toContain('plan_cache_mode')
    const settings = queries.find((query) => query.sql.includes('set_config'))!
    expect(settings.parameters).toEqual(['10000'])
    // And it is the FIRST thing the transaction does, or the read it guards runs unguarded.
    expect(statements(queries).indexOf(settings.sql)).toBe(0)
    expect(issued.some((sql) => sql.includes('named_plan:initiative_overview_v1'))).toBe(true)
  })

  it('reads active and paused work when the caller asked for nothing', async () => {
    const { db, queries } = recordingDb([{ rows: [initiativeRow()] }])

    const result = await new InitiativeReadGatewayService(db).overview({ tenantId: TENANT })

    expect(result.retrieval.statuses).toEqual(['active', 'paused'])
    const scan = statements(queries)[1]!
    expect(scan).toContain('i.status = ANY(')
    // Both archive markers, not just the status word: an initiative can carry an archive timestamp
    // while its status still says otherwise.
    expect(scan).toContain('i.archived_at IS NULL')
  })

  it('lifts both archive markers only when archived work was asked for', async () => {
    const { db, queries } = recordingDb([{ rows: [initiativeRow({ status: 'archived' })] }])

    await new InitiativeReadGatewayService(db).overview({
      tenantId: TENANT,
      statuses: ['active', 'archived'],
    })

    expect(statements(queries)[1]).not.toContain('archived_at IS NULL')
  })

  it('orders by bare columns and probes one row past the ceiling', async () => {
    const { db, queries } = recordingDb([{ rows: [initiativeRow()] }])

    await new InitiativeReadGatewayService(db).overview({ tenantId: TENANT })

    const scan = statements(queries)[1]!
    expect(scan).toContain('ORDER BY i.priority ASC, i.updated_at DESC, i.id')
    // The +1 is the probe. Without it, a book of exactly the ceiling is indistinguishable from a
    // book that is larger, and `predicate_exhausted` would be a guess.
    expect(queries[1]?.parameters).toContain(101)
  })

  it('never matches a filter as a fragment', async () => {
    const { db, queries } = recordingDb([{ rows: [initiativeRow()] }])

    await new InitiativeReadGatewayService(db).overview({
      tenantId: TENANT,
      type: 'campaign',
      hatId: `hat:${RELAUNCH}`,
    })

    const scan = statements(queries)[1]!
    expect(scan).toContain('i.type =')
    expect(scan).toContain('i.hat_id =')
    expect(scan.toLowerCase()).not.toContain('ilike')
    expect(queries[1]?.parameters).not.toContain('%campaign%')
  })

  it('reports a scan that hit the ceiling as unable to deny', async () => {
    const rows = Array.from({ length: 101 }, (_, index) =>
      initiativeRow({ id: `4444444${index.toString().padStart(2, '0')}` })
    )
    const { db } = recordingDb([{ rows }])

    const result = await new InitiativeReadGatewayService(db).overview({ tenantId: TENANT })

    expect(result.coverage.predicate_exhausted).toBe(false)
    expect(result.coverage.negative_claims_allowed).toBe(false)
    // The probe row is fetched, never returned or counted as examined.
    expect(result.coverage.examined_count).toBe(100)
    expect(result.limitations.some((line) => line.includes('first 100 initiatives'))).toBe(true)
    // A ceiling hit is the one case raising count cannot fix, and the read says so instead of
    // repeating the advice.
    expect(result.limitations.some((line) => line.includes('raise count'))).toBe(false)
  })

  it('carries no long text at overview level', async () => {
    const { db } = recordingDb([{ rows: [initiativeRow()] }])

    const result = await new InitiativeReadGatewayService(db).overview({ tenantId: TENANT })

    const record = result.initiatives[0] as unknown as Record<string, unknown>
    for (const field of [
      'definition',
      'notes',
      'mission_statement',
      'kpi_json',
      'budget_planned',
    ]) {
      expect(Object.hasOwn(record, field), `${field} must not ride on an overview record`).toBe(
        false
      )
    }
  })

  it('keeps twenty overview records inside the preview budget', async () => {
    // Doc 48's discipline, pinned as a number rather than as an intention. The content is the owner
    // tenant's own shape (measured 2026-08-29): a short name, a short code, a one-line mission
    // title, one label. A field added to this record without a ceiling fails here first.
    const { db } = recordingDb([
      {
        rows: Array.from({ length: 20 }, (_, index) =>
          initiativeRow({
            id: `4444444${index.toString().padStart(2, '0')}`,
            name: 'Website Relaunch',
            code: 'WR-1',
            mission_title: 'Sichtbarkeit erhoehen',
            lead_agent_label: null,
          })
        ),
      },
    ])

    const result = await new InitiativeReadGatewayService(db).overview({
      tenantId: TENANT,
      count: 20,
    })

    expect(result.initiatives).toHaveLength(20)
    expect(Buffer.byteLength(JSON.stringify(result.initiatives), 'utf8')).toBeLessThanOrEqual(
      6 * 1024
    )
  })

  it('cuts a long mission title on the overview and leaves the name alone', async () => {
    const { db } = recordingDb([
      { rows: [initiativeRow({ name: 'N'.repeat(200), mission_title: 'M'.repeat(200) })] },
    ])

    const result = await new InitiativeReadGatewayService(db).overview({ tenantId: TENANT })

    // The name is the identity a reader recognises; cutting it is worse than the bytes it saves.
    expect(result.initiatives[0]?.name).toHaveLength(200)
    expect(result.initiatives[0]?.mission_title).toHaveLength(83)
  })

  it('refuses an unknown status instead of silently reading everything', async () => {
    const { db } = recordingDb([{ rows: [] }])

    await expect(
      new InitiativeReadGatewayService(db).overview({ tenantId: TENANT, statuses: ['erledigt'] })
    ).rejects.toThrow(/status must be one of/)
  })
})

describe('InitiativeReadGatewayService.detail', () => {
  it('retains the stored hat on the canonical detail read after creation (5.48 R48)', async () => {
    const hatId = 'b61532d1-4128-4f31-8b32-1fc19386c6af'
    const { db, queries } = recordingDb([{ rows: [detailRow({ hat_id: hatId })] }, { rows: [] }, { rows: [] }, { rows: [] }])
    const result = await new InitiativeReadGatewayService(db).detail({ tenantId: TENANT, initiativeId: RELAUNCH })
    expect(result.initiatives[0]).toMatchObject({ hat_id: hatId })
    const query = queries.find(q => q.sql.includes('FROM public.initiative i'))!
    expect(query.sql).toContain('i.hat_id')
    expect(query.sql).toContain('i.tenant_id =')
    expect(query.parameters).toContain(TENANT)
    expect(query.parameters).toContain(RELAUNCH)
    await db.destroy()
  })

  it('counts the open tasks and the overdue ones off one grouped scan', async () => {
    const { db, queries } = recordingDb([
      { rows: [detailRow()] },
      {
        rows: [
          { status: 'todo', total: '3', overdue: '2' },
          { status: 'in_progress', total: '1', overdue: '0' },
        ],
      },
    ])

    const result = await new InitiativeReadGatewayService(db).detail({
      tenantId: TENANT,
      initiativeId: RELAUNCH,
    })

    expect(result.initiatives[0]?.task_rollup).toEqual({
      open_by_status: Object.fromEntries(
        OPEN_TASK_STATUSES.map((status) => [
          status,
          status === 'todo' ? 3 : status === 'in_progress' ? 1 : 0,
        ])
      ),
      open_total: 4,
      overdue_count: 2,
    })
    const rollup = statements(queries)[2]!
    expect(rollup).toContain('t.initiative_id =')
    expect(rollup).toContain('t.deleted_at IS NULL')
    // Closed work is out of the population, so a done task can never be reported as overdue.
    expect(rollup).toContain('t.status <> ALL(')
    expect(rollup).toContain('FILTER')
    expect(queries[2]?.parameters).toEqual(expect.arrayContaining(['done', 'cancelled']))
  })

  it('reads an archived initiative as absent unless archived work was asked for', async () => {
    const { db, queries } = recordingDb([{ rows: [] }])

    const result = await new InitiativeReadGatewayService(db).detail({
      tenantId: TENANT,
      initiativeId: RELAUNCH,
    })

    expect(result.status).toBe('not_found')
    // The archive predicate is in the lookup, not a post-filter. A refusal computed afterwards
    // would still have read the row, and the difference shows up the moment anyone logs it.
    expect(statements(queries)[1]).toContain("i.status <> 'archived'")
    // One sentence for both causes: unknown and archived-without-asking must read identically, or
    // the refusal becomes a way to enumerate what the workspace archived.
    expect(result.limitations[0]).toContain('does not exist, or it is archived')
    // A not-found lookup runs no rollup at all.
    expect(statements(queries)).toHaveLength(2)
  })

  it('lifts the archive predicate when archived work was asked for', async () => {
    const { db, queries } = recordingDb([
      { rows: [detailRow({ status: 'archived' })] },
      { rows: [] },
    ])

    await new InitiativeReadGatewayService(db).detail({
      tenantId: TENANT,
      initiativeId: RELAUNCH,
      includeArchived: true,
    })

    expect(statements(queries)[1]).not.toContain("i.status <> 'archived'")
  })

  it('cuts long text at its stated ceiling and marks that it cut', async () => {
    const { db } = recordingDb([
      {
        rows: [detailRow({ definition: 'x'.repeat(900), mission_statement: 'y'.repeat(700) })],
      },
      { rows: [] },
    ])

    const result = await new InitiativeReadGatewayService(db).detail({
      tenantId: TENANT,
      initiativeId: RELAUNCH,
    })

    const record = result.initiatives[0]!
    expect(record.definition).toHaveLength(603)
    expect(record.definition_truncated).toBe(true)
    expect(record.mission_statement).toHaveLength(403)
    expect(record.mission_statement_truncated).toBe(true)
  })

  it('states that KPI material exists without serving any of it', async () => {
    const { db } = recordingDb([{ rows: [detailRow()] }, { rows: [] }])

    const result = await new InitiativeReadGatewayService(db).detail({
      tenantId: TENANT,
      initiativeId: RELAUNCH,
    })

    const record = result.initiatives[0] as unknown as Record<string, unknown>
    expect(record.kpi_recorded).toBe(true)
    expect(Object.hasOwn(record, 'kpi_json')).toBe(false)
    expect(Object.hasOwn(record, 'kpi_snapshot_json')).toBe(false)
    expect(Object.hasOwn(record, 'notes')).toBe(false)
    expect(result.limitations.some((line) => line.includes('no KPI values'))).toBe(true)
    expect(result.limitations.some((line) => line.includes('Nothing was summed'))).toBe(true)
  })

  it('keeps a date column a calendar day rather than an instant', async () => {
    // `start_date` is SQL `date`. Turning it into midnight UTC would move the day backwards for
    // every reader east of UTC, which is this product's whole audience.
    const { db, queries } = recordingDb([{ rows: [detailRow()] }, { rows: [] }])

    const result = await new InitiativeReadGatewayService(db).detail({
      tenantId: TENANT,
      initiativeId: RELAUNCH,
    })

    expect(result.initiatives[0]?.start_date).toBe('2026-01-01')
    expect(result.initiatives[0]?.target_date).toBe('2026-12-31')
    // Cast in SQL, so the driver never builds an instant that has to be un-built.
    expect(statements(queries)[1]).toContain('i.start_date::text')
    expect(statements(queries)[1]).toContain('i.target_date::text')
  })

  it('does not shift a date backwards when the driver hands back a local-midnight Date', async () => {
    /*
     * The belt behind the cast, pinned against the real driver behaviour rather than an assumption.
     * `pg` parses OID 1082 into a LOCAL-midnight Date: measured 2026-08-29 with TZ=CEST,
     * `'2026-01-01'` arrives as 2025-12-31T23:00:00.000Z. Reading that back with `toISOString()`
     * yields 2025-12-31 — the previous day — and the earlier version of this code did exactly that.
     * Constructed here the same way the driver constructs it, so this test fails in any zone where
     * the bug would bite and passes in every zone where it would not.
     */
    const localMidnight = new Date(2026, 0, 1)
    const { db } = recordingDb([
      { rows: [detailRow({ start_date: localMidnight, target_date: new Date(2026, 11, 31) })] },
      { rows: [] },
    ])

    const result = await new InitiativeReadGatewayService(db).detail({
      tenantId: TENANT,
      initiativeId: RELAUNCH,
    })

    expect(result.initiatives[0]?.start_date).toBe('2026-01-01')
    expect(result.initiatives[0]?.target_date).toBe('2026-12-31')
  })
})
