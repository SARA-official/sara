/**
 * PreparedFeedService — D4 invariant 2 (the feed consumes the canonical Lane-D result).
 *
 * "the feed **consumes** the canonical Lane-D result — `importance_band`, `urgency_band`,
 * `final_hat_id`, `decision_status` — and **must not make a second routing decision**."
 *
 * These tests pin the copy-only contract: with a complete `email_lane_d_result` row the feed item
 * carries the Lane-D values verbatim, and without one it carries no canonical values at all —
 * never the legacy Step A/B triage numbers the compile step used to re-derive.
 */
import { describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type RawBuilder,
} from 'kysely'
import { PreparedFeedService } from './PreparedFeedService'
import type { Database } from '../config/database'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '00000000-0000-4000-8000-000000000002'
const COMPILE_HAT = '00000000-0000-4000-8000-000000000003'
const CANONICAL_HAT = '00000000-0000-4000-8000-000000000004'
const EMAIL = '00000000-0000-4000-8000-000000000010'

/** Legacy Step A/B triage numbers. None of these may reach a canonical field. */
const TRIAGE_URGENT = 55
const TRIAGE_IMPORTANT = 65
const STEP_B_URGENT = 90
const STEP_B_IMPORTANT = 95

type Row = Record<string, unknown>

interface InsertRecord {
  table: string
  values: Row
  updateSet: Row
}

interface UpdateRecord {
  table: string
  set: Row
  hatFilter: { op: unknown; value: unknown } | null
}

/* ------------------------------------------------------------------------------------------- *
 * jsonb() wraps its payload in a kysely raw fragment; compile it against a driverless Kysely to
 * read back what the service actually wrote.
 * ------------------------------------------------------------------------------------------- */

const rawCompiler = new Kysely<Record<string, never>>({
  dialect: {
    createAdapter: () => new PostgresAdapter(),
    createDriver: () => new DummyDriver(),
    createIntrospector: (db) => new PostgresIntrospector(db),
    createQueryCompiler: () => new PostgresQueryCompiler(),
  },
})

function readJsonb(value: unknown): Array<Row> {
  const compiled = (value as RawBuilder<unknown>).compile(rawCompiler)
  return JSON.parse(String(compiled.parameters[0])) as Array<Row>
}

function reasonValue(reasons: Array<Row>, type: string, key: string): unknown {
  const hit = reasons.find((reason) => reason.type === type && reason.key === key)
  return hit ? hit.value : undefined
}

/* ------------------------------------------------------------------------------------------- *
 * Fake database
 * ------------------------------------------------------------------------------------------- */

function fakeDb(tables: Record<string, Row[]>) {
  const selectedTables: string[] = []
  const inserts: InsertRecord[] = []
  const updates: UpdateRecord[] = []

  const selectFrom = vi.fn((rawTable: string) => {
    const table = rawTable.split(' as ')[0]
    selectedTables.push(table)
    const chain: Record<string, unknown> = {
      select: () => chain,
      selectAll: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      where: () => chain,
      execute: async () => tables[table] ?? [],
      executeTakeFirst: async () => (tables[table] ?? [])[0],
    }
    return chain
  })

  const insertInto = vi.fn((table: string) => {
    const record: InsertRecord = { table, values: {}, updateSet: {} }
    const chain: Record<string, unknown> = {
      values: (values: Row) => {
        record.values = values
        return chain
      },
      onConflict: (build: (oc: Record<string, unknown>) => unknown) => {
        const oc: Record<string, unknown> = {
          columns: () => oc,
          doUpdateSet: (updateSet: Row) => {
            record.updateSet = updateSet
            return oc
          },
        }
        build(oc)
        return chain
      },
      execute: async () => {
        inserts.push(record)
        return []
      },
    }
    return chain
  })

  const updateTable = vi.fn((table: string) => {
    const record: UpdateRecord = { table, set: {}, hatFilter: null }
    const chain: Record<string, unknown> = {
      set: (set: Row) => {
        record.set = set
        return chain
      },
      where: (...args: unknown[]) => {
        if (args[0] === 'hat_id') record.hatFilter = { op: args[1], value: args[2] }
        return chain
      },
      execute: async () => {
        updates.push(record)
        return []
      },
    }
    return chain
  })

  return {
    selectedTables,
    inserts,
    updates,
    db: { selectFrom, insertInto, updateTable } as unknown as Kysely<Database>,
    countSelects(table: string) {
      return this.selectedTables.filter((entry) => entry === table).length
    },
    feedInserts() {
      return this.inserts.filter((entry) => entry.table === 'prepared_feed_item')
    },
  }
}

