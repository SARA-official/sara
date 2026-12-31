import { describe, expect, it } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { proactiveMailTier, selectProactiveIdleMail, readProactiveMailAssessments, type ProactiveMailAssessment, type ProactiveMailProcessing } from './EmailMessageAssessmentRead'

const assessment = (patch: Partial<ProactiveMailAssessment> = {}): ProactiveMailAssessment => ({
  status: 'complete', important: false, urgent: false, needs_decision: false, reason: 'TEST', due_at: null, info_sent: false, ...patch,
})
const processing = (patch: Partial<ProactiveMailProcessing> = {}): ProactiveMailProcessing => ({
  precheck: null, spam: { score: null, required_score: null, action: null }, deterministic: null, intent: null,
  semantic: null, triage_priority: null, feed: null, knowledge_units: 0, corrections: [], reply_judgment: null,
  kind: 'received', auto_generated: false, own_sender: false, ...patch,
})
const precheck = (patch: Partial<NonNullable<ProactiveMailProcessing['precheck']>> = {}) => ({
  route: 'keep_low', priority: 'low', trust: 0, relevance: 0, reasons: [], authentication: {}, ...patch,
})

describe('Mail tiers without an F1 presentation decision', () => {
  it.each(['important', 'urgent', 'needs_decision'] as const)('keeps %s automated/own mail in tier 1', field => {
    expect(proactiveMailTier({ assessment: assessment({ [field]: true }), direction: 'outbound',
      processing: processing({ auto_generated: true }) }).tier).toBe(1)
  })
  it.each(['reject', 'quarantine', 'forgery'] as const)('retains the explicit hard-rejected flag for %s even with a relevant assessment', kind => {
    const p = processing({ spam: { score: 20, required_score: 15, action: kind === 'reject' ? 'reject' : null },
      precheck: precheck({ route: kind === 'quarantine' ? 'quarantine' : 'keep_low',
        reasons: kind === 'forgery' ? [{ code: 'impersonation_suspect' }] : [] }) })
    for (const relevant of [false, true]) expect(proactiveMailTier({
      assessment: assessment({ important: relevant }), processing: p,
    })).toEqual({ tier: relevant ? 1 : 3, hard_rejected: true,
      subclass: kind === 'forgery' ? 'impersonation_suspect' : 'spam_or_precheck_drop' })
  })
  it('distinguishes ordinary precheck drop from hard rejection', () => {
    expect(proactiveMailTier({ processing: processing({ precheck: precheck({ route: 'drop' }) }) }))
      .toEqual({ tier: 3, subclass: 'spam_or_precheck_drop', hard_rejected: false })
  })
  it.each(['high', 'normal'])('preserves unassessed %s priority before bulk classification', priority => {
    expect(proactiveMailTier({ assessment: assessment({ status: 'pending' }),
      processing: processing({ auto_generated: true, precheck: precheck({ priority }) }) }).tier)
      .toBe(priority === 'high' ? 1 : 2)
  })
  it.each([
    processing({ auto_generated: true }),
    processing({ precheck: precheck({ reasons: [{ code: 'bulk_band', value: { band: 'bulk' } }] }) }),
  ])('classifies newsletter/automatic signals without a subject heuristic', p => {
    expect(proactiveMailTier({ assessment: assessment(), processing: p }))
      .toEqual({ tier: 3, subclass: 'newsletter_or_automated', hard_rejected: false })
  })
  it.each(['newsletter', 'automated'] as const)('keeps stored %s intent as a hint, preserving normal mail visibility', intent => {
    expect(proactiveMailTier({ assessment: assessment(), processing: processing({
      intent: { intent, probability: 0.97, importance_override: null, status: 'complete',
        kind: intent === 'newsletter' ? 'newsletter_marketing' : 'automated', deal_direction: 'no_deal',
        is_inquiry: false, inquiry_confidence: 0.97 },
    }) })).toEqual({ tier: 2, subclass: null, hard_rejected: false })
  })
  it('keeps assessed own copies in tier 3, unassessed ones in tier 2, and decisions in tier 1', () => {
    for (const direction of ['inbound', 'outbound'] as const) {
      const input = { direction, processing: processing({ own_sender: true }) }
      expect(proactiveMailTier({ ...input, assessment: assessment() }).subclass).toBe('own_sent_copy')
      expect(proactiveMailTier({ ...input, assessment: assessment() }).tier).toBe(3)
      expect(proactiveMailTier({ ...input, assessment: assessment({ status: 'pending' }) }).tier).toBe(2)
      expect(proactiveMailTier({ ...input, assessment: assessment({ needs_decision: true }) }).tier).toBe(1)
    }
  })
  it('does not infer forgery, rejection or unimportance from unavailable IMAP authentication', () => {
    expect(proactiveMailTier({ processing: processing({
      precheck: precheck({ authentication: { provider: 'imap', verdict: 'unavailable' } }),
    }) })).toEqual({ tier: 2, subclass: null, hard_rejected: false })
    expect(proactiveMailTier({})).toEqual({ tier: 2, subclass: null, hard_rejected: false })
  })
})

