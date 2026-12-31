import { beforeEach, describe, expect, it, vi } from 'vitest'

const fixtures = vi.hoisted(() => ({
  db: {} as Record<string, unknown>,
}))

vi.mock('../config/database', async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>()
  return { ...actual, getDatabase: () => fixtures.db }
})

import { inboundEmailRulesSchema, inboundEmailSimulationSchema } from '@sara/contracts'
import { ValidationError } from '../utils/errors'
import { EmailGateLaneAService, type EmailGateQualificationResult } from './EmailGateLaneAService'
import { EmailGateLaneBService, type EmailGateLaneBResult } from './EmailGateLaneBService'
import { EmailGateLaneDService, type EmailGateLaneDResult } from './EmailGateLaneDService'
import { EmailGateScopeService } from './EmailGateScopeService'
import {
  InboundEmailRulesPartialWriteError,
  InboundEmailRulesService,
  type InboundEmailRulesServiceDependencies,
} from './InboundEmailRulesService'

/* ------------------------------------------------------------------------------------------- *
 * Harness
 *
 * The three lane services are real instances with their I/O methods stubbed, so the shipped
 * defaults, the `normalizeSettings` clamp bounds and the per-lane `getConfigHash` shapes under
 * test are the real ones — a fake returning invented numbers would make the default assertions
 * below circular. Only `getSettings` / `saveSettings` / the preview entry points are replaced.
 * ------------------------------------------------------------------------------------------- */

interface DbStubOptions {
  rerateCount?: string
  rerateThrows?: boolean
  qualifications?: Array<Record<string, unknown>>
  semantics?: Array<Record<string, unknown>>
  ratings?: Array<Record<string, unknown>>
}

function createDbStub(options: DbStubOptions = {}) {
  return {
    selectFrom(table: string) {
      const builder: any = {
        select: () => builder,
        selectAll: () => builder,
        where: () => builder,
        orderBy: () => builder,
        executeTakeFirst: async () => {
          if (table === 'email_message') {
            if (options.rerateThrows) throw new Error('count failed')
            return { count: options.rerateCount ?? '0' }
          }
          return undefined
        },
        execute: async () => {
          if (table === 'email_qualification') return options.qualifications ?? []
          if (table === 'email_semantic') return options.semantics ?? []
          if (table === 'email_lane_d_result') return options.ratings ?? []
          return []
        },
      }
      return builder
    },
  }
}

function scopedMessage(overrides: Record<string, unknown> = {}) {
  return {
    id: 'msg-1',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    subject: 'Quarterly numbers',
    from_addr: { name: 'Dana Kern', email: 'dana@example.com' },
    from_email_norm: 'dana@example.com',
    received_at: new Date('2026-08-08T09:00:00.000Z'),
    ...overrides,
  } as any
}

function qualificationRow(overrides: Record<string, unknown> = {}) {
  return {
    email_id: 'msg-1',
    gate_decision: 'keep_high',
    processed_at: new Date('2026-08-08T09:01:00.000Z'),
    ...overrides,
  }
}

function ratingRow(overrides: Record<string, unknown> = {}) {
  return {
    email_id: 'msg-1',
    decision_status: 'complete',
    importance_band: 'normal',
    urgency_band: 'low',
    final_hat_id: 'hat-1',
    processed_at: new Date('2026-08-08T09:02:00.000Z'),
    ...overrides,
  }
}

function laneDResult(overrides: Partial<EmailGateLaneDResult> = {}): EmailGateLaneDResult {
  return {
    decision_status: 'complete',
    importance_band: 'high',
    urgency_band: 'normal',
    final_hat_id: 'hat-1',
    ...overrides,
  } as unknown as EmailGateLaneDResult
}

function laneBResult(overrides: Partial<EmailGateLaneBResult> = {}): EmailGateLaneBResult {
  return {
    semantic_status: 'complete',
    semantic_relevance_score: 0.74,
    best_hat_id: 'hat-1',
    best_hat_score: 0.74,
    hat_scores_json: [{ hat_id: 'hat-1', hat_name: 'Head of Sales', score: 0.74 }],
    route_decision: 'normal',
    semantic_relevance_components_json: { route_components: [] },
    ...overrides,
  } as unknown as EmailGateLaneBResult
}