/* ------------------------------------------------------------------------------------------- *
 * Fixtures
 * ------------------------------------------------------------------------------------------- */

/** A brief that clears the Step A/B triage gate, carrying legacy triage scores throughout. */
function briefRow(emailId = EMAIL, overrides: Row = {}): Row {
  return {
    tenant_id: TENANT,
    user_id: USER,
    email_message_id: emailId,
    subject_display: 'Quarterly numbers',
    snippet: 'Please review',
    received_at: new Date('2026-08-09T09:00:00Z'),
    source_provider: 'google',
    source_account_id: 'acct-google',
    priority_score: 70,
    priority_reasons: {
      triage: {
        route: 'needs_ai',
        spam_score: 5,
        urgent_score: TRIAGE_URGENT,
        important_score: TRIAGE_IMPORTANT,
        reasons: [],
      },
    },
    ai_summary: 'Summary',
    message_flags: {
      triage_step_status: { step_a_done: true, step_b_done: true },
      triage_step_a: {
        route: 'needs_ai',
        urgent_score: TRIAGE_URGENT,
        important_score: TRIAGE_IMPORTANT,
      },
      triage_step_b: {
        category: 'work',
        intent: 'request',
        suggested_next_action: 'reply',
        confidence: 0.82,
        urgent_score: STEP_B_URGENT,
        important_score: STEP_B_IMPORTANT,
        reasoning: 'Needs an answer',
      },
    },
    ...overrides,
  }
}

function laneDRow(overrides: Row = {}): Row {
  return {
    id: '00000000-0000-4000-8000-000000000020',
    tenant_id: TENANT,
    email_id: EMAIL,
    decision_status: 'complete',
    final_hat_id: CANONICAL_HAT,
    urgency_score: 12.5,
    urgency_band: 'low',
    importance_score: 7.25,
    importance_band: 'low',
    processed_at: new Date('2026-08-09T10:00:00Z'),
    created_at: new Date('2026-08-09T10:00:00Z'),
    ...overrides,
  }
}

async function compileWith(tables: Record<string, Row[]>) {
  const harness = fakeDb({ prepared_schedule_brief: [], ...tables })
  const service = new PreparedFeedService(harness.db)
  await service.compile({ tenantId: TENANT, userId: USER, hatId: COMPILE_HAT })
  return harness
}

/* ------------------------------------------------------------------------------------------- *
 * Copy-only
 * ------------------------------------------------------------------------------------------- */

