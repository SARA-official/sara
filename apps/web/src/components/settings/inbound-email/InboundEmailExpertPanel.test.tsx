import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import {
  INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS,
  INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS,
} from '@sara/contracts'
import { describe, expect, it, vi } from 'vitest'
import type { ReactElement } from 'react'

import type {
  InboundEmailExpertLaneResponse,
  InboundEmailExpertSettingsPatchRequest,
  InboundEmailExpertSettingsResponse,
  InboundEmailSimulation,
  InboundEmailSimulationFacts,
  InboundEmailSimulationRow,
} from '@/lib/api/settings-inbound-email'

import {
  InboundEmailExpertPanel,
  type InboundEmailExpertPanelProps,
} from './InboundEmailExpertPanel'
import { renderInboundEmail as renderInboundEmailBase } from './test-utils'

vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({
    user: {
      id: 'expert-preview-user',
      app_metadata: { tenant_id: 'expert-preview-tenant' },
    },
  }),
  getTenantId: () => 'expert-preview-tenant',
}))

function createPreviewQueryClient() {
  return new QueryClient({
    defaultOptions: {
      queries: { retry: false },
    },
  })
}

function renderInboundEmail(ui: ReactElement, queryClient = createPreviewQueryClient()) {
  return renderInboundEmailBase(
    <QueryClientProvider client={queryClient}>{ui}</QueryClientProvider>
  )
}

type SimulatePreviewInput = Parameters<
  NonNullable<InboundEmailExpertPanelProps['simulatePreview']>
>[0]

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

const topic = {
  enabled: true,
  embedding_provider: 'sentence_transformers',
  embedding_model: 'bge-small',
  embedding_version: '2026-08-24',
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
}

const rating = {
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
  sent_reference_window: '90d' as const,
  sent_reference_max_emails: 500 as const,
  sent_reference_mailbox_mode: 'scope' as const,
  sent_reference_mailbox_id: null,
  ai_takeover_enabled: true,
  ai_takeover_min_confidence: 0.68,
}

function makeSettings(options?: {
  connected?: boolean
  compact?: boolean
}): InboundEmailExpertSettingsResponse {
  return {
    schema: 'sara.inbound-email-expert-settings.v1',
    qualification: {
      security: { method: 'rspamd', fallback: 'deterministic', llm_usage: 'never' },
      intake: { method: 'deterministic', llm_usage: 'never' },
      topic: { method: 'embeddings', llm_usage: 'never' },
      rating: { method: 'deterministic', llm_usage: 'never' },
      post_keep_enrichment: {
        method: 'deterministic_extraction',
        llm_usage: 'optional_post_keep',
      },
    },
    mailbox: { connected: options?.connected ?? true, count: options?.connected === false ? 0 : 1 },
    lanes: {
      intake: {
        lane: 'intake',
        revision: 'hash-intake',
        config_version: 'intake-v1',
        values: intake,
        defaults: intake,
        effective_values: intake,
        editable_fields: options?.compact ? [] : [...INBOUND_EMAIL_EXPERT_INTAKE_EDITABLE_FIELDS],
        read_only_fields: [],
      },
      topic: {
        lane: 'topic',
        revision: 'hash-topic',
        config_version: 'topic-v1',
        values: topic,
        defaults: topic,
        effective_values: topic,
        editable_fields: options?.compact ? [] : [...INBOUND_EMAIL_EXPERT_TOPIC_EDITABLE_FIELDS],
        read_only_fields: ['assigned_cluster_bonus', 'high_similarity_cluster_bonus'],
      },
      rating: {
        lane: 'rating',
        revision: 'hash-rating',
        config_version: 'rating-v1',
        values: rating,
        defaults: rating,
        effective_values: rating,
        editable_fields: options?.compact ? [] : [...INBOUND_EMAIL_EXPERT_RATING_EDITABLE_FIELDS],
        read_only_fields: [],
      },
    },
  }
}