function qualified(gateDecision: string): EmailGateQualificationResult {
  return { gate_decision: gateDecision } as unknown as EmailGateQualificationResult
}

const IDENTITY = { tenantId: 'tenant-1', userId: 'user-1' }

function createHarness(dbOptions: DbStubOptions = {}) {
  const db = createDbStub(dbOptions)
  const laneA = new EmailGateLaneAService(db as any)
  const laneB = new EmailGateLaneBService(db as any)
  const laneD = new EmailGateLaneDService(db as any)
  const scope = new EmailGateScopeService()

  const storedA = laneA.getDefaultSettings()
  const storedB = laneB.getDefaultSettings()
  const storedD = laneD.getDefaultSettings()

  const getSettingsA = vi.spyOn(laneA, 'getSettings').mockResolvedValue(storedA)
  const getSettingsB = vi.spyOn(laneB, 'getSettings').mockResolvedValue(storedB)
  const getSettingsD = vi.spyOn(laneD, 'getSettings').mockResolvedValue(storedD)

  const saveA = vi
    .spyOn(laneA, 'saveSettings')
    .mockImplementation(async ({ settings }) =>
      laneA.normalizeSettings({ ...storedA, ...settings })
    )
  const saveB = vi
    .spyOn(laneB, 'saveSettings')
    .mockImplementation(async ({ settings }) =>
      laneB.normalizeSettings({ ...storedB, ...settings })
    )
  const saveD = vi
    .spyOn(laneD, 'saveSettings')
    .mockImplementation(async ({ settings }) =>
      laneD.normalizeSettings({ ...storedD, ...settings })
    )

  const qualifyMessage = vi
    .spyOn(laneA, 'qualifyMessage')
    .mockResolvedValue(qualified('quarantine'))
  const previewSemantic = vi.spyOn(laneB, 'previewSemantic').mockResolvedValue(laneBResult())
  const previewPrototypeEmbeddings = vi
    .spyOn(laneB, 'previewPrototypeEmbeddings')
    .mockResolvedValue({
      provider: 'sentence_transformers',
      model: 'test-model',
      version: 'test-v1',
      dimensions: 2,
      rows: [],
    })
  const previewDecision = vi.spyOn(laneD, 'previewDecision').mockResolvedValue(laneDResult())

  const getScope = vi.spyOn(scope, 'getScope').mockResolvedValue(scope.getDefaultScope())
  const getScopedMessages = vi
    .spyOn(scope, 'getScopedMessages')
    .mockResolvedValue([scopedMessage()])
  const listMailboxes = vi
    .spyOn(scope, 'listMailboxes')
    .mockResolvedValue([{ id: 'mailbox-1' } as any])

  const hats = {
    list: vi.fn(async () => [{ id: 'hat-1', name: 'Head of Sales' }]),
  } as unknown as InboundEmailRulesServiceDependencies['hats']

  const service = new InboundEmailRulesService({
    db: db as any,
    laneA,
    laneB,
    laneD,
    scope,
    hats,
  })

  return {
    service,
    laneA,
    laneB,
    laneD,
    scope,
    hats,
    spies: {
      getSettingsA,
      getSettingsB,
      getSettingsD,
      saveA,
      saveB,
      saveD,
      qualifyMessage,
      previewSemantic,
      previewPrototypeEmbeddings,
      previewDecision,
      getScope,
      getScopedMessages,
      listMailboxes,
    },
  }
}

beforeEach(() => {
  vi.restoreAllMocks()
})

