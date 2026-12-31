/**
 * Regression net for Lane D — the email business-decision service.
 *
 * Spec: docs/email-inbound/specs/agents/business-decide.md (`email_business_decide`).
 * Before this file, nothing in the repository imported EmailGateLaneDService, so the guard
 * order, the determinism requirement, the takeover-confidence formula and the safety property
 * in the spec's Prohibitions were entirely unguarded.
 *
 * These tests describe the behaviour of the code as it exists today, verified by running them.
 * They reach the private `buildDecision` through `previewDecision`, always passing `settings`
 * and `scope` explicitly so no call falls through to `getSettings` or `emailGateScopeService`.
 * No database is involved: the service is constructed with a table-dispatching fake Kysely.
 */
import type { Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'
import {
  EmailGateLaneDService,
  type EmailGateLaneDResult,
  type EmailGateLaneDSettings,
} from './EmailGateLaneDService'
import type { EmailGateScopeSettings } from './EmailGateScopeService'

const TENANT_ID = 'tenant-1'
const USER_ID = 'user-1'
const MESSAGE_ID = 'msg-1'
const SENDER = 'sender@example.com'

type Row = Record<string, unknown>

interface Fixture {
  messages: Row[]
  qualifications: Row[]
  semantics: Row[]
  hats: Row[]
  agents: Row[]
  contactPoints: Row[]
  /**
   * Rows the real outbound-history query in `getRelationshipSignals` would return.
   *
   * That query carries two raw-SQL predicates the fake cannot evaluate: the
   * `to_addrs ILIKE '%sender%'` recipient match and the `COALESCE(...) >= since` window, plus a
   * raw `ORDER BY COALESCE(...) DESC`. Tests therefore supply rows already filtered and already
   * ordered newest-first, exactly as Postgres would hand them over. The fake still applies the
   * structured predicates (tenant/user/deleted_at/direction/provider/mailbox) and the LIMIT, and
   * it counts the raw predicates so a regression that drops the sender or window filter is
   * visible — see 'keeps the raw sender and window predicates on the outbound history query'.
   */
  outbound: Row[]
}

interface QueryLog {
  tables: string[]
  outboundRawPredicateCounts: number[]
  outboundLimits: Array<number | null>
}

interface Filter {
  column: string
  op: string
  value: unknown
}

function columnOf(reference: string): string {
  const parts = reference.split('.')
  return parts.length > 1 ? parts[1] : reference
}

function matchesFilter(row: Row, filter: Filter, table: string): boolean {
  const column = columnOf(filter.column)
  const value = row[column]
  switch (filter.op) {
    case '=':
      return value === filter.value
    case '!=':
      return value !== filter.value
    case 'is':
      if (filter.value !== null) {
        throw new Error(`FakeDb: unsupported "is" comparison on "${table}.${column}"`)
      }
      return value === null || value === undefined
    default:
      throw new Error(`FakeDb: unsupported operator "${filter.op}" on "${table}.${column}"`)
  }
}

function timeOf(value: unknown): number {
  return value instanceof Date ? value.getTime() : 0
}

function byProcessedAtDesc(rows: Row[]): Row[] {
  return [...rows].sort((a, b) => timeOf(b.processed_at) - timeOf(a.processed_at))
}

/** Mirrors `ORDER BY display_name, name` (ascending, NULLs last as Postgres does for ASC). */
function compareNullableText(a: unknown, b: unknown): number {
  const left = typeof a === 'string' ? a : null
  const right = typeof b === 'string' ? b : null
  if (left === right) return 0
  if (left === null) return 1
  if (right === null) return -1
  return left < right ? -1 : 1
}

function sortAgents(rows: Row[]): Row[] {
  return [...rows].sort(
    (a, b) =>
      compareNullableText(a.display_name, b.display_name) || compareNullableText(a.name, b.name)
  )
}

class FakeQueryBuilder {
  private readonly filters: Filter[] = []
  private rawPredicates = 0
  private limitValue: number | null = null

  constructor(
    private readonly table: string,
    private readonly fixture: Fixture,
    private readonly log: QueryLog
  ) {}

  select(): this {
    return this
  }

  selectAll(): this {
    return this
  }

  orderBy(): this {
    return this
  }

  limit(value: number): this {
    this.limitValue = value
    return this
  }

  where(...args: unknown[]): this {
    // A single argument is a raw `sql` fragment or an expression callback; the fake counts it
    // rather than evaluating it.
    if (args.length === 1) {
      this.rawPredicates += 1
      return this
    }
    if (args.length === 3 && typeof args[0] === 'string' && typeof args[1] === 'string') {
      this.filters.push({ column: args[0], op: args[1], value: args[2] })
      return this
    }
    throw new Error(`FakeDb: unsupported where() shape on "${this.table}" (${args.length} args)`)
  }

  async execute(): Promise<Row[]> {
    return this.resolve()
  }

  async executeTakeFirst(): Promise<Row | undefined> {
    return this.resolve()[0]
  }

  private applyFilters(rows: Row[]): Row[] {
    return rows.filter((row) =>
      this.filters.every((filter) => matchesFilter(row, filter, this.table))
    )
  }

  private resolve(): Row[] {
    this.log.tables.push(this.table)
    switch (this.table) {
      case 'email_message':
        return this.applyFilters(this.fixture.messages)
      case 'email_message as em': {
        this.log.outboundRawPredicateCounts.push(this.rawPredicates)
        this.log.outboundLimits.push(this.limitValue)
        const rows = this.applyFilters(this.fixture.outbound)
        return this.limitValue == null ? rows : rows.slice(0, this.limitValue)
      }
      case 'email_qualification':
        return byProcessedAtDesc(this.applyFilters(this.fixture.qualifications))
      case 'email_semantic':
        return byProcessedAtDesc(this.applyFilters(this.fixture.semantics))
      case 'hats':
        return this.applyFilters(this.fixture.hats)
      case 'agent':
        return sortAgents(this.applyFilters(this.fixture.agents))
      case 'contact_point':
        return this.applyFilters(this.fixture.contactPoints)
      default:
        throw new Error(
          `FakeDb: no fixture handler for table "${this.table}" — the service reached a query ` +
            'this fake does not implement; returning empty would make a test pass for the wrong reason'
        )
    }
  }
}

function createFakeDb(overrides: Partial<Fixture> = {}) {
  const fixture: Fixture = {
    messages: [],
    qualifications: [],
    semantics: [],
    hats: [],
    agents: [],
    contactPoints: [],
    outbound: [],
    ...overrides,
  }
  const log: QueryLog = { tables: [], outboundRawPredicateCounts: [], outboundLimits: [] }
  const db = {
    selectFrom(table: string) {
      return new FakeQueryBuilder(table, fixture, log)
    },
    insertInto(table: string): never {
      throw new Error(`FakeDb: unexpected INSERT into "${table}" during a read-only decision`)
    },
    updateTable(table: string): never {
      throw new Error(`FakeDb: unexpected UPDATE of "${table}" during a read-only decision`)
    },
    deleteFrom(table: string): never {
      throw new Error(`FakeDb: unexpected DELETE from "${table}" during a read-only decision`)
    },
  }
  return { db: db as unknown as Kysely<Database>, fixture, log }
}

const BASE_SCOPE: EmailGateScopeSettings = {
  window: '180d',
  max_emails: 250,
  provider: 'all',
  mailbox_id: 'all',
  direction: 'all',
  spam_state: 'all',
  only_stale: false,
}

function makeSettings(overrides: Partial<EmailGateLaneDSettings> = {}): EmailGateLaneDSettings {
  const defaults = new EmailGateLaneDService(createFakeDb().db).getDefaultSettings()
  return { ...defaults, ...overrides }
}

function makeMessage(overrides: Row = {}): Row {
  return {
    id: MESSAGE_ID,
    tenant_id: TENANT_ID,
    user_id: USER_ID,
    thread_id: 'thread-1',
    subject: 'Quarterly planning',
    from_addr: { email: SENDER, name: 'Sender' },
    from_email_norm: SENDER,
    to_addrs: [{ email: 'me@example.com' }],
    direction: 'inbound',
    source_provider: 'google',
    source_account_id: 'acc-1',
    spam_state: 'done',
    received_at: new Date('2026-08-01T09:00:00.000Z'),
    sent_at: null,
    ingested_at: new Date('2026-08-01T09:01:00.000Z'),
    deleted_at: null,
    ...overrides,
  }
}

function makeQualification(overrides: Row = {}): Row {
  return {
    id: 'qual-1',
    tenant_id: TENANT_ID,
    email_id: MESSAGE_ID,
    gate_decision: 'keep_normal',
    trust_score: 80,
    relevance_hint_score: 60,
    reason_codes_json: [],
    relevance_components_json: {},
    processed_at: new Date('2026-08-01T09:05:00.000Z'),
    ...overrides,
  }
}

function makeSemantic(overrides: Row = {}): Row {
  return {
    id: 'sem-1',
    tenant_id: TENANT_ID,
    email_id: MESSAGE_ID,
    semantic_status: 'complete',
    semantic_relevance_score: 0.5,
    route_decision: 'normal',
    best_hat_id: 'hat-a',
    best_hat_score: 0.8,
    hat_scores_json: [{ hat_id: 'hat-a', score: 0.8 }],
    processed_at: new Date('2026-08-01T09:06:00.000Z'),
    ...overrides,
  }
}

function makeHat(id: string, name: string): Row {
  return { id, tenant_id: TENANT_ID, name }
}

function makeAgent(overrides: Row = {}): Row {
  return {
    id: 'agent-1',
    tenant_id: TENANT_ID,
    name: 'agent-one',
    display_name: 'Agent One',
    agent_key: 'agent_one',
    status: 'active',
    hat_id: 'hat-a',
    ...overrides,
  }
}

async function preview(
  fixture: Partial<Fixture> = {},
  settings: Partial<EmailGateLaneDSettings> = {},
  scope: EmailGateScopeSettings = BASE_SCOPE
): Promise<{ result: EmailGateLaneDResult; log: QueryLog }> {
  const { db, log } = createFakeDb({ messages: [makeMessage()], ...fixture })
  const service = new EmailGateLaneDService(db)
  const result = await service.previewDecision({
    tenantId: TENANT_ID,
    userId: USER_ID,
    messageId: MESSAGE_ID,
    settings: makeSettings(settings),
    scope,
  })
  return { result, log }
}

/** A fixture that reaches a `complete` decision: keep + Lane B complete + one hat + one agent. */
function completeFixture(overrides: Partial<Fixture> = {}): Partial<Fixture> {
  return {
    qualifications: [makeQualification()],
    semantics: [makeSemantic()],
    hats: [makeHat('hat-a', 'Strategy')],
    agents: [makeAgent()],
    ...overrides,
  }
}

/**
 * Weights that isolate one input: importance becomes `semantic_relevance_score * 100`, and
 * urgency (config v2, normalized to its achievable maximum) becomes
 * `thread_reciprocity_weight / (thread_reciprocity_weight + 0.38) * 100` when the thread has
 * prior outbound mail — 0.38 is the fixed bonus mass (reply 0.14 + transactional 0.16 +
 * invitation 0.08) that stays in the denominator.
 */
const ISOLATED_WEIGHTS: Partial<EmailGateLaneDSettings> = {
  lane_a_relevance_weight: 0,
  lane_a_trust_weight: 0,
  lane_b_semantic_weight: 1,
  relationship_weight: 0,
  sent_volume_weight: 0,
  thread_reciprocity_weight: 0,
}

/** Everything except `processed_at`, which is `new Date()` and legitimately differs per call. */
function withoutProcessedAt(result: EmailGateLaneDResult): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...result }
  delete copy.processed_at
  return copy
}

