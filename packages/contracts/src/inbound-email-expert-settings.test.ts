import { describe, expect, it } from 'vitest'

import {
  inboundEmailAutonomyValuesSchema,
  inboundEmailBlockingValuesSchema,
  inboundEmailImportanceValuesSchema,
  inboundEmailLeanValuesSchema,
  inboundEmailRelevanceValuesSchema,
  inboundEmailRoutingValuesSchema,
  inboundEmailSimulateRequestSchema,
  inboundEmailSimulationRowSchema,
} from './inbound-email'
import {
  INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_INTAKE_READ_ONLY_FIELDS,
  INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_RATING_READ_ONLY_FIELDS,
  INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_TOPIC_READ_ONLY_FIELDS,
  inboundEmailExpertIntakeValuesSchema,
  inboundEmailExpertRatingValuesSchema,
  inboundEmailExpertQualificationSchema,
  inboundEmailExpertSettingsPatchRequestSchema,
  inboundEmailExpertSettingsResponseSchema,
  inboundEmailExpertTopicValuesSchema,
} from './inbound-email-expert-settings'

describe('inbound email expert settings contract', () => {
  it('describes the real security fallback and optional post-KEEP enrichment path', () => {
    expect(
      inboundEmailExpertQualificationSchema.parse({
        security: { method: 'rspamd', fallback: 'deterministic', llm_usage: 'never' },
        intake: { method: 'deterministic', llm_usage: 'never' },
        topic: { method: 'embeddings', llm_usage: 'never' },
        rating: { method: 'deterministic', llm_usage: 'never' },
        post_keep_enrichment: {
          method: 'deterministic_extraction',
          llm_usage: 'optional_post_keep',
        },
      })
    ).toBeTruthy()
  })

  it('exposes every runtime-effective Rules-owned key through the Expert editable keysets', () => {
    const rulesByLane = {
      intake: new Set([
        ...Object.keys(inboundEmailBlockingValuesSchema.shape),
        ...Object.keys(inboundEmailImportanceValuesSchema.shape),
        ...Object.keys(inboundEmailRelevanceValuesSchema.shape),
      ]),
      topic: new Set(Object.keys(inboundEmailRoutingValuesSchema.shape)),
      rating: new Set([
        ...Object.keys(inboundEmailAutonomyValuesSchema.shape),
        ...Object.keys(inboundEmailLeanValuesSchema.shape),
      ]),
    }

    expect(
      [...rulesByLane.intake].every((key) =>
        (INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS as readonly string[]).includes(key)
      )
    ).toBe(true)
    expect(
      [...rulesByLane.topic].every((key) =>
        (INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS as readonly string[]).includes(key)
      )
    ).toBe(true)
    expect(
      [...rulesByLane.rating].every((key) =>
        (INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS as readonly string[]).includes(key)
      )
    ).toBe(true)
    expect(INBOUND_EMAIL_EXPERT_TOPIC_READ_ONLY_FIELDS).toEqual([
      'assigned_cluster_bonus',
      'high_similarity_cluster_bonus',
    ])
  })

  it.each([
    [
      inboundEmailExpertIntakeValuesSchema,
      INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS,
      INBOUND_EMAIL_EXPERT_INTAKE_READ_ONLY_FIELDS,
    ],
    [
      inboundEmailExpertTopicValuesSchema,
      INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS,
      INBOUND_EMAIL_EXPERT_TOPIC_READ_ONLY_FIELDS,
    ],
    [
      inboundEmailExpertRatingValuesSchema,
      INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS,
      INBOUND_EMAIL_EXPERT_RATING_READ_ONLY_FIELDS,
    ],
  ])('classifies every normalized lane value exactly once', (schema, editable, readOnly) => {
    const classified = [...editable, ...readOnly]
    expect(new Set(classified).size).toBe(classified.length)
    expect([...classified].sort()).toEqual(Object.keys(schema.shape).sort())
  })

  it('accepts exactly one dirty lane-scoped patch', () => {
    expect(
      inboundEmailExpertSettingsPatchRequestSchema.parse({
        lane: 'topic',
        expected_revision: 'opaque-revision',
        changes: { embedding_model: 'multilingual-e5-large' },
      })
    ).toEqual({
      lane: 'topic',
      expected_revision: 'opaque-revision',
      changes: { embedding_model: 'multilingual-e5-large' },
    })

    expect(
      inboundEmailExpertSettingsPatchRequestSchema.safeParse({
        lane: 'topic',
        expected_revision: 'opaque-revision',
        changes: {},
      }).success
    ).toBe(false)
  })

  it('keeps Expert simulation drafts cursor-bound and unavailable rows content-safe', () => {
    expect(
      inboundEmailSimulateRequestSchema.safeParse({
        draft_settings: { intake: { trust_drop_threshold: 21 } },
        sample_size: 25,
      }).success
    ).toBe(true)
    expect(
      inboundEmailSimulateRequestSchema.safeParse({
        draft_settings: { intake: { trust_drop_threshold: 21 } },
        cursor: 'opaque',
      }).success
    ).toBe(false)

    const baseOutcome = {
      verdict: 'accepted',
      confidence: 'normal',
      importance: 'normal',
      urgency: 'low',
      handled_by: null,
    }
    const facts = {
      intake: {
        status: 'complete',
        trust_score: 55,
        relevance_score: 7,
        verdict: 'accepted',
        confidence: 'normal',
        reasons: [],
        trust_factors: [],
        relevance_factors: [],
      },
      topic: {
        status: 'missing',
        score: null,
        best_match: null,
        candidates: [],
        route_decision: null,
        reasons: [],
      },
      rating: {
        status: 'missing',
        importance: { band: null, score: null },
        urgency: { band: null, score: null },
        handled_by: null,
        handled_by_score: null,
        takeover: null,
        reasons: [],
      },
    }
    expect(
      inboundEmailSimulationRowSchema.parse({
        id: 'message-1',
        received_at: null,
        sender: { address: null, name: null },
        subject: null,
        before: baseOutcome,
        after: null,
        before_facts: facts,
        after_facts: null,
        availability: {
          status: 'unavailable',
          stage: 'topic',
          reason: 'stage_unavailable',
        },
        changed: false,
      }).after
    ).toBeNull()
  })

  it('accepts only a strict non-negative integer mailbox status', () => {
    const mailboxSchema = inboundEmailExpertSettingsResponseSchema.shape.mailbox

    expect(mailboxSchema.parse({ connected: false, count: 0 })).toEqual({
      connected: false,
      count: 0,
    })
    expect(mailboxSchema.parse({ connected: true, count: 2 })).toEqual({
      connected: true,
      count: 2,
    })
    expect(mailboxSchema.safeParse({ connected: false, count: -1 }).success).toBe(false)
    expect(mailboxSchema.safeParse({ connected: true, count: 1.5 }).success).toBe(false)
    expect(
      mailboxSchema.safeParse({ connected: true, count: 1, tenant_id: 'tenant-2' }).success
    ).toBe(false)
  })

  it.each([
    ['unknown key', { lane: 'intake', changes: { made_up: true } }],
    ['read-only forced-zero key', { lane: 'topic', changes: { assigned_cluster_bonus: 0.2 } }],
    ['response key', { lane: 'rating', changes: { revision: 'replacement' } }],
  ])('rejects a %s instead of stripping it', (_label, candidate) => {
    expect(
      inboundEmailExpertSettingsPatchRequestSchema.safeParse({
        expected_revision: 'opaque-revision',
        ...candidate,
      }).success
    ).toBe(false)
  })
})