/* ------------------------------------------------------------------------------------------- *
 * getRules
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailRulesService.getRules', () => {
  it('returns all six groups with the effective values in force', async () => {
    const harness = createHarness()
    harness.spies.getSettingsA.mockResolvedValue({
      ...harness.laneA.getDefaultSettings(),
      trust_drop_threshold: 22,
      relevance_keep_high_threshold: 61,
      reply_thread_relevance_bonus: 3,
    })
    harness.spies.getSettingsB.mockResolvedValue({
      ...harness.laneB.getDefaultSettings(),
      route_hold_threshold: 0.2,
    })
    harness.spies.getSettingsD.mockResolvedValue({
      ...harness.laneD.getDefaultSettings(),
      ai_takeover_enabled: false,
      lane_b_semantic_weight: 0.9,
    })

    const rules = await harness.service.getRules(IDENTITY)

    expect(Object.keys(rules.values).sort()).toEqual([
      'autonomy',
      'blocking',
      'importance',
      'lean',
      'relevance',
      'routing',
    ])
    expect(rules.values.blocking.trust_drop_threshold).toBe(22)
    expect(rules.values.importance.relevance_keep_high_threshold).toBe(61)
    expect(rules.values.relevance.reply_thread_relevance_bonus).toBe(3)
    expect(rules.values.routing.route_hold_threshold).toBe(0.2)
    expect(rules.values.autonomy.ai_takeover_enabled).toBe(false)
    expect(rules.values.lean.lane_b_semantic_weight).toBe(0.9)
  })

  it('reports defaults that are exactly the shipped defaults of each lane service', async () => {
    // Regression net for spec §6.1: the middle position of every named scale is today's shipped
    // default. If any number below changes, the calibrated scales in the frontend are wrong.
    const harness = createHarness()

    const { defaults } = await harness.service.getRules(IDENTITY)

    expect(defaults.blocking).toEqual({
      trust_drop_threshold: 15,
      trust_quarantine_threshold: 30,
      rspamd_score_multiplier: 1,
      rspamd_soft_reject_penalty: 5,
      rspamd_add_header_penalty: 8,
      rspamd_reject_penalty: 20,
    })
    expect(defaults.importance).toEqual({
      relevance_keep_high_threshold: 70,
      relevance_keep_normal_threshold: 35,
    })
    expect(defaults.relevance).toEqual({
      reply_thread_relevance_bonus: 25,
      known_correspondent_trust_bonus: 12,
    })
    expect(defaults.routing).toEqual({
      route_priority_threshold: 0.78,
      route_normal_threshold: 0.55,
      route_hold_threshold: 0.38,
    })
    expect(defaults.autonomy).toEqual({
      ai_takeover_enabled: true,
      ai_takeover_min_confidence: 0.68,
    })
    expect(defaults.lean).toEqual({
      lane_a_trust_weight: 0.12,
      lane_a_relevance_weight: 0.35,
      lane_b_semantic_weight: 0.43,
      relationship_weight: 0.25,
      sent_volume_weight: 0.08,
      thread_reciprocity_weight: 0.12,
    })
  })

  it('parses against inboundEmailRulesSchema from the frozen contract', async () => {
    const harness = createHarness({ rerateCount: '41' })

    const parsed = inboundEmailRulesSchema.safeParse(await harness.service.getRules(IDENTITY))

    expect(parsed.success).toBe(true)
  })

  it('shows the read-only operational values, disambiguated per stage', async () => {
    const harness = createHarness()

    const { read_only: readOnly } = await harness.service.getRules(IDENTITY)

    // Three namespaces each carry a preview_limit and an enabled flag; both are disambiguated.
    expect(readOnly['intake.preview_limit']).toBe(50)
    expect(readOnly['topic.preview_limit']).toBe(50)
    expect(readOnly['rating.preview_limit']).toBe(100)
    expect(readOnly['intake.enabled']).toBe(true)
    expect(readOnly['topic.enabled']).toBe(true)
    expect(readOnly['rating.enabled']).toBe(true)

    for (const key of [
      'topic.embedding_provider',
      'topic.embedding_model',
      'topic.embedding_version',
      'topic.top_hat_count',
      'topic.cluster_margin_threshold',
      'topic.high_similarity_threshold',
      'topic.high_similarity_cluster_bonus',
      'topic.assigned_cluster_bonus',
      'topic.cold_outreach_penalty',
      'topic.newsletter_penalty',
      'topic.low_confidence_lane_a_penalty',
      'rating.exclusion_penalty_weight',
      'rating.sent_reference_window',
      'rating.sent_reference_max_emails',
      'rating.sent_reference_mailbox_mode',
      'rating.sent_reference_mailbox_id',
      'intake.allow_salvage',
      'intake.include_auto_generated',
      'intake.salvage_min_relevance',
    ]) {
      expect(Object.keys(readOnly)).toContain(key)
    }
  })

  it('never repeats an editable key in the read-only projection', async () => {
    const harness = createHarness()

    const rules = await harness.service.getRules(IDENTITY)

    const editable = new Set(
      Object.values(rules.values).flatMap((group) => Object.keys(group as object))
    )
    for (const key of Object.keys(rules.read_only)) {
      expect(editable.has(key.split('.').slice(1).join('.'))).toBe(false)
    }
  })

  it('reports each stage configuration with that stage service own hash', async () => {
    const harness = createHarness()

    const { configuration } = await harness.service.getRules(IDENTITY)

    // Lane D hashes a wrapper object while A and B hash the normalized settings; each service's
    // own method is called rather than a unified one.
    expect(configuration).toEqual([
      {
        stage: 'intake',
        config_hash: harness.laneA.getConfigHash(
          harness.laneA.getEffectiveSettings(harness.laneA.getDefaultSettings())
        ),
        config_version: harness.laneA.getConfigVersion(),
      },
      {
        stage: 'topic',
        config_hash: harness.laneB.getConfigHash(
          harness.laneB.getEffectiveSettings(harness.laneB.getDefaultSettings())
        ),
        config_version: harness.laneB.getConfigVersion(),
      },
      {
        stage: 'rating',
        config_hash: harness.laneD.getConfigHash(
          harness.laneD.getEffectiveSettings(harness.laneD.getDefaultSettings())
        ),
        config_version: harness.laneD.getConfigVersion(),
      },
    ])
  })

  it('counts the already-processed messages a save would re-rate', async () => {
    const harness = createHarness({ rerateCount: '128' })

    const rules = await harness.service.getRules(IDENTITY)

    expect(rules.rerate_estimate).toBe(128)
    expect(rules.mailbox).toEqual({ connected: true, count: 1 })
  })

  it('returns a null re-rate estimate rather than a wrong number when the count fails', async () => {
    const harness = createHarness({ rerateThrows: true })

    const rules = await harness.service.getRules(IDENTITY)

    expect(rules.rerate_estimate).toBeNull()
  })

  it('reports no connected mailbox when the owner has none', async () => {
    const harness = createHarness()
    harness.spies.listMailboxes.mockResolvedValue([])

    const rules = await harness.service.getRules(IDENTITY)

    expect(rules.mailbox).toEqual({ connected: false, count: 0 })
  })
})

/* ------------------------------------------------------------------------------------------- *
 * patchRules
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailRulesService.patchRules', () => {
  it('writes only the owning stage when the patch touches one group', async () => {
    const harness = createHarness()

    await harness.service.patchRules({
      ...IDENTITY,
      patch: { blocking: { trust_drop_threshold: 25 } },
    })

    expect(harness.spies.saveA).toHaveBeenCalledWith({
      ...IDENTITY,
      settings: { trust_drop_threshold: 25 },
    })
    expect(harness.spies.saveB).not.toHaveBeenCalled()
    expect(harness.spies.saveD).not.toHaveBeenCalled()
  })

  it('merges the three intake-owned groups into one write', async () => {
    const harness = createHarness()

    await harness.service.patchRules({
      ...IDENTITY,
      patch: {
        blocking: { trust_drop_threshold: 25 },
        importance: { relevance_keep_high_threshold: 80 },
        relevance: { known_correspondent_trust_bonus: 4 },
      },
    })

    expect(harness.spies.saveA).toHaveBeenCalledTimes(1)
    expect(harness.spies.saveA).toHaveBeenCalledWith({
      ...IDENTITY,
      settings: {
        trust_drop_threshold: 25,
        relevance_keep_high_threshold: 80,
        known_correspondent_trust_bonus: 4,
      },
    })
    expect(harness.spies.saveB).not.toHaveBeenCalled()
    expect(harness.spies.saveD).not.toHaveBeenCalled()
  })

  it('writes both owning services when the patch spans blocking and autonomy', async () => {
    const harness = createHarness()

    await harness.service.patchRules({
      ...IDENTITY,
      patch: {
        blocking: { rspamd_reject_penalty: 30 },
        autonomy: { ai_takeover_enabled: false },
      },
    })

    expect(harness.spies.saveA).toHaveBeenCalledWith({
      ...IDENTITY,
      settings: { rspamd_reject_penalty: 30 },
    })
    expect(harness.spies.saveD).toHaveBeenCalledWith({
      ...IDENTITY,
      settings: { ai_takeover_enabled: false },
    })
    expect(harness.spies.saveB).not.toHaveBeenCalled()
  })

  it('returns the state after the write', async () => {
    const harness = createHarness()
    harness.spies.getSettingsA.mockResolvedValueOnce(harness.laneA.getDefaultSettings())
    harness.spies.saveA.mockImplementation(async ({ settings }) => {
      const next = harness.laneA.normalizeSettings({
        ...harness.laneA.getDefaultSettings(),
        ...settings,
      })
      harness.spies.getSettingsA.mockResolvedValue(next)
      return next
    })

    const rules = await harness.service.patchRules({
      ...IDENTITY,
      patch: { blocking: { trust_drop_threshold: 25 } },
    })

    expect(rules.values.blocking.trust_drop_threshold).toBe(25)
    expect(inboundEmailRulesSchema.safeParse(rules).success).toBe(true)
  })

  describe('security property: operational keys are unwritable through this surface', () => {
    // §6.2 lists the operational keys this surface shows but never offers to change. Nothing
    // filters them on the way in — the strict contract parse rejecting unknown keys IS the
    // mechanism that keeps them unwritable. If this ever degrades to "ignore unknown keys", a
    // caller can write embedding_model or preview_limit through the rules endpoint.
    it.each<[string, string, unknown]>([
      ['blocking', 'preview_limit', 200],
      ['blocking', 'allow_salvage', false],
      ['blocking', 'enabled', false],
      ['routing', 'embedding_model', 'evil-model'],
      ['routing', 'top_hat_count', 20],
      ['lean', 'exclusion_penalty_weight', 0.9],
      ['autonomy', 'sent_reference_max_emails', 1000],
    ])('rejects %s.%s and writes nothing', async (group, key, value) => {
      const harness = createHarness()

      await expect(
        harness.service.patchRules({ ...IDENTITY, patch: { [group]: { [key]: value } } })
      ).rejects.toBeInstanceOf(ValidationError)

      expect(harness.spies.saveA).not.toHaveBeenCalled()
      expect(harness.spies.saveB).not.toHaveBeenCalled()
      expect(harness.spies.saveD).not.toHaveBeenCalled()
    })

    it('rejects an unknown group and writes nothing', async () => {
      const harness = createHarness()

      await expect(
        harness.service.patchRules({ ...IDENTITY, patch: { scope: { max_emails: 1000 } } })
      ).rejects.toBeInstanceOf(ValidationError)

      expect(harness.spies.saveA).not.toHaveBeenCalled()
      expect(harness.spies.saveB).not.toHaveBeenCalled()
      expect(harness.spies.saveD).not.toHaveBeenCalled()
    })

    it('rejects an operational key in a simulate patch too', async () => {
      const harness = createHarness()

      await expect(
        harness.service.simulate({ ...IDENTITY, patch: { blocking: { preview_limit: 200 } } })
      ).rejects.toBeInstanceOf(ValidationError)
    })
  })

  describe('values are validated against the owning lane bounds', () => {
    it.each<[string, string, unknown]>([
      ['blocking', 'trust_drop_threshold', 150],
      ['blocking', 'trust_drop_threshold', -1],
      ['blocking', 'rspamd_score_multiplier', 9],
      ['relevance', 'known_correspondent_trust_bonus', 80],
      ['routing', 'route_normal_threshold', 1.4],
      ['autonomy', 'ai_takeover_min_confidence', 2],
      ['lean', 'sent_volume_weight', 3],
    ])('rejects %s.%s = %s and writes nothing', async (group, key, value) => {
      const harness = createHarness()

      await expect(
        harness.service.patchRules({ ...IDENTITY, patch: { [group]: { [key]: value } } })
      ).rejects.toBeInstanceOf(ValidationError)

      expect(harness.spies.saveA).not.toHaveBeenCalled()
      expect(harness.spies.saveB).not.toHaveBeenCalled()
      expect(harness.spies.saveD).not.toHaveBeenCalled()
    })

    it('accepts a value exactly on the boundary the lane enforces', async () => {
      const harness = createHarness()

      await harness.service.patchRules({
        ...IDENTITY,
        patch: { blocking: { trust_drop_threshold: 100 }, lean: { sent_volume_weight: 1 } },
      })

      expect(harness.spies.saveA).toHaveBeenCalledWith({
        ...IDENTITY,
        settings: { trust_drop_threshold: 100 },
      })
      expect(harness.spies.saveD).toHaveBeenCalledWith({
        ...IDENTITY,
        settings: { sent_volume_weight: 1 },
      })
    })

    it('validates every stage before writing any of them', async () => {
      const harness = createHarness()

      await expect(
        harness.service.patchRules({
          ...IDENTITY,
          patch: {
            blocking: { trust_drop_threshold: 25 },
            autonomy: { ai_takeover_min_confidence: 5 },
          },
        })
      ).rejects.toBeInstanceOf(ValidationError)

      expect(harness.spies.saveA).not.toHaveBeenCalled()
      expect(harness.spies.saveD).not.toHaveBeenCalled()
    })
  })

  it('reports which stages were applied when a later stage write fails', async () => {
    // Cross-stage writes cannot share a transaction. Validation happens up front, writes are
    // sequenced intake -> topic -> rating and abort on the first failure, so the state left
    // behind is always a prefix — and the caller is told exactly what that prefix is.
    const harness = createHarness()
    harness.spies.saveD.mockRejectedValue(new Error('user_settings write failed'))

    const failure = await harness.service
      .patchRules({
        ...IDENTITY,
        patch: {
          blocking: { trust_drop_threshold: 25 },
          autonomy: { ai_takeover_enabled: false },
        },
      })
      .catch((error: unknown) => error)

    expect(failure).toBeInstanceOf(InboundEmailRulesPartialWriteError)
    const partial = failure as InboundEmailRulesPartialWriteError
    expect(partial.appliedStages).toEqual(['intake'])
    expect(partial.failedStage).toBe('rating')
    expect(harness.spies.saveA).toHaveBeenCalledTimes(1)
  })
})

/* ------------------------------------------------------------------------------------------- *
 * simulate
 * ------------------------------------------------------------------------------------------- */

