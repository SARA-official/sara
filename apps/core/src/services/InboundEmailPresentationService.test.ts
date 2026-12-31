import type { Kysely } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import {
  inboundEmailMessageDetailSchema,
  inboundEmailMessagesSchema,
  inboundEmailSummarySchema,
} from '@sara/contracts'

import type { Database } from '../config/database'
import { readMailVerdictIntents } from './email-index/EmailVerdict'

vi.mock('./email-index/EmailVerdict', async (importOriginal) => ({
  ...await importOriginal<typeof import('./email-index/EmailVerdict')>(),
  readMailVerdictIntents: vi.fn(async () => []),
}))
import type { EmailGateLaneASettings } from './EmailGateLaneAService'
import type { EmailGateLaneBSettings } from './EmailGateLaneBService'
import type { EmailGateLaneDSettings } from './EmailGateLaneDService'
import {
  InboundEmailCursorError,
  InboundEmailPresentationService,
  decodeInboundEmailCursor,
  type InboundEmailSettingsSource,
} from './InboundEmailPresentationService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const USER = '22222222-2222-4222-8222-222222222222'
const HAT = '33333333-3333-4333-8333-333333333333'
const HAT_B = '44444444-4444-4444-8444-444444444444'
const AGENT = '55555555-5555-4555-8555-555555555555'
const ACCOUNT = '66666666-6666-4666-8666-666666666666'

/* ------------------------------------------------------------------------------------------- *
 * Fixtures
 * ------------------------------------------------------------------------------------------- */

type Row = Record<string, any>

function messageRow(overrides: Row = {}): Row {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    direction: 'inbound',
    received_at: new Date('2026-08-08T10:00:00.000Z'),
    from_addr: { email: 'sender@example.test', name: 'Header Name' },
    from_email_norm: 'sender@example.test',
    from_name: 'Header Name',
    subject: 'Quarterly numbers',
    snippet: 'Here are the numbers you asked for.',
    spam_state: 'done',
    rspamd_score: 1.5,
    rspamd_action: 'no action',
    ...overrides,
  }
}

function qualificationRow(overrides: Row = {}): Row {
  return {
    email_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    tenant_id: TENANT,
    lane_version: 'lane_a.v1',
    config_version: 'email_gate_lane_a.v1',
    config_hash: 'hash-a',
    extraction_status: 'complete',
    gate_decision: 'keep_high',
    trust_score: 80,
    trust_status: 'caution',
    relevance_hint_score: 72,
    rspamd_score: 1.5,
    rspamd_action: 'no action',
    auth_summary_json: {
      spf_result: 'pass',
      dkim_result: 'pass',
      dmarc_result: 'pass',
    },
    reason_codes_json: [
      { code: 'reply_thread', weight: 25, value: true },
      { code: 'rspamd_score', weight: -2, value: 1.5 },
    ],
    trust_components_json: { known_correspondent: 12, provider_operational: 0 },
    relevance_components_json: { reply_thread: 25 },
    body_excerpt: 'Here are the numbers you asked for.',
    error_json: null,
    processed_at: new Date('2026-08-08T10:00:05.000Z'),
    ...overrides,
  }
}

function semanticRow(overrides: Row = {}): Row {
  return {
    email_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    tenant_id: TENANT,
    lane_version: 'lane_b.v1',
    config_version: 'email_gate_lane_b.v1',
    config_hash: 'hash-b',
    semantic_status: 'complete',
    best_hat_id: HAT,
    best_hat_score: 0.81,
    hat_scores_json: [
      { hat_id: HAT, hat_name: 'Finance', score: 0.81 },
      { hat_id: HAT_B, hat_name: 'Legal', score: 0.44 },
    ],
    route_decision: 'priority',
    cluster_status: 'assigned',
    error_json: null,
    processed_at: new Date('2026-08-08T10:00:07.000Z'),
    ...overrides,
  }
}

function laneDRow(overrides: Row = {}): Row {
  return {
    email_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaa1',
    tenant_id: TENANT,
    lane_version: 'lane_d.v1',
    config_version: 'email_gate_lane_d.v1',
    config_hash: 'hash-d',
    decision_status: 'complete',
    final_hat_id: HAT,
    final_hat_score: 0.77,
    top_hat_candidates_json: [{ hat_id: HAT, hat_name: 'Finance', final_score: 0.77 }],
    importance_score: 0.72,
    importance_band: 'high',
    urgency_score: 0.51,
    urgency_band: 'normal',
    recommended_agent_id: AGENT,
    takeover_status: 'suggested',
    takeover_confidence: 0.71,
    takeover_reasons_json: [{ code: 'high_importance', value: true }],
    decision_trace_json: {},
    error_json: null,
    processed_at: new Date('2026-08-08T10:00:09.000Z'),
    ...overrides,
  }
}