function facts(input: {
  verdict: 'accepted' | 'blocked'
  trust: number
  relevance: number
}): InboundEmailSimulationFacts {
  return {
    intake: {
      status: 'complete',
      trust_score: input.trust,
      relevance_score: input.relevance,
      verdict: input.verdict,
      confidence: input.verdict === 'accepted' ? 'high' : 'normal',
      reasons: ['auth_pass'],
      trust_factors: [{ code: 'known_correspondent_bonus', value: 12 }],
      relevance_factors: [{ code: 'reply_thread_bonus', value: 8 }],
    },
    topic: {
      status: 'complete',
      score: 0.81,
      best_match: { id: 'hat-finance', name: 'Finance' },
      candidates: [{ hat: { id: 'hat-ops', name: 'Operations' }, score: 0.44 }],
      route_decision: 'normal',
      reasons: [{ code: 'known_sender_route_bonus', value: 0.05 }],
    },
    rating: {
      status: 'complete',
      importance: { band: 'high', score: 0.77 },
      urgency: { band: 'normal', score: 0.51 },
      handled_by: { id: 'hat-finance', name: 'Finance' },
      handled_by_score: 0.81,
      takeover: {
        status: 'suggested',
        confidence: 0.86,
        agent_id: 'agent-1',
        reasons: ['matched_agent'],
      },
      reasons: ['relationship_weight'],
    },
  }
}

function row(input: {
  id: string
  subject: string
  afterVerdict?: 'accepted' | 'blocked'
  unavailable?: boolean
}): InboundEmailSimulationRow {
  const beforeFacts = facts({ verdict: 'accepted', trust: 72, relevance: 64 })
  const afterVerdict = input.afterVerdict ?? 'accepted'
  const afterFacts = input.unavailable
    ? null
    : facts({ verdict: afterVerdict, trust: afterVerdict === 'accepted' ? 74 : 12, relevance: 61 })
  return {
    id: input.id,
    received_at: '2026-08-25T09:15:00.000Z',
    sender: { address: 'ada@example.com', name: 'Ada Lovelace' },
    subject: input.subject,
    before: {
      verdict: 'accepted',
      confidence: 'high',
      importance: 'high',
      urgency: 'normal',
      handled_by: { id: 'hat-finance', name: 'Finance' },
    },
    after: input.unavailable
      ? null
      : {
          verdict: afterVerdict,
          confidence: afterVerdict === 'accepted' ? 'high' : 'normal',
          importance: afterVerdict === 'accepted' ? 'high' : null,
          urgency: afterVerdict === 'accepted' ? 'normal' : null,
          handled_by: afterVerdict === 'accepted' ? { id: 'hat-finance', name: 'Finance' } : null,
        },
    before_facts: beforeFacts,
    after_facts: afterFacts,
    availability: input.unavailable
      ? { status: 'unavailable', stage: 'topic', reason: 'stage_unavailable' }
      : { status: 'complete', stage: null, reason: null },
    changed: afterVerdict !== 'accepted',
  }
}

function simulation(input: {
  rows: InboundEmailSimulationRow[]
  cursor?: string | null
  fingerprint?: string
}): InboundEmailSimulation {
  return {
    schema: 'sara.inbound-email-simulation.v1',
    window: {
      key: '7d',
      from: '2026-08-18T00:00:00.000Z',
      to: '2026-08-25T12:00:00.000Z',
    },
    sample_size: input.rows.length,
    changed_count: input.rows.filter((candidate) => candidate.changed).length,
    rows: input.rows,
    next_cursor: input.cursor ?? null,
    draft_fingerprint: input.fingerprint ?? 'a'.repeat(64),
    simulated_groups: ['blocking', 'importance', 'relevance', 'routing', 'autonomy', 'lean'],
    unsupported_groups: [],
  }
}