it('bundles preprocessing with scoped header metadata, excludes role data and reuses user-scoped S2 signals', async () => {
  const tenantId = '00000000-0000-4000-8000-000000000001', userId = '84485db2-0c69-411a-bb35-39eeb31349f1'
  const id = '00000000-0000-4000-8000-000000000123'
  const companionId = '00000000-0000-4000-8000-000000000124'
  const secondDetailId = '00000000-0000-4000-8000-000000000125'
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
    queries.push(query)
    if (query.sql.includes('proactive_mail_assessment_page')) return { rows: [{ id, sender: 'test@example.com',
      source_hash: 'source', message_revision: 'revision', status: 'complete', important: false, urgent: false,
      needs_decision: false, info_sent: false, companion: false, urgent_total: 0,
      processing: processing({ precheck: precheck({ reasons: [{ code: 'bulk_band', value: { band: 'bulk', list_id: true } },
        { code: 'hat_selected', value: 'PRIVATE ROLE' }] }),
        feed: { rank: 42, reasons: [{ signal: 'route', value: 'normal' }, { signal: 'hat', value: 'PRIVATE ROLE' }],
          suggested_actions: [{ type: 'reply', recommended_agent_id: 'PRIVATE ROLE' }], hat_id: 'PRIVATE ROLE' } }),
    }, {
      ...assessment({ important: true, urgent: true }),
      id: companionId, sender: ' Companion@Example.org ', companion: true, urgent_total: 1,
    }, {
      ...assessment(), id: secondDetailId, sender: 'TEST@EXAMPLE.COM', companion: false,
    }] }
    if (query.sql.includes('b_sender_signals')) return { rows: [
      { id: 'TEST:1', sender: 'test@example.com', kind: 'owner_reply', direction: 1 },
      { id: 'TEST:1', sender: '\tTEST@EXAMPLE.COM\u00a0', kind: 'owner_reply', direction: 1 },
      { id: 'TEST:2', sender: 'test@example.com', kind: 'sender_block', direction: -1 },
      { id: 'TEST:3', sender: 'test@example.com', kind: 'feed_note', direction: 0 },
      { id: 'TEST:4', sender: '\u00a0companion@example.org\t', kind: 'owner_reply', direction: 1 },
    ] }
    if (query.sql.includes('feed_learning_profile')) return { rows: [{ weights_json: {
      email: { 'test@example.com': { weight: 1.6 } }, domain: { 'example.org': { weight: 0.8 } },
    } }] }
    return { rows: [] }
  }, streamQuery: async function* () { yield { rows: [] } } }) as never
  const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
  const result = await readProactiveMailAssessments(db, tenantId, userId, [
    `email_message:${id}`, `email_message:${secondDetailId}`,
  ])
  const row = result.byRef.get(`email_message:${id}`)!
  expect(row.owner_signals).toBe('1 positive, 1 negative, 1 neutral (feed_note: 1; owner_reply: 1; sender_block: 1)')
  expect(row.sender_weight).toBe(1.6)
  expect(result.byRef.get(`email_message:${secondDetailId}`)?.owner_signals).toBe(row.owner_signals)
  expect(result.urgentRefs).toEqual([`email_message:${companionId}`])
  expect(result.byRef.get(`email_message:${companionId}`)).toMatchObject({
    owner_signals: '1 positive, 0 negative, 0 neutral (owner_reply: 1)', sender_weight: 0.8,
  })
  expect(row.processing?.feed).toEqual({ rank: 42, reasons: [{ signal: 'route', value: 'normal' }], suggested_actions: [{ type: 'reply' }] })
  expect(row.processing?.precheck?.reasons).toEqual([{ code: 'bulk_band', value: { band: 'bulk', list_id: true } }])
  expect(JSON.stringify(row.processing)).not.toMatch(/PRIVATE ROLE|hat|recommended_agent/)
  const page = queries.filter(query => query.sql.includes('proactive_mail_assessment_page'))
  expect(page).toHaveLength(1)
  expect(page[0].sql).toContain('mailbox_read_setting')
  expect(page[0].sql).toContain('policy.no_ai_usage')
  expect(page[0].sql).toContain('assessment.source_hash=current_ref.source_hash')
  expect(page[0].sql).not.toMatch(/message\.(body|snippet)|final_hat|hat_scores|recommended_agent/)
  expect(page[0].parameters).toEqual(expect.arrayContaining([tenantId, userId]))
  for (const table of ['email_qualification', 'email_lane_d_result', 'email_index_classification', 'email_semantic',
    'prepared_email_brief', 'prepared_feed_item', 'atomic_unit_evidence', 'email_classification_correction', 'email_reply_judgment'])
    expect(page[0].sql).toContain(table)
  const signals = queries.filter(query => query.sql.includes('b_sender_signals'))
  expect(signals).toHaveLength(1)
  expect(signals[0].parameters).toEqual(expect.arrayContaining([
    userId, ['test@example.com', 'companion@example.org'],
  ]))
  expect(signals[0].sql).toContain(`sender COLLATE "C" ~ '[^!-~]'`)
  expect(queries.find(query => query.sql.includes('feed_learning_profile'))?.parameters).toEqual(expect.arrayContaining([tenantId, userId, 'b_sender_weight', 20]))
  await db.destroy()
})