describe('EmailGateLaneDService.previewDecision', () => {
  // The spec's Prohibitions forbid any LLM/embedding/HTTP call from this agent. Any attempt to
  // reach the network during these tests fails loudly instead of silently succeeding.
  const fetchSpy = vi.fn(async (_input: unknown, _init?: unknown): Promise<never> => {
    throw new Error('Lane D attempted a network call')
  })
  const originalFetch = globalThis.fetch

  beforeEach(() => {
    fetchSpy.mockClear()
    globalThis.fetch = fetchSpy as unknown as typeof fetch
  })

  afterEach(() => {
    globalThis.fetch = originalFetch
  })

  it('throws when the message does not exist', async () => {
    await expect(preview({ messages: [] })).rejects.toThrow('Email not found')
  })

  describe('guard order (spec MUST, exactly this priority)', () => {
    it('guard 1: no Lane A row yields unavailable/missing_lane_a', async () => {
      const { result } = await preview({ qualifications: [], semantics: [makeSemantic()] })

      expect(result.decision_status).toBe('unavailable')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'missing_lane_a' })
      expect(result.takeover_status).toBe('unavailable')
      expect(result.takeover_confidence).toBeNull()
      expect(result.recommended_agent_id).toBeNull()
      expect(result.error_json).toEqual({ message: 'Lane A result missing' })
    })

    it('guard 1 beats guard 5: no Lane A and no Lane B reports missing_lane_a', async () => {
      const { result } = await preview({ qualifications: [], semantics: [] })

      expect(result.decision_status).toBe('unavailable')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'missing_lane_a' })
    })

    it('guard 2: a Lane A drop is skipped as lane_a_drop', async () => {
      const { result } = await preview({
        qualifications: [makeQualification({ gate_decision: 'drop' })],
        semantics: [makeSemantic()],
      })

      expect(result.decision_status).toBe('skipped')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'lane_a_drop' })
      expect(result.takeover_status).toBe('none')
      expect(result.takeover_reasons_json).toEqual([{ code: 'lane_a_drop_blocks', value: true }])
      expect(result.error_json).toBeNull()
    })

    it('guard 2 beats guard 5: drop wins over a missing Lane B row', async () => {
      const { result } = await preview({
        qualifications: [makeQualification({ gate_decision: 'drop' })],
        semantics: [],
      })

      expect(result.decision_trace_json).toEqual({ skip_reason: 'lane_a_drop' })
      expect(result.takeover_status).toBe('none')
    })

    it('guard 3: a Lane A quarantine is skipped as lane_a_quarantine with a deferred takeover', async () => {
      const { result } = await preview({
        qualifications: [makeQualification({ gate_decision: 'quarantine' })],
        semantics: [makeSemantic()],
      })

      expect(result.decision_status).toBe('skipped')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'lane_a_quarantine' })
      expect(result.takeover_status).toBe('deferred')
      expect(result.takeover_confidence).toBeNull()
      expect(result.takeover_reasons_json).toEqual([
        { code: 'lane_a_quarantine_blocks', value: true },
      ])
    })

    it('guard 3 beats guard 4: quarantine is also a non-keep state but reports lane_a_quarantine', async () => {
      const { result } = await preview({
        qualifications: [makeQualification({ gate_decision: 'quarantine' })],
        semantics: [],
      })

      expect(result.decision_trace_json).toEqual({ skip_reason: 'lane_a_quarantine' })
      // Guard 4 would have produced 'none'; guard 3 produces 'deferred'.
      expect(result.takeover_status).toBe('deferred')
    })

    it('guard 4: any non-keep state is skipped as lane_a_not_keep_state', async () => {
      const { result } = await preview({
        qualifications: [makeQualification({ gate_decision: 'needs_review' })],
        semantics: [makeSemantic()],
      })

      expect(result.decision_status).toBe('skipped')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'lane_a_not_keep_state' })
      expect(result.takeover_status).toBe('none')
      expect(result.takeover_reasons_json).toEqual([
        { code: 'lane_a_not_keep_state', value: 'needs_review' },
      ])
    })

    it.each(['keep_low', 'keep_normal', 'keep_high'])(
      'guard 4 lets %s through to a complete decision',
      async (gateDecision) => {
        const { result } = await preview(
          completeFixture({ qualifications: [makeQualification({ gate_decision: gateDecision })] })
        )

        expect(result.decision_status).toBe('complete')
      }
    )

    it('guard 5: a Lane B row that is not complete is skipped with a deferred takeover', async () => {
      const { result } = await preview({
        qualifications: [makeQualification()],
        semantics: [makeSemantic({ semantic_status: 'pending' })],
      })

      expect(result.decision_status).toBe('skipped')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'missing_lane_b_complete' })
      expect(result.takeover_status).toBe('deferred')
      expect(result.takeover_reasons_json).toEqual([
        { code: 'missing_lane_b_complete', value: 'pending' },
      ])
    })

    it('guard 5: a missing Lane B row reports a null status value', async () => {
      const { result } = await preview({ qualifications: [makeQualification()], semantics: [] })

      expect(result.decision_status).toBe('skipped')
      expect(result.takeover_status).toBe('deferred')
      expect(result.takeover_reasons_json).toEqual([
        { code: 'missing_lane_b_complete', value: null },
      ])
    })
  })

  describe('blocking flags', () => {
    it('lane_a_drop_blocks: false lets a drop past guard 2 into guard 4', async () => {
      const { result } = await preview(
        {
          qualifications: [makeQualification({ gate_decision: 'drop' })],
          semantics: [makeSemantic()],
        },
        { lane_a_drop_blocks: false }
      )

      // 'drop' is not a keep state, so the next guard that can fire is guard 4, never a
      // complete decision. The observable effect of the flag is the skip reason and the reasons
      // payload, not a different terminal outcome.
      expect(result.decision_status).toBe('skipped')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'lane_a_not_keep_state' })
      expect(result.takeover_reasons_json).toEqual([
        { code: 'lane_a_not_keep_state', value: 'drop' },
      ])
    })

    it('lane_a_quarantine_blocks: false lets a quarantine past guard 3 and drops the deferred takeover', async () => {
      const { result } = await preview(
        {
          qualifications: [makeQualification({ gate_decision: 'quarantine' })],
          semantics: [makeSemantic()],
        },
        { lane_a_quarantine_blocks: false }
      )

      expect(result.decision_status).toBe('skipped')
      expect(result.decision_trace_json).toEqual({ skip_reason: 'lane_a_not_keep_state' })
      // Guard 3 would have deferred; guard 4 reports 'none'.
      expect(result.takeover_status).toBe('none')
    })
  })

  describe('safety property (spec Prohibitions)', () => {
    // "Never emit `complete` when guard 5 fired — `deferred` takeover on degraded semantic input
    // is a safety property (no confident automation on thin evidence)."
    const degradedStatuses = ['pending', 'pending_retry', 'unavailable', 'skipped'] as const

    it.each(degradedStatuses)(
      'never emits complete for semantic_status=%s, and defers the takeover',
      async (semanticStatus) => {
        const { result } = await preview(
          completeFixture({
            semantics: [
              makeSemantic({
                semantic_status: semanticStatus,
                // Deliberately strong evidence everywhere else: only the semantic status is thin.
                semantic_relevance_score: 1,
                hat_scores_json: [{ hat_id: 'hat-a', score: 1 }],
              }),
            ],
          }),
          { ai_takeover_min_confidence: 0 }
        )

        expect(result.decision_status).not.toBe('complete')
        expect(result.decision_status).toBe('skipped')
        expect(result.decision_trace_json).toEqual({ skip_reason: 'missing_lane_b_complete' })
        expect(result.takeover_status).toBe('deferred')
        expect(result.takeover_confidence).toBeNull()
        expect(result.recommended_agent_id).toBeNull()
        expect(result.final_hat_id).toBeNull()
        expect(result.importance_score).toBeNull()
        expect(result.urgency_score).toBeNull()
      }
    )

    it('never emits complete when the Lane B row is missing entirely', async () => {
      const { result } = await preview(completeFixture({ semantics: [] }), {
        ai_takeover_min_confidence: 0,
      })

      expect(result.decision_status).toBe('skipped')
      expect(result.takeover_status).toBe('deferred')
      expect(result.takeover_confidence).toBeNull()
      expect(result.recommended_agent_id).toBeNull()
    })
  })

  describe('determinism (spec MUST)', () => {
    it('produces byte-identical output across repeated calls on the same rows', async () => {
      const fixture = completeFixture({
        contactPoints: [{ id: 'cp-1', tenant_id: TENANT_ID, type: 'email', value_norm: SENDER }],
        outbound: [
          {
            id: 'out-1',
            tenant_id: TENANT_ID,
            user_id: USER_ID,
            thread_id: 'thread-1',
            direction: 'outbound',
            deleted_at: null,
            sent_at: new Date('2026-07-30T08:00:00.000Z'),
            received_at: null,
            ingested_at: new Date('2026-07-30T08:00:01.000Z'),
            source_account_id: 'acc-1',
          },
        ],
      })
      const { db } = createFakeDb({ messages: [makeMessage()], ...fixture })
      const service = new EmailGateLaneDService(db)
      const call = () =>
        service.previewDecision({
          tenantId: TENANT_ID,
          userId: USER_ID,
          messageId: MESSAGE_ID,
          settings: makeSettings(),
          scope: BASE_SCOPE,
        })

      const first = await call()
      const second = await call()
      const third = await call()

      expect(first.decision_status).toBe('complete')
      // `processed_at` is `new Date()` and is the only field allowed to differ.
      expect(JSON.stringify(withoutProcessedAt(second))).toBe(
        JSON.stringify(withoutProcessedAt(first))
      )
      expect(JSON.stringify(withoutProcessedAt(third))).toBe(
        JSON.stringify(withoutProcessedAt(first))
      )
    })

    it('is a pure function of the stored rows plus settings: a second service over equal rows agrees', async () => {
      const [a, b] = await Promise.all([preview(completeFixture()), preview(completeFixture())])

      expect(a.result.decision_status).toBe('complete')
      expect(withoutProcessedAt(b.result)).toEqual(withoutProcessedAt(a.result))
      expect(b.result.config_hash).toBe(a.result.config_hash)
    })

    it('makes no network call while producing a complete decision', async () => {
      const { result } = await preview(completeFixture())

      expect(result.decision_status).toBe('complete')
      expect(fetchSpy).not.toHaveBeenCalled()
    })
  })

  describe('band boundaries', () => {
    // With ISOLATED_WEIGHTS, importance = semantic_relevance_score * 100.
    it.each([
      [0.7, 'high'],
      [0.699, 'normal'],
      [0.45, 'normal'],
      [0.449, 'low'],
    ])('importance %s maps to band %s', async (semanticScore, band) => {
      const { result } = await preview(
        completeFixture({
          semantics: [makeSemantic({ semantic_relevance_score: semanticScore })],
        }),
        ISOLATED_WEIGHTS
      )

      expect(result.importance_score).toBeCloseTo(Number(semanticScore) * 100, 6)
      expect(result.importance_band).toBe(band)
    })

    // With ISOLATED_WEIGHTS plus lane_b_semantic_weight 0, the normalized urgency is
    // weight / (weight + 0.38) * 100 whenever the current thread already has outbound mail
    // to the sender (0.38 = the fixed reply+transactional+invitation bonus mass).
    it.each([
      [0.887, 'high'],
      [0.88, 'normal'],
      [0.315, 'normal'],
      [0.3, 'low'],
    ])('urgency for thread_reciprocity_weight %s maps to band %s', async (weight, band) => {
      const { result } = await preview(
        completeFixture({
          semantics: [makeSemantic({ semantic_relevance_score: 0 })],
          outbound: [
            {
              id: 'out-1',
              tenant_id: TENANT_ID,
              user_id: USER_ID,
              thread_id: 'thread-1',
              direction: 'outbound',
              deleted_at: null,
              sent_at: new Date('2026-07-30T08:00:00.000Z'),
              received_at: null,
              ingested_at: null,
              source_account_id: 'acc-1',
            },
          ],
        }),
        {
          ...ISOLATED_WEIGHTS,
          lane_b_semantic_weight: 0,
          thread_reciprocity_weight: Number(weight),
        }
      )

      const expected = (Number(weight) / (Number(weight) + 0.38)) * 100
      expect(result.urgency_score).toBeCloseTo(expected, 1)
      expect(result.urgency_band).toBe(band)
    })
  })

  describe('hat scoring and selection', () => {
    it('sorts candidates by final_score descending, caps at four and drops entries without a hat_id', async () => {
      const { result } = await preview(
        completeFixture({
          hats: [
            makeHat('hat-a', 'Strategy'),
            makeHat('hat-b', 'Finance'),
            makeHat('hat-c', 'Legal'),
            makeHat('hat-d', 'Product'),
            makeHat('hat-e', 'Support'),
          ],
          semantics: [
            makeSemantic({
              hat_scores_json: [
                { hat_id: 'hat-c', score: 0.5 },
                { hat_id: null, score: 0.99 },
                { hat_id: 'hat-a', score: 0.9 },
                { hat_id: 'hat-e', score: 0.1 },
                { score: 0.95 },
                { hat_id: 'hat-b', score: 0.7 },
                { hat_id: 'hat-d', score: 0.3 },
              ],
            }),
          ],
        })
      )

      const candidates = result.top_hat_candidates_json
      expect(candidates.map((candidate) => candidate.hat_id)).toEqual([
        'hat-a',
        'hat-b',
        'hat-c',
        'hat-d',
      ])
      const scores = candidates.map((candidate) => Number(candidate.final_score))
      expect(scores).toEqual([...scores].sort((a, b) => b - a))
      expect(result.final_hat_id).toBe('hat-a')
      expect(result.final_hat_score).toBe(candidates[0].final_score)
      expect(result.metadata_json.top_hat_count).toBe(4)
      expect(result.metadata_json.final_hat_name).toBe('Strategy')
    })

    it('resolves hat names from the hats table and falls back to the Lane B name, then "Unknown hat"', async () => {
      const { result } = await preview(
        completeFixture({
          hats: [makeHat('hat-a', 'Strategy')],
          semantics: [
            makeSemantic({
              hat_scores_json: [
                { hat_id: 'hat-a', score: 0.9 },
                { hat_id: 'hat-b', score: 0.8, hat_name: 'Lane B name' },
                { hat_id: 'hat-c', score: 0.7 },
              ],
            }),
          ],
        })
      )

      expect(result.top_hat_candidates_json.map((candidate) => candidate.hat_name)).toEqual([
        'Strategy',
        'Lane B name',
        'Unknown hat',
      ])
    })

    it('emits no hats and no final hat when Lane B produced no hat scores', async () => {
      const { result } = await preview(
        completeFixture({ semantics: [makeSemantic({ hat_scores_json: [] })] })
      )

      expect(result.decision_status).toBe('complete')
      expect(result.top_hat_candidates_json).toEqual([])
      expect(result.final_hat_id).toBeNull()
      expect(result.final_hat_score).toBeNull()
      expect(result.metadata_json.final_hat_name).toBeNull()
    })

    it('clamps final_hat_score to 1 while the candidate keeps its uncapped score', async () => {
      const { result } = await preview(
        completeFixture({
          semantics: [
            makeSemantic({
              semantic_relevance_score: 1,
              hat_scores_json: [{ hat_id: 'hat-a', score: 1 }],
            }),
          ],
        }),
        { lane_b_semantic_weight: 2 }
      )

      // Candidate score is clamped to 1.5 inside the candidate list, but final_hat_score clamps
      // to 1 — the two fields legitimately disagree above 1.
      expect(Number(result.top_hat_candidates_json[0].final_score)).toBeGreaterThan(1)
      expect(result.final_hat_score).toBe(1)
    })

    it.each([
      ['suppress', 0.2],
      ['hold', 0.1],
      ['normal', 0],
      ['priority', 0],
    ])('route_decision %s applies exclusion penalty %s', async (routeDecision, penalty) => {
      const { result } = await preview(
        completeFixture({
          semantics: [makeSemantic({ route_decision: routeDecision })],
        }),
        { exclusion_penalty_weight: 0.2 }
      )

      const scoring = result.decision_trace_json.scoring as Record<string, unknown>
      expect(scoring.exclusion_penalty).toBe(penalty)
    })

    it('subtracts the full penalty from importance on suppress and half of it on hold', async () => {
      const [suppressed, held, plain] = await Promise.all([
        preview(
          completeFixture({ semantics: [makeSemantic({ route_decision: 'suppress' })] }),
          ISOLATED_WEIGHTS
        ),
        preview(
          completeFixture({ semantics: [makeSemantic({ route_decision: 'hold' })] }),
          ISOLATED_WEIGHTS
        ),
        preview(completeFixture(), ISOLATED_WEIGHTS),
      ])

      // importance = (semantic * 1 - penalty) * 100, with semantic 0.5 and weight 0.2.
      expect(plain.result.importance_score).toBeCloseTo(50, 6)
      expect(held.result.importance_score).toBeCloseTo(40, 6)
      expect(suppressed.result.importance_score).toBeCloseTo(30, 6)
    })
  })

  describe('takeover suggestion', () => {
    const strongSemantic = makeSemantic({
      semantic_relevance_score: 0.95,
      hat_scores_json: [{ hat_id: 'hat-a', score: 0.95 }],
    })

    it('ai_takeover_enabled: false yields status none, no confidence and no agent', async () => {
      const { result } = await preview(completeFixture(), { ai_takeover_enabled: false })

      expect(result.decision_status).toBe('complete')
      expect(result.takeover_status).toBe('none')
      expect(result.takeover_confidence).toBeNull()
      expect(result.recommended_agent_id).toBeNull()
      expect(result.takeover_reasons_json).toEqual([])
    })

    it('no active agents yields unavailable/no_active_agents and leaves recommended_agent_id null', async () => {
      const { result } = await preview(completeFixture({ agents: [] }))

      expect(result.decision_status).toBe('complete')
      expect(result.takeover_status).toBe('unavailable')
      expect(result.takeover_reasons_json).toEqual([{ code: 'no_active_agents', value: true }])
      // The confidence is still computed and returned even though no agent can act on it.
      expect(result.takeover_confidence).not.toBeNull()
      expect(result.recommended_agent_id).toBeNull()
    })

    it('ignores agents that are not active for this tenant', async () => {
      const { result } = await preview(
        completeFixture({
          agents: [
            makeAgent({ id: 'agent-disabled', status: 'disabled' }),
            makeAgent({ id: 'agent-other-tenant', tenant_id: 'tenant-2' }),
          ],
        })
      )

      expect(result.takeover_status).toBe('unavailable')
      expect(result.recommended_agent_id).toBeNull()
    })

    it('reports no_active_agents when there is no hat candidate, even though agents are active', async () => {
      // Current behaviour, not a spec requirement: `bestAgent` is only looked up when a primary
      // hat exists, so a hat-less decision is reported with the no_active_agents reason code even
      // though an active agent is present. See the report note on this reason-code naming.
      const { result } = await preview(
        completeFixture({ semantics: [makeSemantic({ hat_scores_json: [] })] })
      )

      expect(result.takeover_status).toBe('unavailable')
      expect(result.takeover_reasons_json).toEqual([{ code: 'no_active_agents', value: true }])
    })

    it('suggests when confidence clears the threshold on a non-suppressed route', async () => {
      const fixture = completeFixture({ semantics: [strongSemantic] })
      const probe = await preview(fixture)
      const confidence = probe.result.takeover_confidence
      expect(confidence).not.toBeNull()

      const { result } = await preview(fixture, {
        ai_takeover_min_confidence: Number(confidence) - 0.0001,
      })

      expect(result.takeover_confidence).toBe(confidence)
      expect(result.takeover_status).toBe('suggested')
      expect(result.recommended_agent_id).toBe('agent-1')
      expect(result.takeover_reasons_json).toEqual([{ code: 'matched_agent', value: 'Agent One' }])
    })

    it('defers when confidence falls just below the threshold', async () => {
      const fixture = completeFixture({ semantics: [strongSemantic] })
      const probe = await preview(fixture)
      const confidence = Number(probe.result.takeover_confidence)

      const { result } = await preview(fixture, {
        ai_takeover_min_confidence: confidence + 0.0001,
      })

      expect(result.takeover_confidence).toBe(confidence)
      expect(result.takeover_status).toBe('deferred')
      // A deferred suggestion still names the agent it would have suggested.
      expect(result.recommended_agent_id).toBe('agent-1')
    })

    it('never suggests on a suppressed route even when confidence clears the threshold', async () => {
      const { result } = await preview(
        completeFixture({
          semantics: [
            makeSemantic({
              semantic_relevance_score: 0.95,
              route_decision: 'suppress',
              hat_scores_json: [{ hat_id: 'hat-a', score: 0.95 }],
            }),
          ],
        }),
        { ai_takeover_min_confidence: 0.1 }
      )

      expect(Number(result.takeover_confidence)).toBeGreaterThanOrEqual(0.1)
      expect(result.takeover_status).toBe('deferred')
    })

    it('computes confidence as 0.55*importance + 0.2*urgency + 0.25*hat score, to four decimals', async () => {
      const { result } = await preview(completeFixture({ semantics: [strongSemantic] }))

      const importance = Number(result.importance_score)
      const urgency = Number(result.urgency_score)
      const hatScore = Math.min(Number(result.top_hat_candidates_json[0].final_score), 1)
      const expected = Number(
        ((importance / 100) * 0.55 + (urgency / 100) * 0.2 + hatScore * 0.25).toFixed(4)
      )

      // importance/urgency are read back rounded to 2 dp, so allow that rounding in the check.
      expect(Number(result.takeover_confidence)).toBeCloseTo(expected, 4)
    })

    it('selects the agent whose hat_id matches the primary hat', async () => {
      const { result } = await preview(
        completeFixture({
          hats: [makeHat('hat-a', 'Strategy'), makeHat('hat-b', 'Finance')],
          semantics: [
            makeSemantic({
              hat_scores_json: [
                { hat_id: 'hat-b', score: 0.9 },
                { hat_id: 'hat-a', score: 0.2 },
              ],
            }),
          ],
          agents: [
            makeAgent({ id: 'agent-a', name: 'agent-a', display_name: 'Agent A', hat_id: 'hat-a' }),
            makeAgent({ id: 'agent-b', name: 'agent-b', display_name: 'Agent B', hat_id: 'hat-b' }),
          ],
        }),
        { ai_takeover_min_confidence: 0 }
      )

      expect(result.final_hat_id).toBe('hat-b')
      expect(result.recommended_agent_id).toBe('agent-b')
      expect(result.takeover_reasons_json).toEqual([{ code: 'matched_agent', value: 'Agent B' }])
    })

    it('falls back to the first active agent when none owns the primary hat', async () => {
      const { result } = await preview(
        completeFixture({
          hats: [makeHat('hat-a', 'Strategy')],
          agents: [
            makeAgent({ id: 'agent-z', name: 'agent-z', display_name: 'Zeta', hat_id: 'hat-x' }),
            makeAgent({ id: 'agent-c', name: 'agent-c', display_name: 'Alpha', hat_id: 'hat-y' }),
          ],
        }),
        { ai_takeover_min_confidence: 0 }
      )

      // agentRows is ordered by display_name, so 'Alpha' is agentRows[0]. The suggestion names an
      // agent that does not own the matched hat at all.
      expect(result.final_hat_id).toBe('hat-a')
      expect(result.recommended_agent_id).toBe('agent-c')
      expect(result.takeover_reasons_json).toEqual([{ code: 'matched_agent', value: 'Alpha' }])
      expect(result.takeover_status).toBe('suggested')
    })
  })

  describe('relationship signals', () => {
    it('derives the relationship score from contact match, outbound volume, threads and reciprocity', async () => {
      const { result, log } = await preview(
        completeFixture({
          contactPoints: [{ id: 'cp-1', tenant_id: TENANT_ID, type: 'email', value_norm: SENDER }],
          outbound: [
            {
              id: 'out-1',
              tenant_id: TENANT_ID,
              user_id: USER_ID,
              thread_id: 'thread-1',
              direction: 'outbound',
              deleted_at: null,
              sent_at: new Date('2026-07-30T08:00:00.000Z'),
              received_at: null,
              ingested_at: null,
              source_account_id: 'acc-1',
            },
            {
              id: 'out-2',
              tenant_id: TENANT_ID,
              user_id: USER_ID,
              thread_id: 'thread-2',
              direction: 'outbound',
              deleted_at: null,
              sent_at: new Date('2026-07-20T08:00:00.000Z'),
              received_at: null,
              ingested_at: null,
              source_account_id: 'acc-1',
            },
          ],
        })
      )

      // 0.32 (known sender) + 2*0.12 (outbound) + 2*0.10 (threads) + 0.18 (same thread) = 0.94
      expect(result.relationship_signals_json).toEqual({
        sender_email: SENDER,
        sender_known: true,
        prior_outbound_count: 2,
        reciprocal_thread_count: 2,
        current_thread_has_prior_outbound: true,
        last_outbound_at: '2026-07-30T08:00:00.000Z',
        sampled_sent_count: 2,
        relationship_score: 0.94,
        sent_reference_scope: {
          window: '90d',
          max_emails: 500,
          mailbox_id: 'all',
          provider: 'all',
        },
        lane_a_thread_context: false,
      })
      expect(log.tables).toContain('contact_point')
    })

    it('skips the sender history entirely when the message has no resolvable sender address', async () => {
      const { db, log } = createFakeDb({
        messages: [makeMessage({ from_email_norm: null, from_addr: null })],
        ...completeFixture(),
      })
      const service = new EmailGateLaneDService(db)
      const result = await service.previewDecision({
        tenantId: TENANT_ID,
        userId: USER_ID,
        messageId: MESSAGE_ID,
        settings: makeSettings(),
        scope: BASE_SCOPE,
      })

      expect(result.relationship_signals_json.sender_email).toBeNull()
      expect(result.relationship_signals_json.relationship_score).toBe(0)
      expect(log.tables).not.toContain('email_message as em')
      expect(log.tables).not.toContain('contact_point')
    })

    it('keeps the raw sender and window predicates on the outbound history query', async () => {
      // The sender ILIKE match and the scope window are raw SQL and cannot be evaluated by the
      // fake, so this asserts they are still issued: two raw predicates for a bounded window.
      const bounded = await preview(completeFixture())
      expect(bounded.log.outboundRawPredicateCounts).toEqual([2])
      expect(bounded.log.outboundLimits).toEqual([500])

      // With window 'all' there is no `since`, so only the sender predicate remains.
      const unbounded = await preview(completeFixture(), {
        sent_reference_window: 'all',
        sent_reference_max_emails: 250,
      })
      expect(unbounded.log.outboundRawPredicateCounts).toEqual([1])
      expect(unbounded.log.outboundLimits).toEqual([250])
    })

    it('reports lane_a_thread_context from the Lane A relevance components', async () => {
      const { result } = await preview(
        completeFixture({
          qualifications: [
            makeQualification({ relevance_components_json: { thread_bonus: 0.15 } }),
          ],
        })
      )

      expect(result.relationship_signals_json.lane_a_thread_context).toBe(true)
    })
  })

  describe('transparency (spec: every score explainable via decision_trace_json)', () => {
    it('carries the Lane A inputs, the Lane B inputs, the relationship signals and the scoring breakdown', async () => {
      const { result } = await preview(
        completeFixture({
          qualifications: [makeQualification({ trust_score: 71, relevance_hint_score: 64 })],
          semantics: [
            makeSemantic({
              route_decision: 'hold',
              semantic_relevance_score: 0.62,
              best_hat_id: 'hat-a',
              best_hat_score: 0.81,
            }),
          ],
        })
      )

      expect(result.decision_status).toBe('complete')
      expect(result.decision_trace_json.lane_a).toEqual({
        gate_decision: 'keep_normal',
        trust_score: 71,
        relevance_hint_score: 64,
      })
      expect(result.decision_trace_json.lane_b).toEqual({
        route_decision: 'hold',
        semantic_relevance_score: 0.62,
        best_hat_id: 'hat-a',
        best_hat_score: 0.81,
      })
      expect(result.decision_trace_json.relationship).toEqual(result.relationship_signals_json)
      const scoring = result.decision_trace_json.scoring as Record<string, unknown>
      expect(scoring.exclusion_penalty).toBe(0.1)
      expect(scoring.urgency_score).toBe(result.urgency_score)
      expect(scoring.importance_score).toBe(result.importance_score)
      // v2 transparency: the normalization inputs are part of the trace.
      expect(scoring.urgency_achievable_max).toBeGreaterThan(0)
      expect(scoring.urgency_raw_mass).toBeTypeOf('number')
      expect(Object.keys(scoring).sort()).toEqual([
        'exclusion_penalty',
        'importance_score',
        'urgency_achievable_max',
        'urgency_raw_mass',
        'urgency_score',
      ])
      expect(Object.keys(result.decision_trace_json).sort()).toEqual([
        'lane_a',
        'lane_b',
        'relationship',
        'scoring',
      ])
    })

    it('stamps the lane version, config version and a settings-derived config hash', async () => {
      const { db } = createFakeDb({ messages: [makeMessage()], ...completeFixture() })
      const service = new EmailGateLaneDService(db)
      const settings = makeSettings()
      const result = await service.previewDecision({
        tenantId: TENANT_ID,
        userId: USER_ID,
        messageId: MESSAGE_ID,
        settings,
        scope: BASE_SCOPE,
      })

      expect(result.lane_version).toBe('lane_d.v1')
      expect(result.config_version).toBe('email_gate_lane_d.v2')
      expect(result.config_hash).toBe(service.getConfigHash(service.getEffectiveSettings(settings)))

      const changed = await service.previewDecision({
        tenantId: TENANT_ID,
        userId: USER_ID,
        messageId: MESSAGE_ID,
        settings: makeSettings({ lane_b_semantic_weight: 0.44 }),
        scope: BASE_SCOPE,
      })
      expect(changed.config_hash).not.toBe(result.config_hash)
    })

    it('summarises the decision in metadata_json', async () => {
      const { result } = await preview(
        completeFixture({ semantics: [makeSemantic({ route_decision: 'priority' })] })
      )

      expect(result.metadata_json).toEqual({
        lane_b_route_decision: 'priority',
        lane_a_decision: 'keep_normal',
        top_hat_count: 1,
        final_hat_name: 'Strategy',
        final_hat_id: 'hat-a',
      })
      expect(result.error_json).toBeNull()
    })
  })
})