describe('InboundEmailExpertPanel', () => {
  it('keeps the mailbox empty state free of expert controls', async () => {
    renderInboundEmail(
      <InboundEmailExpertPanel loadSettings={async () => makeSettings({ connected: false })} />
    )

    expect(
      await screen.findByText('No mailbox is connected, so there is nothing to rate yet.')
    ).toBeVisible()
    expect(screen.queryByRole('button', { name: 'Save level' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Preview: effect/ })).not.toBeInTheDocument()
  })

  it('uses the canonical pipeline hierarchy and makes all runtime-effective tuning values editable', async () => {
    renderInboundEmail(<InboundEmailExpertPanel loadSettings={async () => makeSettings()} />)

    expect(await screen.findByText('How inbound email is processed')).toBeVisible()
    expect(screen.getByLabelText('Trust block threshold')).toHaveAttribute('max', '100')
    expect(screen.getByLabelText('Priority route threshold')).toHaveAttribute('step', '0.01')
    expect(screen.getByLabelText('Intake relevance weight')).toHaveAttribute('max', '2')
    expect(screen.getByRole('switch', { name: 'Optional handling suggestion' })).toBeEnabled()
    fireEvent.click(screen.getAllByRole('button', { name: /Technical diagnostic values/ })[0]!)
    expect(screen.getAllByText('Forced to zero by runtime')).toHaveLength(2)
    expect(screen.getAllByRole('button', { name: 'Save level' })).toHaveLength(3)
    expect(screen.getAllByText('No changes')).toHaveLength(3)
  })

  it('saves only the changed stage through the existing revision fence', async () => {
    const saveSettings = vi.fn(
      async ({ patch }: { patch: InboundEmailExpertSettingsPatchRequest }) =>
        ({
          schema: 'sara.inbound-email-expert-settings.v1',
          lane: {
            ...makeSettings().lanes.intake,
            values: { ...intake, ...patch.changes },
            effective_values: { ...intake, ...patch.changes },
            revision: 'hash-intake-2',
          },
        }) as InboundEmailExpertLaneResponse
    )
    renderInboundEmail(
      <InboundEmailExpertPanel
        loadSettings={async () => makeSettings()}
        saveSettings={saveSettings}
      />
    )

    fireEvent.change(await screen.findByLabelText('Trust block threshold'), {
      target: { value: '18' },
    })
    fireEvent.click(screen.getAllByRole('button', { name: 'Save level' })[0]!)

    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    expect(saveSettings).toHaveBeenCalledWith({
      patch: {
        lane: 'intake',
        expected_revision: 'hash-intake',
        changes: { trust_drop_threshold: 18 },
      },
    })
  })

  it('runs only after an explicit preview action and keeps nonaccepted and unavailable rows visible', async () => {
    const simulatePreview = vi.fn(async (_input: SimulatePreviewInput) =>
      simulation({
        rows: [
          row({ id: 'changed', subject: 'Quarterly plan', afterVerdict: 'blocked' }),
          row({ id: 'unavailable', subject: 'Provider notice', unavailable: true }),
        ],
      })
    )
    renderInboundEmail(
      <InboundEmailExpertPanel
        loadSettings={async () => makeSettings({ compact: true })}
        simulatePreview={simulatePreview}
      />
    )

    const previewTrigger = await screen.findByRole('button', {
      name: /Preview: effect on messages/,
    })
    expect(previewTrigger.parentElement).toHaveClass(
      'bottom-[calc(var(--sara-measure-mobile-tab-bar)+env(safe-area-inset-bottom,0px)+var(--sara-space-4))]',
      'md:bottom-sara-4'
    )
    fireEvent.click(previewTrigger)
    expect(simulatePreview).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: 'Calculate effect' }))

    const changedSubject = await screen.findByRole('button', {
      name: 'Open details for Quarterly plan',
    })
    expect(screen.getByRole('button', { name: 'Open details for Provider notice' })).toBeVisible()
    const changedRow = changedSubject.closest('li')
    expect(changedRow).toHaveAttribute('data-changed', 'true')
    expect(changedRow?.className).not.toContain('opacity')
    expect(simulatePreview).toHaveBeenCalledWith(
      expect.objectContaining({ window: '7d', sampleSize: 10 })
    )
    const firstCall = simulatePreview.mock.calls[0]
    expect(firstCall).toBeDefined()
    expect(firstCall![0]).not.toHaveProperty('signal')
    const draftSettings = firstCall![0].draftSettings
    expect(draftSettings.topic).not.toHaveProperty('assigned_cluster_bonus')
    expect(draftSettings.topic).not.toHaveProperty('high_similarity_cluster_bonus')

    fireEvent.click(changedSubject)
    const details = screen.getByRole('complementary', { name: 'Measured details' })
    const draftTrustMetric = within(details).getByText('Trust').closest('div')
    expect(draftTrustMetric).not.toBeNull()
    expect(within(draftTrustMetric as HTMLElement).getByText('12')).toBeVisible()
    expect(within(details).getByText(/would not be accepted/)).toBeVisible()

    fireEvent.click(screen.getByRole('button', { name: 'Open details for Provider notice' }))
    expect(within(details).getByText(/reliable preview could not be calculated/)).toBeVisible()
    const unavailableDraftOutcome = within(details).getByText('Preview unavailable').parentElement
    expect(unavailableDraftOutcome).not.toBeNull()
    expect(within(unavailableDraftOutcome as HTMLElement).queryByText('Accepted')).toBeNull()
    expect(within(details).getByRole('alert')).toHaveTextContent(
      'The required processing stage was unavailable.'
    )
    expect(within(details).getAllByText('Complete')).not.toHaveLength(0)
    expect(within(details).getByText('Routed normally')).toBeVisible()
    expect(within(details).getByText(/Suggested ·/)).toBeVisible()
    fireEvent.click(within(details).getByRole('button', { name: 'Close mail details' }))
    expect(
      within(details).getByText(
        'Select a message to inspect numbers, reasons, and before-and-after values.'
      )
    ).toBeVisible()
  })

  it('retains prior pages and binds load-more to the server fingerprint', async () => {
    const fingerprint = 'b'.repeat(64)
    const simulatePreview = vi
      .fn()
      .mockResolvedValueOnce(
        simulation({
          rows: [row({ id: 'first', subject: 'First page' })],
          cursor: 'cursor-page-2',
          fingerprint,
        })
      )
      .mockResolvedValueOnce(
        simulation({ rows: [row({ id: 'second', subject: 'Second page' })], fingerprint })
      )
    renderInboundEmail(
      <InboundEmailExpertPanel
        loadSettings={async () => makeSettings({ compact: true })}
        simulatePreview={simulatePreview}
      />
    )

    fireEvent.click(await screen.findByRole('button', { name: /Preview: effect on messages/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Calculate effect' }))
    expect(await screen.findByText('First page')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Show older mail' }))

    expect(await screen.findByText('Second page')).toBeVisible()
    expect(screen.getByText('First page')).toBeVisible()
    expect(simulatePreview.mock.calls[1]?.[0]).toEqual(
      expect.objectContaining({
        cursor: 'cursor-page-2',
        draftFingerprint: fingerprint,
        sampleSize: 10,
      })
    )
  })

  it('marks a calculated result stale after the draft changes and requires recalculation', async () => {
    const simulatePreview = vi.fn(async () =>
      simulation({
        rows: [row({ id: 'first', subject: 'Draft-sensitive message' })],
        cursor: 'next',
      })
    )
    renderInboundEmail(
      <InboundEmailExpertPanel
        loadSettings={async () => makeSettings()}
        simulatePreview={simulatePreview}
      />
    )

    fireEvent.click(await screen.findByRole('button', { name: /Preview: effect on messages/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Calculate effect' }))
    expect(await screen.findByText('Draft-sensitive message')).toBeVisible()
    fireEvent.change(screen.getByLabelText('Trust block threshold'), { target: { value: '19' } })

    expect(screen.getByText(/result is out of date/)).toBeVisible()
    expect(screen.getByRole('button', { name: 'Show older mail' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Calculate again' })).toBeEnabled()
  })

  it('continues one explicit first-page calculation across SPA unmount and hydrates on return', async () => {
    const queryClient = createPreviewQueryClient()
    let resolveSimulation: ((value: InboundEmailSimulation) => void) | undefined
    const simulatePreview = vi.fn(
      (_input: SimulatePreviewInput) =>
        new Promise<InboundEmailSimulation>((resolve) => {
          resolveSimulation = resolve
        })
    )
    const panel = (
      <InboundEmailExpertPanel
        loadSettings={async () => makeSettings({ compact: true })}
        simulatePreview={simulatePreview}
      />
    )
    const firstMount = renderInboundEmail(panel, queryClient)

    fireEvent.click(await screen.findByRole('button', { name: /Preview: effect on messages/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Calculate effect' }))
    await waitFor(() => expect(simulatePreview).toHaveBeenCalledTimes(1))
    const firstCall = simulatePreview.mock.calls[0]
    expect(firstCall).toBeDefined()
    expect(firstCall![0]).not.toHaveProperty('signal')
    firstMount.rerenderInboundEmail(
      <QueryClientProvider client={queryClient}>{null}</QueryClientProvider>
    )

    firstMount.rerenderInboundEmail(
      <QueryClientProvider client={queryClient}>{panel}</QueryClientProvider>
    )
    fireEvent.click(await screen.findByRole('button', { name: /Preview: effect on messages/ }))
    expect(simulatePreview).toHaveBeenCalledTimes(1)

    await act(async () => {
      resolveSimulation?.(
        simulation({ rows: [row({ id: 'resumed', subject: 'Hydrated after return' })] })
      )
    })

    expect(await screen.findByText('Hydrated after return')).toBeVisible()
    expect(simulatePreview).toHaveBeenCalledTimes(1)
  })

  it('does not show iOS Load failed when closing intentionally aborts an older-page request', async () => {
    const simulatePreview = vi
      .fn((_input: SimulatePreviewInput): Promise<InboundEmailSimulation> => {
        return Promise.resolve(simulation({ rows: [] }))
      })
      .mockResolvedValueOnce(
        simulation({
          rows: [row({ id: 'first', subject: 'Retained first page' })],
          cursor: 'cursor-page-2',
        })
      )
      .mockImplementationOnce(
        (input) =>
          new Promise<InboundEmailSimulation>((_resolve, reject) => {
            input.signal?.addEventListener('abort', () => reject(new TypeError('Load failed')), {
              once: true,
            })
          })
      )
    renderInboundEmail(
      <InboundEmailExpertPanel
        loadSettings={async () => makeSettings({ compact: true })}
        simulatePreview={simulatePreview}
      />
    )

    fireEvent.click(await screen.findByRole('button', { name: /Preview: effect on messages/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Calculate effect' }))
    expect(await screen.findByText('Retained first page')).toBeVisible()
    fireEvent.click(screen.getByRole('button', { name: 'Show older mail' }))
    await waitFor(() => expect(simulatePreview).toHaveBeenCalledTimes(2))
    fireEvent.click(screen.getByRole('button', { name: 'Close preview' }))

    fireEvent.click(await screen.findByRole('button', { name: /Preview: effect on messages/ }))
    expect(screen.queryByText('Load failed')).not.toBeInTheDocument()
    expect(screen.getByText('Retained first page')).toBeVisible()
  })

  it('still surfaces a real first-page network failure', async () => {
    const simulatePreview = vi.fn(async () => {
      throw new TypeError('Actual network failure')
    })
    renderInboundEmail(
      <InboundEmailExpertPanel
        loadSettings={async () => makeSettings({ compact: true })}
        simulatePreview={simulatePreview}
      />
    )

    fireEvent.click(await screen.findByRole('button', { name: /Preview: effect on messages/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Calculate effect' }))

    expect(await screen.findByText('Actual network failure')).toBeVisible()
  })
})
