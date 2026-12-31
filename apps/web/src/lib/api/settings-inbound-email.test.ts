import { beforeEach, describe, expect, it, vi } from 'vitest'
import { INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS } from '@sara/contracts'

import { authFetch } from '@/lib/auth-utils'
import {
  getInboundEmailExpertSettings,
  getAuthorityDeliverySettings,
  updateAuthorityDeliverySettings,
  simulateInboundEmailExpert,
  updateInboundEmailExpertSettings,
} from './settings-inbound-email'

vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://core.example.test' }))
vi.mock('@/lib/auth-utils', () => ({ authFetch: vi.fn() }))

const intake = {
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
  processing_lookback_days: 30,
  abandoned_lease_recovery_days: 60,
  preview_limit: 50,
}

const intakeLane = {
  lane: 'intake' as const,
  revision: 'hash-intake',
  config_version: 'intake-v1',
  values: intake,
  defaults: intake,
  effective_values: intake,
  editable_fields: [...INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS],
  read_only_fields: [],
}

describe('inbound email Expert settings API', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('fails closed when the GET response is not the shared contract', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ lanes: {} }),
    } as Response)

    await expect(getInboundEmailExpertSettings()).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_INBOUND_EMAIL_EXPERT_SETTINGS_RESPONSE',
    })
  })

  it('sends one discriminated stage patch with its opaque expected revision', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        schema: 'sara.inbound-email-expert-settings.v1',
        lane: {
          ...intakeLane,
          revision: 'hash-intake-2',
          values: { ...intake, preview_limit: 75 },
        },
      }),
    } as Response)

    await expect(
      updateInboundEmailExpertSettings({
        patch: {
          lane: 'intake',
          expected_revision: 'hash-intake',
          changes: { preview_limit: 75 },
        },
      })
    ).resolves.toMatchObject({ lane: { lane: 'intake', revision: 'hash-intake-2' } })

    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/users/settings/inbound-email/expert',
      expect.objectContaining({
        method: 'PATCH',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
      })
    )
    const request = vi.mocked(authFetch).mock.calls[0]?.[1]
    expect(JSON.parse(String(request?.body))).toEqual({
      lane: 'intake',
      expected_revision: 'hash-intake',
      changes: { preview_limit: 75 },
    })
  })

  it('sends Expert drafts and cursor fingerprints to the canonical simulator', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        schema: 'sara.inbound-email-simulation.v1',
        window: {
          key: '7d',
          from: '2026-08-18T00:00:00.000Z',
          to: '2026-08-25T00:00:00.000Z',
        },
        sample_size: 0,
        changed_count: 0,
        rows: [],
        next_cursor: null,
        draft_fingerprint: 'b'.repeat(64),
        simulated_groups: ['blocking', 'importance', 'relevance', 'routing', 'autonomy', 'lean'],
        unsupported_groups: [],
      }),
    } as Response)

    await expect(
      simulateInboundEmailExpert({
        draftSettings: { intake: { trust_drop_threshold: 18 } },
        window: '7d',
        sampleSize: 25,
        cursor: 'page-2',
        draftFingerprint: 'a'.repeat(64),
      })
    ).resolves.toMatchObject({ rows: [], next_cursor: null, draft_fingerprint: 'b'.repeat(64) })

    expect(authFetch).toHaveBeenCalledWith(
      'https://core.example.test/api/users/settings/inbound-email/rules/simulate',
      expect.objectContaining({
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
      })
    )
    const request = vi.mocked(authFetch).mock.calls[0]?.[1]
    expect(JSON.parse(String(request?.body))).toEqual({
      draft_settings: { intake: { trust_drop_threshold: 18 } },
      window: '7d',
      sample_size: 25,
      cursor: 'page-2',
      draft_fingerprint: 'a'.repeat(64),
    })
  })
})

describe('authority delivery sender settings API', () => {
  beforeEach(() => vi.clearAllMocks())

  it('removes every protected sender with an explicit empty list and expected revision', async () => {
    const saved = { senders: [], defaults: ['sender@example.invalid'], revision: 'new' }
    vi.mocked(authFetch).mockResolvedValue({ ok: true, json: async () => saved } as Response)
    await expect(
      updateAuthorityDeliverySettings({ senders: [], expected_revision: 'current' })
    ).resolves.toEqual(saved)
    const [url, init] = vi.mocked(authFetch).mock.calls[0]!
    expect(url).toBe(
      'https://core.example.test/api/users/settings/inbound-email/authority-delivery'
    )
    expect(init).toMatchObject({ method: 'PATCH', cache: 'no-store' })
    expect(JSON.parse(String(init?.body))).toEqual({ senders: [], expected_revision: 'current' })
  })

  it('does not render a malformed sender list as an empty setting', async () => {
    vi.mocked(authFetch).mockResolvedValue({
      ok: true,
      json: async () => ({ senders: null }),
    } as Response)
    await expect(getAuthorityDeliverySettings()).rejects.toMatchObject({
      status: 502,
      code: 'INVALID_AUTHORITY_DELIVERY_SETTINGS_RESPONSE',
    })
  })
})