function intakeSettings(overrides: Partial<EmailGateLaneASettings> = {}) {
  return {
    enabled: true,
    trust_drop_threshold: 15,
    trust_quarantine_threshold: 30,
    relevance_keep_high_threshold: 70,
    relevance_keep_normal_threshold: 35,
    salvage_min_relevance: 45,
    rspamd_score_multiplier: 1,
    rspamd_soft_reject_penalty: 5,
    rspamd_add_header_penalty: 8,
    rspamd_reject_penalty: 20,
    known_correspondent_trust_bonus: 12,
    reply_thread_relevance_bonus: 25,
    allow_salvage: true,
    include_auto_generated: true,
    bulk_band_enabled: true,
    sender_policy_deny_decisive: true,
    processing_lookback_days: 0,
    // Added when the abandoned-lease recovery window shipped. The fixture declares the whole
    // settings shape via `satisfies`, so a new field is a compile error here until it is listed -
    // the same maintenance a7b34a2c8 did for sender_policy_deny_decisive.
    abandoned_lease_recovery_days: 60,
    preview_limit: 50,
    ...overrides,
  } satisfies EmailGateLaneASettings
}

function topicSettings(overrides: Partial<EmailGateLaneBSettings> = {}) {
  return {
    enabled: true,
    embedding_provider: 'sentence_transformers',
    embedding_model: '',
    embedding_version: '2026-03-22',
    top_hat_count: 5,
    route_priority_threshold: 0.78,
    route_normal_threshold: 0.55,
    route_hold_threshold: 0.38,
    cluster_margin_threshold: 0.05,
    lane_a_keep_normal_bonus: 0.05,
    lane_a_keep_high_bonus: 0.1,
    known_sender_route_bonus: 0.05,
    reply_route_bonus: 0.08,
    invitation_route_bonus: 0.07,
    transactional_route_bonus: 0.06,
    assigned_cluster_bonus: 0,
    high_similarity_cluster_bonus: 0,
    high_similarity_threshold: 0.82,
    cold_outreach_penalty: 0.18,
    newsletter_penalty: 0.08,
    low_confidence_lane_a_penalty: 0.05,
    preview_limit: 50,
    ...overrides,
  } satisfies EmailGateLaneBSettings
}

function ratingSettings(overrides: Partial<EmailGateLaneDSettings> = {}) {
  return {
    enabled: true,
    preview_limit: 100,
    lane_a_relevance_weight: 0.35,
    lane_a_trust_weight: 0.12,
    lane_b_semantic_weight: 0.43,
    relationship_weight: 0.25,
    sent_volume_weight: 0.08,
    thread_reciprocity_weight: 0.12,
    exclusion_penalty_weight: 0.2,
    lane_a_drop_blocks: true,
    lane_a_quarantine_blocks: true,
    sent_reference_window: '90d',
    sent_reference_max_emails: 500,
    sent_reference_mailbox_mode: 'scope',
    sent_reference_mailbox_id: null,
    ai_takeover_enabled: true,
    ai_takeover_min_confidence: 0.68,
    ...overrides,
  } satisfies EmailGateLaneDSettings
}

/**
 * The hashes the fixture rows already carry, so an untouched fixture models "nothing has changed
 * since this message was rated". A test that wants drift overrides the stage it cares about.
 */
const CURRENT_HASHES = { intake: 'hash-a', topic: 'hash-b', rating: 'hash-d' } as const

function settingsSource(
  overrides: {
    intake?: Partial<EmailGateLaneASettings>
    topic?: Partial<EmailGateLaneBSettings>
    rating?: Partial<EmailGateLaneDSettings>
    hashes?: Partial<Record<'intake' | 'topic' | 'rating', string>>
  } = {}
): InboundEmailSettingsSource {
  const hashes = { ...CURRENT_HASHES, ...overrides.hashes }
  return {
    getIntakeSettings: vi.fn(async () => intakeSettings(overrides.intake)),
    getTopicSettings: vi.fn(async () => topicSettings(overrides.topic)),
    getRatingSettings: vi.fn(async () => ratingSettings(overrides.rating)),
    // Each lane hashes its own way (Lane D wraps the settings, Lane A and Lane B do not), so the
    // service must ask per stage rather than hash anything itself. The fake keeps that seam.
    getIntakeConfigHash: vi.fn(async () => hashes.intake),
    getTopicConfigHash: vi.fn(async () => hashes.topic),
    getRatingConfigHash: vi.fn(async () => hashes.rating),
  }
}