it('Selects only unprocessed newsletter/automated tier 3, oldest first, with the explicit budget', () => {
  const row = (n: number, patch: Record<string, unknown> = {}) => ({ id: String(n), source_hash: 'hash', message_revision: 'rev',
    status: 'complete', important: false, urgent: false, needs_decision: false, due_at: null, info_sent: false,
    header: { direction: 'inbound', observed_at: `2026-11-0${n}T00:00:00Z` },
    processing: processing({ auto_generated: true }), ...patch })
  const rows = [row(5), row(3), row(2), row(1), row(4),
    row(6, { processing: processing({ auto_generated: true, precheck: precheck({ route: 'drop' }) }) }),
    row(7, { processing: processing({ auto_generated: true, precheck: precheck({ reasons: [{ code: 'impersonation_suspect' }] }) }) }),
    row(8, { processing: processing({ auto_generated: true, own_sender: true }) }),
    row(9, { processing: processing({ auto_generated: true, intent: { intent: 'spam', probability: 0.9, importance_override: null, status: 'complete',
      kind: 'scam_phishing', deal_direction: 'fraud', is_inquiry: false, inquiry_confidence: 0.9 } }) }),
  ]
  expect(selectProactiveIdleMail(rows as never, new Set(['email_message:1'])).map(row => row.id)).toEqual(['2', '3', '4'])
  expect(selectProactiveIdleMail(rows as never, new Set(), 1).map(row => row.id)).toEqual(['1'])
  // Lane E remains a hint; the canonical tier/subclass rejects spam and forgery.
  expect(selectProactiveIdleMail([rows[8]] as never, new Set()).map(row => row.id)).toEqual(['9'])
})