describe('PreparedFeedService compile — canonical Lane-D decision', () => {
  it('copies a complete Lane-D decision verbatim into the feed item', async () => {
    const harness = await compileWith({
      prepared_email_brief: [briefRow()],
      email_lane_d_result: [laneDRow()],
    })

    const [insert] = harness.feedInserts()
    expect(insert).toBeDefined()
    expect(insert.values.hat_id).toBe(CANONICAL_HAT)
    expect(insert.values.urgency_score).toBe(12.5)
    expect(insert.values.importance_score).toBe(7.25)
    expect(insert.values.state).toBe('ready')
    // The conflict branch must copy the same values, not a second derivation.
    expect(insert.updateSet.urgency_score).toBe(12.5)
    expect(insert.updateSet.importance_score).toBe(7.25)

    const reasons = readJsonb(insert.values.reasons)
    expect(reasonValue(reasons, 'canonical', 'decision_status')).toBe('complete')
    expect(reasonValue(reasons, 'canonical', 'urgency_band')).toBe('low')
    expect(reasonValue(reasons, 'canonical', 'importance_band')).toBe('low')
    expect(reasonValue(reasons, 'canonical', 'final_hat_id')).toBe(CANONICAL_HAT)
    // Canonical entries are distinguishable from the legacy triage entries.
    expect(reasons.some((reason) => reason.type === 'triage')).toBe(true)
    expect(reasonValue(reasons, 'canonical', 'decision_absent')).toBeUndefined()
  })

  it('never lets the legacy triage scores reach the canonical fields when Lane D is complete', async () => {
    const harness = await compileWith({
      prepared_email_brief: [briefRow()],
      email_lane_d_result: [laneDRow()],
    })

    const [insert] = harness.feedInserts()
    const forbidden = [TRIAGE_URGENT, TRIAGE_IMPORTANT, STEP_B_URGENT, STEP_B_IMPORTANT]
    expect(forbidden).not.toContain(insert.values.urgency_score)
    expect(forbidden).not.toContain(insert.values.importance_score)
    expect(forbidden).not.toContain(insert.updateSet.urgency_score)
    expect(forbidden).not.toContain(insert.updateSet.importance_score)
    // Step B said 90/95 and Step A said 55/65; the item carries Lane D's 12.5/7.25.
    expect(insert.values.urgency_score).toBe(12.5)
    expect(insert.values.importance_score).toBe(7.25)
  })

  it('retires the row left on the compile hat when the canonical decision moves the item', async () => {
    const harness = await compileWith({
      prepared_email_brief: [briefRow()],
      email_lane_d_result: [laneDRow()],
    })

    const retire = harness.updates.find((entry) => entry.table === 'prepared_feed_item')
    expect(retire).toBeDefined()
    expect(retire?.hatFilter).toEqual({ op: '=', value: COMPILE_HAT })
    expect(retire?.set.state).toBe('stale')
    expect(retire?.set.urgency_score).toBe(0)
    expect(retire?.set.importance_score).toBe(0)
    expect(reasonValue(readJsonb(retire?.set.reasons), 'canonical', 'reassigned_to_hat_id')).toBe(
      CANONICAL_HAT
    )
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Membership — the canonical decision decides it, the legacy gate does not
 * ------------------------------------------------------------------------------------------- */

/** A brief the legacy Step A/B gate would have dropped: route 'ignore', no Step B at all. */
function legacyBlockedBriefRow(emailId = EMAIL): Row {
  const row = briefRow(emailId)
  row.message_flags = {
    triage_step_status: { step_a_done: true, step_b_done: false },
    triage_step_a: { route: 'ignore', spam_score: 70 },
  }
  return row
}

describe('PreparedFeedService compile — membership follows the canonical decision', () => {
  it('materializes a ready item from a complete Lane-D decision even when the legacy gate says ignore', async () => {
    // Measured on dev 2026-08-10: every complete canonical decision sat on mail whose legacy
    // route was 'ignore', 'spam' or missing — a legacy membership gate emptied the ready feed
    // of exactly the mail the runtime decided to keep.
    const harness = await compileWith({
      prepared_email_brief: [legacyBlockedBriefRow()],
      email_lane_d_result: [laneDRow()],
    })

    const [insert] = harness.feedInserts()
    expect(insert).toBeDefined()
    expect(insert.values.state).toBe('ready')
    expect(insert.values.hat_id).toBe(CANONICAL_HAT)
    expect(insert.values.urgency_score).toBe(12.5)
    expect(insert.values.importance_score).toBe(7.25)
  })

  it('materializes a visible stale row for gate-blocked mail without a canonical decision', async () => {
    // Product decision 2026-08-10: gate-blocked mail is present and marked, never silently
    // absent. The legacy gate facts survive as annotation, not as membership.
    const harness = await compileWith({
      prepared_email_brief: [legacyBlockedBriefRow()],
      email_lane_d_result: [],
    })

    const [insert] = harness.feedInserts()
    expect(insert).toBeDefined()
    expect(insert.values.state).toBe('stale')
    expect(insert.values.hat_id).toBe(COMPILE_HAT)
    expect(insert.values.urgency_score).toBe(0)
    expect(insert.values.importance_score).toBe(0)

    const reasons = readJsonb(insert.values.reasons)
    expect(reasonValue(reasons, 'triage_gate', 'route')).toBe('ignore')
    expect(reasonValue(reasons, 'triage_gate', 'step_b_done')).toBe(false)
    expect(reasonValue(reasons, 'canonical', 'decision_absent')).toBe('not_processed')
    expect(reasonValue(reasons, 'canonical', 'scores_absent')).toBe(true)
    // A stale, undecided item proposes nothing.
    expect(readJsonb(insert.values.suggested_actions)).toEqual([])
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Absence
 * ------------------------------------------------------------------------------------------- */

describe('PreparedFeedService compile — canonical decision absent', () => {
  it('synthesizes nothing when no Lane-D row exists', async () => {
    const harness = await compileWith({
      prepared_email_brief: [briefRow()],
      email_lane_d_result: [],
    })

    const [insert] = harness.feedInserts()
    expect(insert).toBeDefined()
    // Absent, not substituted: the columns are NOT NULL, so absence is 0 plus an explicit marker.
    expect(insert.values.urgency_score).toBe(0)
    expect(insert.values.importance_score).toBe(0)
    expect(insert.values.rank_score).toBe(0)
    expect(insert.values.state).toBe('stale')
    expect(insert.values.hat_id).toBe(COMPILE_HAT)
    expect(insert.updateSet.urgency_score).toBe(0)
    expect(insert.updateSet.importance_score).toBe(0)
    expect(insert.updateSet.state).toBe('stale')

    const reasons = readJsonb(insert.values.reasons)
    expect(reasonValue(reasons, 'canonical', 'decision_status')).toBeNull()
    expect(reasonValue(reasons, 'canonical', 'decision_absent')).toBe('not_processed')
    expect(reasonValue(reasons, 'canonical', 'scores_absent')).toBe(true)

    // No synthesized value anywhere in the item: no triage number reached a canonical field.
    const forbidden = [TRIAGE_URGENT, TRIAGE_IMPORTANT, STEP_B_URGENT, STEP_B_IMPORTANT]
    expect(forbidden).not.toContain(insert.values.urgency_score)
    expect(forbidden).not.toContain(insert.values.importance_score)
    expect(forbidden).not.toContain(insert.values.rank_score)
    expect(reasonValue(reasons, 'canonical', 'urgency_band')).toBeUndefined()
    expect(reasonValue(reasons, 'canonical', 'importance_band')).toBeUndefined()
    expect(reasonValue(reasons, 'canonical', 'final_hat_id')).toBeUndefined()
    // No hat move, so nothing is retired on another hat.
    expect(harness.updates).toHaveLength(0)
  })

  it('treats decision_status "skipped" exactly like a missing row', async () => {
    const harness = await compileWith({
      prepared_email_brief: [briefRow()],
      email_lane_d_result: [
        laneDRow({
          decision_status: 'skipped',
          final_hat_id: null,
          urgency_score: null,
          urgency_band: null,
          importance_score: null,
          importance_band: null,
        }),
      ],
    })

    const [insert] = harness.feedInserts()
    expect(insert.values.urgency_score).toBe(0)
    expect(insert.values.importance_score).toBe(0)
    expect(insert.values.rank_score).toBe(0)
    expect(insert.values.state).toBe('stale')
    expect(insert.values.hat_id).toBe(COMPILE_HAT)

    const reasons = readJsonb(insert.values.reasons)
    expect(reasonValue(reasons, 'canonical', 'decision_status')).toBe('skipped')
    expect(reasonValue(reasons, 'canonical', 'decision_absent')).toBe('skipped')
    expect(reasonValue(reasons, 'canonical', 'scores_absent')).toBe(true)
  })

  it('reports a complete row without a hat or scores as incomplete rather than half-copying it', async () => {
    const harness = await compileWith({
      prepared_email_brief: [briefRow()],
      email_lane_d_result: [laneDRow({ final_hat_id: null })],
    })

    const [insert] = harness.feedInserts()
    expect(insert.values.hat_id).toBe(COMPILE_HAT)
    expect(insert.values.urgency_score).toBe(0)
    expect(insert.values.importance_score).toBe(0)
    expect(insert.values.state).toBe('stale')

    const reasons = readJsonb(insert.values.reasons)
    expect(reasonValue(reasons, 'canonical', 'decision_status')).toBe('complete')
    expect(reasonValue(reasons, 'canonical', 'decision_absent')).toBe('incomplete')
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Batching
 * ------------------------------------------------------------------------------------------- */

/* ------------------------------------------------------------------------------------------- *
 * Duplicate collapse (decided 2026-08-13, "Candidate 3")
 *
 * Lane A writes `dedup_fingerprint` + `dedup_status` on every qualification and nothing consumed
 * them; 36.7% of KEEP mail is flagged duplicate
 * (`docs/email-inbound/findings/triage-quality-2026-08-10.md` §Candidate 3). The feed collapses
 * those into one object with multiple sources — collapse-with-count, never hide.
 * ------------------------------------------------------------------------------------------- */

const DUP_A = '00000000-0000-4000-8000-000000000031'
const DUP_B = '00000000-0000-4000-8000-000000000032'
const FINGERPRINT = 'fp-sender-subject-body'

function qualificationRow(emailId: string, overrides: Row = {}): Row {
  return {
    id: `qual-${emailId}`,
    tenant_id: TENANT,
    email_id: emailId,
    dedup_fingerprint: FINGERPRINT,
    dedup_status: 'duplicate',
    source_provider: 'google',
    source_account_id: 'acct-google',
    processed_at: new Date('2026-08-09T10:00:00Z'),
    created_at: new Date('2026-08-09T10:00:00Z'),
    ...overrides,
  }
}

function dedupReasons(insert: InsertRecord): Array<Row> {
  return readJsonb(insert.values.reasons).filter((reason) => reason.type === 'dedup')
}

function dedupValue(insert: InsertRecord, key: string): unknown {
  return reasonValue(readJsonb(insert.values.reasons), 'dedup', key)
}

/** Two occurrences of the same fingerprint; DUP_B is the newer one, so DUP_B is the primary. */
async function compileDuplicatePair(
  options: {
    briefOverridesA?: Row
    briefOverridesB?: Row
    qualificationA?: Row
    qualificationB?: Row
  } = {}
) {
  return compileWith({
    prepared_email_brief: [
      briefRow(DUP_A, {
        received_at: new Date('2026-08-09T09:00:00Z'),
        ...(options.briefOverridesA ?? {}),
      }),
      briefRow(DUP_B, {
        received_at: new Date('2026-08-09T11:00:00Z'),
        ...(options.briefOverridesB ?? {}),
      }),
    ],
    email_lane_d_result: [
      laneDRow({ id: 'lane-d-a', email_id: DUP_A }),
      laneDRow({ id: 'lane-d-b', email_id: DUP_B }),
    ],
    email_qualification: [
      qualificationRow(DUP_A, options.qualificationA ?? {}),
      qualificationRow(DUP_B, options.qualificationB ?? {}),
    ],
  })
}

describe('PreparedFeedService compile — duplicate collapse', () => {
  it('collapses two same-fingerprint messages into one primary with a count of 2', async () => {
    const harness = await compileDuplicatePair()
    const inserts = harness.feedInserts()
    expect(inserts).toHaveLength(2)

    const [older, newer] = inserts
    expect(older.values.source_id).toBe(DUP_A)
    expect(newer.values.source_id).toBe(DUP_B)

    // The NEWEST occurrence is the primary and carries the whole group.
    expect(dedupValue(newer, 'role')).toBe('primary')
    expect(dedupValue(newer, 'fingerprint')).toBe(FINGERPRINT)
    expect(dedupValue(newer, 'duplicate_count')).toBe(2)

    const occurrences = dedupValue(newer, 'occurrences') as Array<Row>
    expect(occurrences).toHaveLength(2)
    expect(occurrences.map((entry) => entry.email_id)).toEqual([DUP_B, DUP_A])
    expect(occurrences[0].received_at).toBe('2026-08-09T11:00:00.000Z')
    expect(occurrences[1].received_at).toBe('2026-08-09T09:00:00.000Z')
    expect(occurrences[0].source_provider).toBe('google')
    expect(occurrences[0].source_account_id).toBe('acct-google')
  })

  it('marks the non-primary occurrence collapsed_into the primary instead of hiding it', async () => {
    const harness = await compileDuplicatePair()
    const [older] = harness.feedInserts()

    expect(dedupValue(older, 'role')).toBe('collapsed_into')
    expect(dedupValue(older, 'collapsed_into')).toBe(DUP_B)
    expect(dedupValue(older, 'fingerprint')).toBe(FINGERPRINT)
    expect(dedupValue(older, 'duplicate_count')).toBe(2)
    // A non-primary carries the back-reference, not a second copy of the group payload.
    expect(dedupValue(older, 'occurrences')).toBeUndefined()
    expect(dedupValue(older, 'sources')).toBeUndefined()
  })

  it('leaves canonical membership to Lane D — a collapsed occurrence keeps its own decision', async () => {
    // D4 invariant 2: collapse is presentation and ordering only. The non-primary row is still
    // materialized, still 'ready', still carries its own canonical scores and hat.
    const harness = await compileDuplicatePair()
    const [older, newer] = harness.feedInserts()

    for (const insert of [older, newer]) {
      expect(insert.values.state).toBe('ready')
      expect(insert.values.hat_id).toBe(CANONICAL_HAT)
      expect(insert.values.urgency_score).toBe(12.5)
      expect(insert.values.importance_score).toBe(7.25)
      expect(reasonValue(readJsonb(insert.values.reasons), 'canonical', 'decision_status')).toBe(
        'complete'
      )
    }
    // The conflict branch persists the collapse too, so a recompile cannot lose the marking.
    expect(reasonValue(readJsonb(older.updateSet.reasons), 'dedup', 'role')).toBe('collapsed_into')
    expect(reasonValue(readJsonb(newer.updateSet.reasons), 'dedup', 'role')).toBe('primary')
  })

  it('groups per tenant + fingerprint, so a cross-provider duplicate lists both sources', async () => {
    const harness = await compileDuplicatePair({
      briefOverridesB: { source_provider: 'microsoft', source_account_id: 'acct-microsoft' },
      qualificationB: { source_provider: 'microsoft', source_account_id: 'acct-microsoft' },
    })
    const [older, newer] = harness.feedInserts()

    expect(dedupValue(newer, 'role')).toBe('primary')
    expect(dedupValue(newer, 'sources')).toEqual(['google', 'microsoft'])
    expect(dedupValue(newer, 'duplicate_count')).toBe(2)
    expect(dedupValue(older, 'collapsed_into')).toBe(DUP_B)

    const occurrences = dedupValue(newer, 'occurrences') as Array<Row>
    expect(occurrences.map((entry) => entry.source_provider)).toEqual(['microsoft', 'google'])
    expect(occurrences.map((entry) => entry.source_account_id)).toEqual([
      'acct-microsoft',
      'acct-google',
    ])
  })

  it('leaves distinct fingerprints untouched', async () => {
    const harness = await compileDuplicatePair({
      qualificationB: { dedup_fingerprint: 'fp-something-else' },
    })

    for (const insert of harness.feedInserts()) {
      expect(dedupReasons(insert)).toEqual([])
    }
  })

  it('never groups a null fingerprint — each such mail stays its own object', async () => {
    const harness = await compileDuplicatePair({
      qualificationA: { dedup_fingerprint: null },
      qualificationB: { dedup_fingerprint: null },
    })

    for (const insert of harness.feedInserts()) {
      expect(dedupReasons(insert)).toEqual([])
    }
  })

  it('never groups dedup_status "unknown"', async () => {
    // Lane A writes 'unknown' when it could not establish the verdict; that is not evidence of a
    // duplicate, even though the fingerprint on both rows is identical.
    const harness = await compileDuplicatePair({
      qualificationA: { dedup_status: 'unknown' },
      qualificationB: { dedup_status: 'unknown' },
    })

    for (const insert of harness.feedInserts()) {
      expect(dedupReasons(insert)).toEqual([])
    }
  })

  it('still groups when Lane A stamped the first arrival "unique" and the copy "duplicate"', async () => {
    const harness = await compileDuplicatePair({
      qualificationA: { dedup_status: 'unique' },
      qualificationB: { dedup_status: 'duplicate' },
    })
    const [older, newer] = harness.feedInserts()

    expect(dedupValue(newer, 'role')).toBe('primary')
    expect(dedupValue(older, 'role')).toBe('collapsed_into')
  })

  it('collapses gate-blocked mail too, without promoting it out of stale', async () => {
    const harness = await compileWith({
      prepared_email_brief: [
        legacyBlockedBriefRow(DUP_A),
        briefRow(DUP_B, { received_at: new Date('2026-08-09T11:00:00Z') }),
      ],
      email_lane_d_result: [],
      email_qualification: [qualificationRow(DUP_A), qualificationRow(DUP_B)],
    })
    const [older, newer] = harness.feedInserts()

    expect(older.values.state).toBe('stale')
    expect(newer.values.state).toBe('stale')
    expect(dedupValue(older, 'collapsed_into')).toBe(DUP_B)
    expect(dedupValue(newer, 'duplicate_count')).toBe(2)
    // Absence of a canonical decision is still reported; collapse did not overwrite it.
    expect(reasonValue(readJsonb(older.values.reasons), 'canonical', 'decision_absent')).toBe(
      'not_processed'
    )
  })

  it('issues one email_qualification query for the whole page, not one per row', async () => {
    const harness = await compileDuplicatePair()
    expect(harness.countSelects('email_qualification')).toBe(1)
  })
})

describe('PreparedFeedService compile — Lane-D read is batched', () => {
  it('issues one email_lane_d_result query for the whole page, not one per row', async () => {
    const emailIds = [
      '00000000-0000-4000-8000-000000000011',
      '00000000-0000-4000-8000-000000000012',
      '00000000-0000-4000-8000-000000000013',
    ]
    const harness = await compileWith({
      prepared_email_brief: emailIds.map((id) => briefRow(id)),
      email_lane_d_result: emailIds.map((id, index) =>
        laneDRow({
          id: `00000000-0000-4000-8000-00000000002${index}`,
          email_id: id,
          urgency_score: 10 + index,
          importance_score: 20 + index,
        })
      ),
    })

    expect(harness.feedInserts()).toHaveLength(3)
    expect(harness.countSelects('email_lane_d_result')).toBe(1)
    expect(harness.feedInserts().map((entry) => entry.values.urgency_score)).toEqual([10, 11, 12])
    expect(harness.feedInserts().map((entry) => entry.values.importance_score)).toEqual([
      20, 21, 22,
    ])
  })
})