/* ------------------------------------------------------------------------------------------- *
 * Kysely fake
 *
 * Follows the convention of the sibling service tests (ProposalService, KnowledgeEmbeddingBatch):
 * a hand-rolled chainable object cast to `Kysely<Database>`. The `where` callbacks are actually
 * invoked against a recording expression builder so the keyset predicate is exercised rather than
 * skipped.
 * ------------------------------------------------------------------------------------------- */

interface Comparison {
  left: unknown
  op: unknown
  right: unknown
}

interface RecordedQuery {
  table: string
  comparisons: Comparison[]
  /** The subset of `comparisons` written as a direct `where(column, '=', value)` on the query. */
  equalities: Comparison[]
  limit: number | null
}

/**
 * Applies the direct equality predicates a fixture actually models. A predicate is only applied
 * when the fixture row carries that column, so fixtures stay free to omit columns (`tenant_id`,
 * `user_id`) that the assertion under test does not depend on.
 */
function matchesEqualities(row: Row, equalities: Comparison[]): boolean {
  return equalities.every((equality) => {
    if (typeof equality.left !== 'string') return true
    const column = equality.left.split('.').pop() as string
    if (!(column in row)) return true
    return row[column] === equality.right
  })
}

function recordingExpressionBuilder(comparisons: Comparison[]) {
  const builder: any = (left: unknown, op: unknown, right: unknown) => {
    comparisons.push({ left, op, right })
    return { kind: 'binary' }
  }
  builder.or = (items: unknown[]) => ({ kind: 'or', items })
  builder.and = (items: unknown[]) => ({ kind: 'and', items })
  builder.not = (item: unknown) => ({ kind: 'not', item })
  builder.exists = (item: unknown) => ({ kind: 'exists', item })
  builder.selectFrom = () => subqueryBuilder(comparisons)
  return builder
}

function subqueryBuilder(comparisons: Comparison[]) {
  const chain: any = {
    select: () => chain,
    whereRef: () => chain,
    where: (...args: unknown[]) => {
      if (args.length === 3) {
        comparisons.push({ left: args[0], op: args[1], right: args[2] })
      }
      return chain
    },
  }
  return chain
}

interface FakeDbTables {
  email_message?: Row[]
  email_qualification?: Row[]
  email_semantic?: Row[]
  email_lane_d_result?: Row[]
  hats?: Row[]
  agent?: Row[]
  integration_account?: Row[]
}

function fakeDb(tables: FakeDbTables) {
  const queries: RecordedQuery[] = []
  const selectFrom = vi.fn((rawTable: string) => {
    const table = rawTable.split(' as ')[0] as keyof FakeDbTables
    const recorded: RecordedQuery = { table, comparisons: [], equalities: [], limit: null }
    queries.push(recorded)

    const chain: any = {
      select: () => chain,
      selectAll: () => chain,
      innerJoin: () => chain,
      leftJoin: () => chain,
      orderBy: () => chain,
      limit: (value: number) => {
        recorded.limit = value
        return chain
      },
      where: (...args: unknown[]) => {
        if (typeof args[0] === 'function') {
          ;(args[0] as (eb: unknown) => unknown)(recordingExpressionBuilder(recorded.comparisons))
        } else if (args.length === 3) {
          const comparison = { left: args[0], op: args[1], right: args[2] }
          recorded.comparisons.push(comparison)
          if (args[1] === '=') recorded.equalities.push(comparison)
        }
        return chain
      },
      execute: vi.fn(async () =>
        (tables[table] ?? []).filter((row) => matchesEqualities(row, recorded.equalities))
      ),
      executeTakeFirst: vi.fn(
        async () =>
          (tables[table] ?? []).filter((row) => matchesEqualities(row, recorded.equalities))[0]
      ),
    }
    return chain
  })

  return {
    queries,
    selectFrom,
    db: { selectFrom } as unknown as Kysely<Database>,
    /** Every recorded query for a table, in call order. */
    for(table: keyof FakeDbTables) {
      return queries.filter((query) => query.table === table)
    },
  }
}