describe('InboundEmailRulesService.simulate', () => {
  const storedRows = {
    qualifications: [qualificationRow()],
    ratings: [ratingRow()],
  }

  it('persists nothing on any stage service', async () => {
    const harness = createHarness(storedRows)

    await harness.service.simulate({
      ...IDENTITY,
      patch: {
        blocking: { trust_drop_threshold: 40 },
        routing: { route_hold_threshold: 0.5 },
        lean: { lane_b_semantic_weight: 0.9 },
        autonomy: { ai_takeover_enabled: false },
      },
    })

    expect(harness.spies.saveA).not.toHaveBeenCalled()
    expect(harness.spies.saveB).not.toHaveBeenCalled()
    expect(harness.spies.saveD).not.toHaveBeenCalled()
  })

  it('takes before from the stored rows and after from the intake preview', async () => {
    const harness = createHarness(storedRows)
    harness.spies.qualifyMessage.mockResolvedValue(qualified('quarantine'))

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { blocking: { trust_drop_threshold: 40 } },
    })

    expect(simulation.sample_size).toBe(1)
    expect(simulation.changed_count).toBe(1)
    expect(simulation.rows[0]?.before).toEqual({
      verdict: 'accepted',
      confidence: 'high',
      importance: 'normal',
      urgency: 'low',
      handled_by: { id: 'hat-1', name: 'Head of Sales' },
    })
    expect(simulation.rows[0]?.after).toEqual({
      verdict: 'held_back',
      confidence: null,
      importance: 'high',
      urgency: 'normal',
      handled_by: { id: 'hat-1', name: 'Head of Sales' },
    })
    expect(simulation.rows[0]?.availability.status).toBe('complete')
    expect(simulation.rows[0]?.after_facts?.topic.route_decision).toBe('normal')
    expect(simulation.rows[0]?.changed).toBe(true)
    expect(simulation.rows[0]?.sender).toEqual({
      address: 'dana@example.com',
      name: 'Dana Kern',
    })
    expect(inboundEmailSimulationSchema.safeParse(simulation).success).toBe(true)
  })

  it('marks a row unchanged when the patched settings produce the same verdict', async () => {
    const harness = createHarness(storedRows)
    harness.spies.qualifyMessage.mockResolvedValue(qualified('keep_high'))
    harness.spies.previewDecision.mockResolvedValue(
      laneDResult({ importance_band: 'normal', urgency_band: 'low' })
    )

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { blocking: { trust_drop_threshold: 16 } },
    })

    expect(simulation.rows[0]?.changed).toBe(false)
    expect(simulation.changed_count).toBe(0)
  })

  it('re-runs the complete pipeline for a lean-only patch and reports it simulated', async () => {
    const harness = createHarness(storedRows)
    harness.spies.qualifyMessage.mockResolvedValue(qualified('keep_high'))
    harness.spies.previewDecision.mockResolvedValue(
      laneDResult({ importance_band: 'high', urgency_band: 'high' })
    )

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { lean: { lane_b_semantic_weight: 0.9 } },
    })

    expect(harness.spies.qualifyMessage).toHaveBeenCalledTimes(1)
    expect(harness.spies.previewSemantic).toHaveBeenCalledTimes(1)
    expect(harness.spies.previewDecision).toHaveBeenCalledTimes(1)
    expect(simulation.simulated_groups).toEqual(['lean'])
    expect(simulation.unsupported_groups).toEqual([])
    expect(simulation.rows[0]?.after).toEqual({
      verdict: 'accepted',
      confidence: 'high',
      importance: 'high',
      urgency: 'high',
      handled_by: { id: 'hat-1', name: 'Head of Sales' },
    })
    expect(simulation.rows[0]?.changed).toBe(true)
  })

  it('shows an absent rating rather than a stale one when the rating stage stops completing', async () => {
    const harness = createHarness(storedRows)
    harness.spies.previewDecision.mockResolvedValue(
      laneDResult({ decision_status: 'skipped', importance_band: null, urgency_band: null })
    )

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { lean: { relationship_weight: 0.9 } },
    })

    expect(simulation.rows[0]?.after?.importance).toBeNull()
    expect(simulation.rows[0]?.after?.urgency).toBeNull()
    expect(simulation.rows[0]?.after?.handled_by).toBeNull()
  })

  it('passes the patched rating settings and the sample scope to the rating preview', async () => {
    const harness = createHarness(storedRows)
    const calls: Array<{ settings?: { lane_b_semantic_weight: number }; scope?: unknown }> = []
    harness.spies.previewDecision.mockImplementation(async (input) => {
      calls.push({ settings: input.settings, scope: input.scope })
      return laneDResult()
    })

    await harness.service.simulate({
      ...IDENTITY,
      patch: { lean: { lane_b_semantic_weight: 0.9 } },
      window: '30d',
    })

    expect(calls[0]?.settings?.lane_b_semantic_weight).toBe(0.9)
    expect(calls[0]?.scope).toMatchObject({
      window: '30d',
      direction: 'inbound',
      only_stale: false,
    })
  })

  it('passes non-persisted intake and topic results into rating when stages change together', async () => {
    const harness = createHarness(storedRows)

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: {
        blocking: { trust_drop_threshold: 40 },
        lean: { lane_b_semantic_weight: 0.9 },
      },
    })

    expect(harness.spies.previewDecision).toHaveBeenCalledTimes(1)
    const ratingInput = harness.spies.previewDecision.mock.calls[0]?.[0]
    expect(ratingInput?.laneAOverride).toBeTruthy()
    expect(ratingInput?.laneBOverride).toBeTruthy()
    expect(simulation.simulated_groups).toEqual(['blocking', 'lean'])
    expect(simulation.unsupported_groups).toEqual([])
  })

  it('expresses routing and autonomy through detailed stage facts', async () => {
    const harness = createHarness(storedRows)

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: {
        routing: { route_hold_threshold: 0.5 },
        autonomy: { ai_takeover_min_confidence: 0.9 },
      },
    })

    expect(harness.spies.previewDecision).toHaveBeenCalledTimes(1)
    expect(simulation.simulated_groups).toEqual(['routing', 'autonomy'])
    expect(simulation.unsupported_groups).toEqual([])
    expect(simulation.rows[0]?.after_facts?.topic.route_decision).toBe('normal')
    expect(inboundEmailSimulationSchema.safeParse(simulation).success).toBe(true)
  })

  it('reports no_sample for every requested group when the window holds no mail', async () => {
    const harness = createHarness(storedRows)
    harness.spies.getScopedMessages.mockResolvedValue([])

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { blocking: { trust_drop_threshold: 40 }, lean: { sent_volume_weight: 0.5 } },
    })

    expect(simulation.sample_size).toBe(0)
    expect(simulation.rows).toEqual([])
    expect(simulation.simulated_groups).toEqual([])
    expect(simulation.unsupported_groups).toEqual([
      { group: 'blocking', reason: 'no_sample' },
      { group: 'lean', reason: 'no_sample' },
    ])
    expect(inboundEmailSimulationSchema.safeParse(simulation).success).toBe(true)
  })

  it('retains a row as unavailable when its preview fails', async () => {
    const harness = createHarness(storedRows)
    harness.spies.qualifyMessage.mockRejectedValue(new Error('parser unavailable'))

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { blocking: { trust_drop_threshold: 40 } },
    })

    expect(simulation.rows).toHaveLength(1)
    expect(simulation.rows[0]?.availability).toEqual({
      status: 'unavailable',
      stage: 'intake',
      reason: 'stage_unavailable',
    })
    expect(simulation.rows[0]?.after).toBeNull()
    expect(simulation.rows[0]?.after_facts).toBeNull()
    expect(JSON.stringify(simulation.rows[0])).not.toContain('parser unavailable')
    expect(simulation.simulated_groups).toEqual([])
    expect(simulation.unsupported_groups).toEqual([
      { group: 'blocking', reason: 'stage_unavailable' },
    ])
  })

  it('stops at Topic when its canonical preview returns unavailable', async () => {
    const harness = createHarness(storedRows)
    harness.spies.previewSemantic.mockResolvedValue(
      laneBResult({ semantic_status: 'unavailable', error_json: { provider: 'private detail' } })
    )

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { routing: { route_hold_threshold: 0.5 } },
    })

    expect(harness.spies.previewDecision).not.toHaveBeenCalled()
    expect(simulation.rows[0]).toMatchObject({
      after: null,
      after_facts: null,
      changed: false,
      availability: {
        status: 'unavailable',
        stage: 'topic',
        reason: 'stage_unavailable',
      },
    })
    expect(JSON.stringify(simulation.rows[0])).not.toContain('private detail')
    expect(simulation.simulated_groups).toEqual([])
    expect(simulation.unsupported_groups).toEqual([
      { group: 'routing', reason: 'stage_unavailable' },
    ])
  })

  it('honours the sample size and reports an unrated message without inventing a verdict', async () => {
    const harness = createHarness({ qualifications: [], ratings: [] })
    harness.spies.getScopedMessages.mockResolvedValue([
      scopedMessage({ id: 'msg-1' }),
      scopedMessage({ id: 'msg-2' }),
      scopedMessage({ id: 'msg-3' }),
    ])
    harness.spies.previewDecision.mockResolvedValue(laneDResult())

    const simulation = await harness.service.simulate({
      ...IDENTITY,
      patch: { lean: { sent_volume_weight: 0.5 } },
      sampleSize: 2,
    })

    expect(simulation.sample_size).toBe(2)
    expect(simulation.rows.map((row) => row.id)).toEqual(['msg-1', 'msg-2'])
    expect(simulation.rows[0]?.before).toEqual({
      verdict: 'unrated',
      confidence: null,
      importance: null,
      urgency: null,
      handled_by: null,
    })
  })

  it('pages 25-style Expert drafts with a fingerprint and never writes prototypes', async () => {
    const harness = createHarness(storedRows)
    harness.spies.getScopedMessages.mockResolvedValue([
      scopedMessage({ id: 'msg-1', received_at: new Date('2026-08-08T09:00:00Z') }),
      scopedMessage({ id: 'msg-2', received_at: new Date('2026-08-07T09:00:00Z') }),
    ])

    const first = await harness.service.simulate({
      ...IDENTITY,
      draftSettings: { intake: { trust_drop_threshold: 21 } },
      sampleSize: 1,
    })
    expect(first.next_cursor).toBeTruthy()
    expect(first.draft_fingerprint).toMatch(/^[a-f0-9]{64}$/)
    expect(harness.spies.previewPrototypeEmbeddings).toHaveBeenCalledTimes(1)
    expect(harness.spies.previewSemantic.mock.calls[0]?.[0]).toMatchObject({
      allowPrototypeWrites: false,
    })

    const second = await harness.service.simulate({
      ...IDENTITY,
      draftSettings: { intake: { trust_drop_threshold: 21 } },
      sampleSize: 1,
      cursor: first.next_cursor ?? undefined,
      draftFingerprint: first.draft_fingerprint,
    })
    expect(second.rows.map((row) => row.id)).toEqual(['msg-2'])
  })
})
