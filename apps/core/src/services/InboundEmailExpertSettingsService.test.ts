import { describe, expect, it, vi } from 'vitest'

import type { EmailGateLaneASettings } from './EmailGateLaneAService'
import type { EmailGateLaneBSettings } from './EmailGateLaneBService'
import type { EmailGateLaneDSettings } from './EmailGateLaneDService'
import type { EmailGateMailboxOption } from './EmailGateScopeService'
import { EmailGateSettingsRevisionConflictError } from './EmailGateSettingsMutationService'
import {
  InboundEmailExpertSettingsService,
  type InboundEmailExpertLaneDependencies,
  type InboundEmailExpertScopeDependency,
} from './InboundEmailExpertSettingsService'

const IDENTITY = { tenantId: 'tenant-1', userId: 'user-1' }

const INTAKE: EmailGateLaneASettings = {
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
  abandoned_lease_recovery_days: 60,
  preview_limit: 50,
}

const TOPIC: EmailGateLaneBSettings = {
  enabled: true,
  embedding_provider: 'sentence_transformers',
  embedding_model: 'multilingual-e5-small',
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
  assigned_cluster_bonus: 0.4,
  high_similarity_cluster_bonus: 0.3,
  high_similarity_threshold: 0.82,
  cold_outreach_penalty: 0.18,
  newsletter_penalty: 0.08,
  low_confidence_lane_a_penalty: 0.05,
  preview_limit: 50,
}

const RATING: EmailGateLaneDSettings = {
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
}

function revision(settings: object): string {
  return `revision:${JSON.stringify(settings)}`
}

function createLanes(): InboundEmailExpertLaneDependencies {
  const intake = { ...INTAKE }
  const topic = { ...TOPIC }
  const rating = { ...RATING }
  return {
    intake: {
      getSettings: vi.fn(async () => ({ ...intake })),
      updateSettings: vi.fn(async ({ settings }) => ({ ...intake, ...settings })),
      getEffectiveSettings: vi.fn((settings) => ({ ...settings })),
      getDefaultSettings: vi.fn(() => ({ ...INTAKE })),
      getConfigVersion: vi.fn(() => 'email_gate_lane_a.v1'),
      getConfigHash: vi.fn((settings) => revision(settings)),
    },
    topic: {
      getSettings: vi.fn(async () => ({ ...topic })),
      updateSettings: vi.fn(async ({ settings }) => ({ ...topic, ...settings })),
      getEffectiveSettings: vi.fn((settings) => ({
        ...settings,
        assigned_cluster_bonus: 0,
        high_similarity_cluster_bonus: 0,
      })),
      getDefaultSettings: vi.fn(() => ({ ...TOPIC })),
      getConfigVersion: vi.fn(() => 'email_gate_lane_b.v1'),
      getConfigHash: vi.fn((settings) => revision(settings)),
    },
    rating: {
      getSettings: vi.fn(async () => ({ ...rating })),
      updateSettings: vi.fn(async ({ settings }) => ({ ...rating, ...settings })),
      getEffectiveSettings: vi.fn((settings) => ({ ...settings })),
      getDefaultSettings: vi.fn(() => ({ ...RATING })),
      getConfigVersion: vi.fn(() => 'email_gate_lane_d.v2'),
      getConfigHash: vi.fn((settings) => revision(settings)),
    },
  }
}

function createScope(mailboxCount = 1): InboundEmailExpertScopeDependency {
  const mailboxes: EmailGateMailboxOption[] = Array.from({ length: mailboxCount }, (_, index) => ({
    id: `mailbox-${index + 1}`,
    provider: 'google',
    account_label: `Mailbox ${index + 1}`,
    account_email: `mailbox-${index + 1}@example.test`,
    is_primary: index === 0,
  }))
  return { listMailboxes: vi.fn(async () => mailboxes) }
}

function buildService(
  lanes = createLanes(),
  scope: InboundEmailExpertScopeDependency = createScope()
) {
  const service = new InboundEmailExpertSettingsService({ lanes, scope })
  return { service, lanes, scope }
}