function connectedMailbox(): Row[] {
  return [{ id: ACCOUNT }]
}

function makeService(tables: FakeDbTables, source = settingsSource()) {
  const harness = fakeDb(tables)
  return { harness, service: new InboundEmailPresentationService(harness.db, source) }
}

/* ------------------------------------------------------------------------------------------- *
 * Rating absence — spec §5, D4 invariant 2
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailPresentationService rating absence', () => {
  it('reports rating: null with reason not_processed when no rating row exists', async () => {
    vi.mocked(readMailVerdictIntents).mockResolvedValueOnce([{
      id: String(messageRow().id),
      user_id: USER,
      verdict: { kind: 'customer_inquiry', deal_direction: 'owner_gets_paid',
        is_inquiry: true, inquiry_confidence: 0.96, intent: 'wants_to_buy_from_us',
        probability: 0.94, importance_override: null, status: 'complete' },
    }])
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_lane_d_result: [],
      integration_account: connectedMailbox(),
    })

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items[0].rating).toBeNull()
    expect(result.items[0].rating_absence).toEqual({
      reason: 'not_processed',
      source_status: null,
    })
    // The intake row said keep_high; the rating must not borrow it.
    expect(result.items[0].verdict).toBe('accepted')
    expect(result.items[0].intent).toMatchObject({
      kind: 'customer_inquiry', deal_direction: 'owner_gets_paid', is_inquiry: true, inquiry_confidence: 0.96,
    })
    expect(inboundEmailMessagesSchema.parse(result)).toBeTruthy()
  })

  it('D4 invariant 2 regression: decision_status "skipped" yields rating null with reason skipped, never a substituted band', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_lane_d_result: [
        laneDRow({
          decision_status: 'skipped',
          // A skipped row still carries these; they must not surface as a rating.
          importance_band: 'high',
          urgency_band: 'high',
        }),
      ],
      integration_account: connectedMailbox(),
    })

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items[0].rating).toBeNull()
    expect(result.items[0].rating_absence).toEqual({ reason: 'skipped', source_status: 'skipped' })
    expect(inboundEmailMessagesSchema.parse(result)).toBeTruthy()
  })

  it('reports reason unavailable when decision_status is unavailable', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_lane_d_result: [
        laneDRow({ decision_status: 'unavailable', importance_band: null, urgency_band: null }),
      ],
      integration_account: connectedMailbox(),
    })

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items[0].rating).toBeNull()
    expect(result.items[0].rating_absence).toEqual({
      reason: 'unavailable',
      source_status: 'unavailable',
    })
  })

  it('reports reason failed when the rating row recorded an error', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_lane_d_result: [
        laneDRow({ decision_status: 'unavailable', error_json: { message: 'Lane A missing' } }),
      ],
      integration_account: connectedMailbox(),
    })

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items[0].rating_absence).toEqual({
      reason: 'failed',
      source_status: 'unavailable',
    })
  })

  it('reports reason disabled when the rating stage is switched off and produced no row', async () => {
    const { service } = makeService(
      {
        email_message: [messageRow()],
        email_qualification: [qualificationRow()],
        email_lane_d_result: [],
        integration_account: connectedMailbox(),
      },
      settingsSource({ rating: { enabled: false } })
    )

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items[0].rating_absence).toEqual({ reason: 'disabled', source_status: null })
  })

  it('reports reason incomplete when a completed rating row carries no rating values', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_lane_d_result: [
        laneDRow({
          decision_status: 'complete',
          importance_band: null,
          importance_score: null,
          urgency_band: null,
          urgency_score: null,
          final_hat_id: null,
        }),
      ],
      integration_account: connectedMailbox(),
    })

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items[0].rating_absence).toEqual({
      reason: 'incomplete',
      source_status: 'complete',
    })
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Verdict mapping — the contract's only decision input is gate_decision
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailPresentationService verdict mapping', () => {
  const cases = [
    { gate_decision: 'keep_high', verdict: 'accepted', confidence: 'high' },
    { gate_decision: 'keep_normal', verdict: 'accepted', confidence: 'normal' },
    { gate_decision: 'keep_low', verdict: 'accepted', confidence: 'low' },
    { gate_decision: 'drop', verdict: 'blocked', confidence: null },
    { gate_decision: 'quarantine', verdict: 'held_back', confidence: null },
    { gate_decision: 'review_fallback', verdict: 'needs_review', confidence: null },
  ] as const

  for (const testCase of cases) {
    it(`maps gate_decision ${testCase.gate_decision} to ${testCase.verdict}`, async () => {
      const { service } = makeService({
        email_message: [messageRow()],
        email_qualification: [qualificationRow({ gate_decision: testCase.gate_decision })],
        email_lane_d_result: [laneDRow()],
        hats: [{ id: HAT, name: 'Finance' }],
        integration_account: connectedMailbox(),
      })

      const result = await service.listMessages({
        tenantId: TENANT,
        userId: USER,
        window: '7d',
        limit: 25,
      })

      expect(result.items[0].verdict).toBe(testCase.verdict)
      expect(result.items[0].confidence).toBe(testCase.confidence)
      expect(inboundEmailMessagesSchema.parse(result)).toBeTruthy()
    })
  }

  it('maps a message with no qualification row to unrated', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [],
      email_lane_d_result: [],
      integration_account: connectedMailbox(),
    })

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items[0].verdict).toBe('unrated')
    expect(result.items[0].confidence).toBeNull()
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Summary
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailPresentationService.getSummary', () => {
  it('counts every verdict in the window and resolves the window bounds', async () => {
    const { service } = makeService({
      email_message: [
        { id: 'm1' },
        { id: 'm2' },
        { id: 'm3' },
        { id: 'm4' },
        { id: 'm5' },
        { id: 'm6' },
      ],
      email_qualification: [
        qualificationRow({ email_id: 'm1', gate_decision: 'keep_high' }),
        qualificationRow({ email_id: 'm2', gate_decision: 'keep_low' }),
        qualificationRow({ email_id: 'm3', gate_decision: 'drop' }),
        qualificationRow({ email_id: 'm4', gate_decision: 'quarantine' }),
        qualificationRow({ email_id: 'm5', gate_decision: 'review_fallback' }),
      ],
      integration_account: connectedMailbox(),
    })

    const result = await service.getSummary({ tenantId: TENANT, userId: USER, window: '30d' })

    expect(result.total).toBe(6)
    expect(result.counts).toEqual({
      accepted: 2,
      blocked: 1,
      held_back: 1,
      needs_review: 1,
      unrated: 1,
    })
    expect(result.window.key).toBe('30d')
    expect(new Date(result.window.to).getTime() - new Date(result.window.from).getTime()).toBe(
      30 * 24 * 60 * 60 * 1000
    )
    expect(result.mailbox).toEqual({ connected: true, count: 1 })
    expect(inboundEmailSummarySchema.parse(result)).toBeTruthy()
  })

  it('reports a disconnected mailbox rather than failing, so the UI can show the empty state', async () => {
    const { service } = makeService({
      email_message: [],
      email_qualification: [],
      integration_account: [],
    })

    const result = await service.getSummary({ tenantId: TENANT, userId: USER, window: '7d' })

    expect(result.mailbox).toEqual({ connected: false, count: 0 })
    expect(result.total).toBe(0)
    expect(inboundEmailSummarySchema.parse(result)).toBeTruthy()
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Batched name resolution
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailPresentationService name resolution', () => {
  it('resolves hat ids to names once per page, not once per row', async () => {
    const messages = [
      messageRow({ id: 'm1', received_at: new Date('2026-08-08T12:00:00.000Z') }),
      messageRow({ id: 'm2', received_at: new Date('2026-08-08T11:00:00.000Z') }),
      messageRow({ id: 'm3', received_at: new Date('2026-08-08T10:00:00.000Z') }),
    ]
    const { service, harness } = makeService({
      email_message: messages,
      email_qualification: messages.map((message) =>
        qualificationRow({ email_id: message.id, gate_decision: 'keep_normal' })
      ),
      email_lane_d_result: messages.map((message) => laneDRow({ email_id: message.id })),
      hats: [{ id: HAT, name: 'Finance' }],
      integration_account: connectedMailbox(),
    })

    const result = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 25,
    })

    expect(result.items).toHaveLength(3)
    for (const item of result.items) {
      expect(item.rating?.handled_by).toEqual({ id: HAT, name: 'Finance' })
    }
    // One `hats` lookup for the whole page, and one read per gate table.
    expect(harness.for('hats')).toHaveLength(1)
    expect(harness.for('email_qualification')).toHaveLength(1)
    expect(harness.for('email_lane_d_result')).toHaveLength(1)
    expect(inboundEmailMessagesSchema.parse(result)).toBeTruthy()
  })

  it('resolves the recommended agent id to a name in the detail payload', async () => {
    const { service, harness } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_semantic: [semanticRow()],
      email_lane_d_result: [laneDRow()],
      hats: [
        { id: HAT, name: 'Finance' },
        { id: HAT_B, name: 'Legal' },
      ],
      agent: [{ id: AGENT, name: 'assistant', display_name: 'Finance assistant' }],
      integration_account: connectedMailbox(),
    })

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(detail?.rating?.takeover?.agent).toEqual({ id: AGENT, name: 'Finance assistant' })
    expect(detail?.rating?.handled_by).toEqual({ id: HAT, name: 'Finance' })
    expect(harness.for('hats')).toHaveLength(1)
    expect(harness.for('agent')).toHaveLength(1)
  })

  it('drops a candidate whose hat name cannot be resolved instead of leaking the raw id', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_semantic: [
        semanticRow({
          hat_scores_json: [
            { hat_id: HAT, hat_name: 'Finance', score: 0.81 },
            // Deleted hat, and the pipeline never captured a usable name for it.
            { hat_id: HAT_B, hat_name: 'Unknown hat', score: 0.44 },
          ],
        }),
      ],
      email_lane_d_result: [laneDRow()],
      hats: [{ id: HAT, name: 'Finance' }],
      agent: [{ id: AGENT, name: 'assistant', display_name: 'Finance assistant' }],
      integration_account: connectedMailbox(),
    })

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(detail?.topic?.candidates).toEqual([{ hat: { id: HAT, name: 'Finance' }, score: 0.81 }])
    expect(JSON.stringify(detail)).not.toContain(`"name":"${HAT_B}"`)
  })

  it('falls back to the name the pipeline snapshotted when the hat has since been deleted', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_semantic: [semanticRow()],
      email_lane_d_result: [laneDRow()],
      hats: [],
      agent: [],
      integration_account: connectedMailbox(),
    })

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(detail?.rating?.handled_by).toEqual({ id: HAT, name: 'Finance' })
    expect(detail?.rating?.takeover?.agent).toBeNull()
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Detail payload
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailPresentationService.getMessageDetail', () => {
  it('returns a complete explanation payload that satisfies the contract', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_semantic: [semanticRow()],
      email_lane_d_result: [laneDRow()],
      hats: [
        { id: HAT, name: 'Finance' },
        { id: HAT_B, name: 'Legal' },
      ],
      agent: [{ id: AGENT, name: 'assistant', display_name: 'Finance assistant' }],
      integration_account: connectedMailbox(),
    })

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(detail).not.toBeNull()
    expect(inboundEmailMessageDetailSchema.parse(detail)).toBeTruthy()

    expect(detail?.verdict).toBe('accepted')
    expect(detail?.confidence).toBe('high')
    // trust_status "caution" is the product's "mixed" (spec §3).
    expect(detail?.intake?.trust.level).toBe('mixed')
    expect(detail?.intake?.reasons).toEqual(['reply_thread', 'rspamd_score'])
    expect(detail?.intake?.trust.factors).toContainEqual({
      code: 'known_correspondent',
      value: 12,
    })
    expect(detail?.security).toMatchObject({
      checked: true,
      score: 1.5,
      authentication: {
        result: 'verified',
        mechanisms: [
          { name: 'spf', result: 'pass' },
          { name: 'dkim', result: 'pass' },
          { name: 'dmarc', result: 'pass' },
        ],
      },
    })
    expect(detail?.rating).toMatchObject({
      importance: { band: 'high', score: 0.72 },
      urgency: { band: 'normal', score: 0.51 },
      handled_by: { id: HAT, name: 'Finance' },
      takeover: { status: 'suggested', confidence: 0.71, reasons: ['high_importance'] },
    })
    expect(detail?.rating_absence).toBeNull()
    expect(detail?.intake_absence).toBeNull()
    expect(detail?.topic_absence).toBeNull()
    expect(detail?.advanced.configuration).toEqual([
      {
        stage: 'intake',
        config_hash: 'hash-a',
        config_version: 'email_gate_lane_a.v1',
        lane_version: 'lane_a.v1',
        matches_current: true,
      },
      {
        stage: 'topic',
        config_hash: 'hash-b',
        config_version: 'email_gate_lane_b.v1',
        lane_version: 'lane_b.v1',
        matches_current: true,
      },
      {
        stage: 'rating',
        config_hash: 'hash-d',
        config_version: 'email_gate_lane_d.v1',
        lane_version: 'lane_d.v1',
        matches_current: true,
      },
    ])
    expect(detail?.advanced.effective_values.blocking.trust_drop_threshold).toBe(15)
    expect(detail?.advanced.effective_values.read_only.rating_preview_limit).toBe(100)
  })

  it('surfaces semantic_status unavailable as a topic absence, never as an omitted key', async () => {
    const { service } = makeService({
      email_message: [messageRow()],
      email_qualification: [qualificationRow()],
      email_semantic: [
        semanticRow({
          semantic_status: 'unavailable',
          best_hat_id: null,
          best_hat_score: null,
          hat_scores_json: [],
          route_decision: null,
        }),
      ],
      email_lane_d_result: [laneDRow()],
      hats: [{ id: HAT, name: 'Finance' }],
      agent: [{ id: AGENT, name: 'assistant', display_name: 'Finance assistant' }],
      integration_account: connectedMailbox(),
    })

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(detail).not.toBeNull()
    expect(Object.keys(detail as object)).toContain('topic')
    expect(Object.keys(detail as object)).toContain('topic_absence')
    expect(detail?.topic).toBeNull()
    expect(detail?.topic_absence).toEqual({
      reason: 'unavailable',
      source_status: 'unavailable',
    })
    // The rating stage is untouched by the topic stage's absence.
    expect(detail?.rating).not.toBeNull()
    expect(inboundEmailMessageDetailSchema.parse(detail)).toBeTruthy()
  })

  it('treats a message this surface could never list as one that does not exist', async () => {
    const outbound = messageRow({ direction: 'outbound' })
    const { service } = makeService({
      email_message: [outbound],
      email_qualification: [qualificationRow()],
      email_semantic: [semanticRow()],
      email_lane_d_result: [laneDRow()],
      integration_account: connectedMailbox(),
    })

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: outbound.id,
    })

    // Same predicate the list and the summary use, so the user's own sent mail is a 404 here
    // rather than a rendered detail page.
    expect(detail).toBeNull()
  })

  it('returns null when the message does not exist for this tenant and user', async () => {
    const { service } = makeService({
      email_message: [],
      integration_account: connectedMailbox(),
    })

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: 'missing',
    })

    expect(detail).toBeNull()
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Advanced disclosure: configuration drift
 *
 * `effective_values` are always the mailbox owner's current settings — the historical ones are not
 * stored anywhere. `matches_current` is the only thing that tells the reader whether current is
 * also what decided this message.
 * ------------------------------------------------------------------------------------------- */

type Detail = Awaited<ReturnType<InboundEmailPresentationService['getMessageDetail']>>

function matchesCurrentByStage(detail: Detail): Record<string, boolean | null> {
  return Object.fromEntries(
    (detail?.advanced.configuration ?? []).map((entry) => [entry.stage, entry.matches_current])
  )
}

describe('InboundEmailPresentationService advanced configuration drift', () => {
  function tables(overrides: { qualification?: Row; semantic?: Row; laneD?: Row } = {}) {
    return {
      email_message: [messageRow()],
      email_qualification: [qualificationRow(overrides.qualification)],
      email_semantic: [semanticRow(overrides.semantic)],
      email_lane_d_result: [laneDRow(overrides.laneD)],
      hats: [
        { id: HAT, name: 'Finance' },
        { id: HAT_B, name: 'Legal' },
      ],
      agent: [{ id: AGENT, name: 'assistant', display_name: 'Finance assistant' }],
      integration_account: connectedMailbox(),
    }
  }

  it('reports matches_current true when the stored hash is the one the stage would stamp today', async () => {
    const { service } = makeService(tables())

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(matchesCurrentByStage(detail)).toEqual({ intake: true, topic: true, rating: true })
    expect(inboundEmailMessageDetailSchema.parse(detail)).toBeTruthy()
  })

  it('reports matches_current false when the owner changed that stage since the message was rated', async () => {
    const { service } = makeService(tables(), settingsSource({ hashes: { rating: 'hash-d-v2' } }))

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(matchesCurrentByStage(detail).rating).toBe(false)
    // The stored identity is still reported as recorded; only the comparison is new.
    expect(
      detail?.advanced.configuration.find((entry) => entry.stage === 'rating')?.config_hash
    ).toBe('hash-d')
  })

  it('reports matches_current null, not false, when the stored row stamped no hash', async () => {
    const { service } = makeService(tables({ semantic: { config_hash: null } }))

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    // Absent is not the same as matching, and it is not the same as changed either.
    expect(matchesCurrentByStage(detail).topic).toBeNull()
    expect(matchesCurrentByStage(detail).topic).not.toBe(false)
    expect(inboundEmailMessageDetailSchema.parse(detail)).toBeTruthy()
  })

  it('evaluates the three stages independently', async () => {
    const { service } = makeService(tables(), settingsSource({ hashes: { topic: 'hash-b-v2' } }))

    const detail = await service.getMessageDetail({
      tenantId: TENANT,
      userId: USER,
      emailId: messageRow().id,
    })

    expect(matchesCurrentByStage(detail)).toEqual({ intake: true, topic: false, rating: true })
  })
})