describe('InboundEmailExpertSettingsService', () => {
  it('aggregates all lanes and describes qualification without claiming an LLM in A/B/D', async () => {
    const { service } = buildService()

    const response = await service.getSettings(IDENTITY)

    expect(response.qualification).toEqual({
      security: { method: 'rspamd', fallback: 'deterministic', llm_usage: 'never' },
      intake: { method: 'deterministic', llm_usage: 'never' },
      topic: { method: 'embeddings', llm_usage: 'never' },
      rating: { method: 'deterministic', llm_usage: 'never' },
      post_keep_enrichment: {
        method: 'deterministic_extraction',
        llm_usage: 'optional_post_keep',
      },
    })
    expect(response.lanes.topic.values.assigned_cluster_bonus).toBe(0.4)
    expect(response.lanes.topic.effective_values.assigned_cluster_bonus).toBe(0)
    expect(response.lanes.topic.read_only_fields).toContain('assigned_cluster_bonus')
  })

  it.each([
    [0, { connected: false, count: 0 }],
    [2, { connected: true, count: 2 }],
  ])('reports canonical mailbox connectivity for %i active mailboxes', async (count, expected) => {
    const { service } = buildService(createLanes(), createScope(count))

    const response = await service.getSettings(IDENTITY)

    expect(response.mailbox).toEqual(expected)
  })

  it('uses the authenticated tenant and user authority for every aggregate read', async () => {
    const identity = { tenantId: 'tenant-authority', userId: 'user-authority' }
    const lanes = createLanes()
    const scope = createScope(0)
    const { service } = buildService(lanes, scope)

    await service.getSettings(identity)

    expect(scope.listMailboxes).toHaveBeenCalledWith(identity)
    expect(lanes.intake.getSettings).toHaveBeenCalledWith(identity)
    expect(lanes.topic.getSettings).toHaveBeenCalledWith(identity)
    expect(lanes.rating.getSettings).toHaveBeenCalledWith(identity)
  })

  it('delegates the revision-checked write to exactly the selected canonical lane writer', async () => {
    const lanes = createLanes()
    const { service } = buildService(lanes)
    const effectiveTopic = lanes.topic.getEffectiveSettings(TOPIC)

    const response = await service.patchSettings({
      ...IDENTITY,
      request: {
        lane: 'topic',
        expected_revision: revision(effectiveTopic),
        changes: { embedding_model: 'multilingual-e5-large' },
      },
    })

    expect(lanes.topic.updateSettings).toHaveBeenCalledWith({
      ...IDENTITY,
      settings: { embedding_model: 'multilingual-e5-large' },
      expectedRevision: revision(effectiveTopic),
    })
    expect(lanes.intake.updateSettings).not.toHaveBeenCalled()
    expect(lanes.rating.updateSettings).not.toHaveBeenCalled()
    expect(response.lane).toMatchObject({
      lane: 'topic',
      values: { embedding_model: 'multilingual-e5-large', assigned_cluster_bonus: 0.4 },
      effective_values: { embedding_model: 'multilingual-e5-large', assigned_cluster_bonus: 0 },
    })
  })

  it('propagates the canonical lane writer stale conflict as 409', async () => {
    const lanes = createLanes()
    vi.mocked(lanes.intake.updateSettings).mockRejectedValue(
      new EmailGateSettingsRevisionConflictError(revision(INTAKE))
    )
    const { service } = buildService(lanes)

    await expect(
      service.patchSettings({
        ...IDENTITY,
        request: {
          lane: 'intake',
          expected_revision: 'stale-revision',
          changes: { processing_lookback_days: 30 },
        },
      })
    ).rejects.toMatchObject({
      code: 'INBOUND_EMAIL_EXPERT_SETTINGS_STALE',
      statusCode: 409,
    })
    expect(lanes.intake.updateSettings).toHaveBeenCalledOnce()
    expect(lanes.topic.updateSettings).not.toHaveBeenCalled()
    expect(lanes.rating.updateSettings).not.toHaveBeenCalled()
  })
})