/* ------------------------------------------------------------------------------------------- *
 * Keyset pagination
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailPresentationService pagination', () => {
  it('returns an opaque cursor and continues the next page from it', async () => {
    const pageOneRows = [
      messageRow({ id: 'm1', received_at: new Date('2026-08-08T12:00:00.000Z') }),
      messageRow({ id: 'm2', received_at: new Date('2026-08-08T11:00:00.000Z') }),
      // The over-fetched row that proves there is a next page.
      messageRow({ id: 'm3', received_at: new Date('2026-08-08T10:00:00.000Z') }),
    ]
    const { service, harness } = makeService({
      email_message: pageOneRows,
      email_qualification: [],
      email_lane_d_result: [],
      integration_account: connectedMailbox(),
    })

    const pageOne = await service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 2,
    })

    expect(pageOne.items.map((item) => item.id)).toEqual(['m1', 'm2'])
    expect(harness.for('email_message')[0].limit).toBe(3)
    expect(pageOne.next_cursor).toBeTruthy()
    // Opaque to the client, but it must encode the last row of the page.
    expect(decodeInboundEmailCursor(pageOne.next_cursor as string)).toEqual({
      id: 'm2',
      receivedAt: new Date('2026-08-08T11:00:00.000Z'),
    })
    expect(inboundEmailMessagesSchema.parse(pageOne)).toBeTruthy()

    const second = makeService({
      email_message: [messageRow({ id: 'm3', received_at: new Date('2026-08-08T10:00:00.000Z') })],
      email_qualification: [],
      email_lane_d_result: [],
      integration_account: connectedMailbox(),
    })
    const pageTwo = await second.service.listMessages({
      tenantId: TENANT,
      userId: USER,
      window: '7d',
      limit: 2,
      cursor: pageOne.next_cursor as string,
    })

    expect(pageTwo.items.map((item) => item.id)).toEqual(['m3'])
    expect(pageTwo.next_cursor).toBeNull()

    // The keyset predicate reached the query with the cursor's tuple.
    const comparisons = second.harness.for('email_message')[0].comparisons
    expect(comparisons).toContainEqual({
      left: 'em.received_at',
      op: '<',
      right: new Date('2026-08-08T11:00:00.000Z'),
    })
    expect(comparisons).toContainEqual({ left: 'em.id', op: '<', right: 'm2' })
  })

  it('throws a typed cursor error for a malformed cursor instead of resetting to page one', async () => {
    const { service, harness } = makeService({
      email_message: [messageRow()],
      integration_account: connectedMailbox(),
    })

    await expect(
      service.listMessages({
        tenantId: TENANT,
        userId: USER,
        window: '7d',
        limit: 25,
        cursor: 'not-a-cursor',
      })
    ).rejects.toBeInstanceOf(InboundEmailCursorError)

    // Nothing was queried: the cursor is rejected before the database is touched.
    expect(harness.queries).toHaveLength(0)
  })

  it('rejects a well-formed base64 cursor carrying an unusable tuple', async () => {
    const forged = Buffer.from(JSON.stringify({ v: 1, r: 'not-a-date', i: 'm1' })).toString(
      'base64url'
    )
    expect(() => decodeInboundEmailCursor(forged)).toThrow(InboundEmailCursorError)

    const wrongVersion = Buffer.from(
      JSON.stringify({ v: 2, r: '2026-08-08T11:00:00.000Z', i: 'm1' })
    ).toString('base64url')
    expect(() => decodeInboundEmailCursor(wrongVersion)).toThrow(InboundEmailCursorError)
  })
})
