import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  getInboundEmailMessageDetail,
  InboundEmailRequestError,
  type InboundEmailMessageDetail,
} from '@/lib/api/settings-inbound-email'

import { InboundEmailMessagePanel } from './InboundEmailMessagePanel'
import { renderInboundEmail } from './test-utils'

type DetailInput = Parameters<typeof getInboundEmailMessageDetail>[0]
type AdvancedConfiguration = InboundEmailMessageDetail['advanced']['configuration']

/** Two stages is enough to show that the stages are judged one by one. */
function configurationWith(matches: {
  intake: boolean | null
  rating: boolean | null
}): AdvancedConfiguration {
  return [
    {
      stage: 'intake',
      config_hash: 'intake-hash-abc',
      config_version: 'v3',
      lane_version: 'a-7',
      matches_current: matches.intake,
    },
    {
      stage: 'rating',
      config_hash: 'rating-hash-xyz',
      config_version: 'v2',
      lane_version: 'd-4',
      matches_current: matches.rating,
    },
  ]
}

const baseDetail: InboundEmailMessageDetail = {
  schema: 'sara.inbound-email-message-detail.v1',
  message: {
    id: 'msg-1',
    received_at: '2026-08-08T09:15:00.000Z',
    sender: { address: 'ada@example.com', name: 'Ada Lovelace' },
    subject: 'Quarterly plan',
    excerpt: 'The revised plan is attached.',
  },
  verdict: 'accepted',
  confidence: 'high',
  security: {
    checked: true,
    score: 1.4,
    action: 'no action',
    authentication: {
      result: 'verified',
      mechanisms: [
        { name: 'spf', result: 'pass' },
        { name: 'dkim', result: 'pass' },
      ],
    },
  },
  intake: {
    verdict: 'accepted',
    confidence: 'high',
    trust: {
      level: 'trusted',
      score: 72,
      factors: [
        { code: 'known_correspondent_bonus', value: 12 },
        { code: 'auth_bonus', value: 8 },
      ],
    },
    relevance: {
      score: 64,
      factors: [{ code: 'reply_thread_bonus', value: 15 }],
    },
    reasons: ['reply_thread', 'auth_pass'],
    processed_at: '2026-08-08T09:15:04.000Z',
  },
  intake_absence: null,
  topic: {
    best_match: { id: 'hat-1', name: 'Finance' },
    score: 0.81,
    candidates: [{ hat: { id: 'hat-2', name: 'Operations' }, score: 0.44 }],
    route_decision: 'normal',
    processed_at: '2026-08-08T09:15:09.000Z',
  },
  topic_absence: null,
  rating: {
    importance: { band: 'high', score: 0.77 },
    urgency: { band: 'normal', score: 0.51 },
    handled_by: { id: 'hat-1', name: 'Finance' },
    handled_by_score: 0.81,
    takeover: {
      status: 'suggested',
      confidence: 0.86,
      agent: { id: 'agent-1', name: 'Finance assistant' },
      reasons: ['matched_agent'],
    },
    processed_at: '2026-08-08T09:15:12.000Z',
  },
  rating_absence: null,
  advanced: {
    effective_values: {
      blocking: { trust_drop_threshold: 15 },
      importance: { relevance_keep_high_threshold: 60 },
      relevance: { reply_thread_relevance_bonus: 15 },
      routing: { route_normal_threshold: 0.5 },
      autonomy: { ai_takeover_enabled: true, ai_takeover_min_confidence: 0.7 },
      lean: { lane_a_trust_weight: 0.4 },
      read_only: { embedding_model: 'text-embedding-3-small' },
    },
    configuration: configurationWith({ intake: true, rating: true }),
    timestamps: {
      received_at: '2026-08-08T09:15:00.000Z',
      intake_processed_at: '2026-08-08T09:15:04.000Z',
      topic_processed_at: '2026-08-08T09:15:09.000Z',
      rating_processed_at: '2026-08-08T09:15:12.000Z',
    },
  },
}

function loader(detail: InboundEmailMessageDetail) {
  return vi.fn(async (_input: DetailInput): Promise<InboundEmailMessageDetail> => detail)
}

describe('InboundEmailMessagePanel', () => {
  it('explains the message top to bottom in the order the system decided', async () => {
    renderInboundEmail(
      <InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(baseDetail)} />
    )

    expect(
      await screen.findByText('This message was accepted and passed on to you.')
    ).toBeInTheDocument()
    expect(screen.getByText('Security check')).toBeInTheDocument()
    expect(screen.getByText("The sender's domain was verified.")).toBeInTheDocument()
    expect(screen.getByText('Intake check')).toBeInTheDocument()
    expect(screen.getByText('Topic match')).toBeInTheDocument()
    expect(screen.getByText('Rating')).toBeInTheDocument()
  })

  it('renders intake trust and relevance as named factors, never as raw JSON', async () => {
    renderInboundEmail(
      <InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(baseDetail)} />
    )

    expect(await screen.findByText('Added because you write to this sender')).toBeInTheDocument()
    expect(screen.getByText('Added for sender authentication')).toBeInTheDocument()
    expect(screen.getByText('Added for a reply in your thread')).toBeInTheDocument()
    expect(screen.queryByText(/known_correspondent_bonus/)).not.toBeInTheDocument()
    expect(screen.queryByText(/\{"code"/)).not.toBeInTheDocument()
  })

  /**
   * The defect this test exists to catch: silently showing the intake check's numbers where the
   * rating's would have been. Absence is displayed, never filled in (spec §5).
   */
  it('absence is displayed, never filled in: a skipped rating shows the reason and no importance or urgency anywhere', async () => {
    const detail: InboundEmailMessageDetail = {
      ...baseDetail,
      rating: null,
      rating_absence: { reason: 'skipped', source_status: 'skipped' },
    }
    renderInboundEmail(<InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(detail)} />)

    expect(await screen.findByText('Rating was skipped for this message.')).toBeInTheDocument()
    expect(screen.getByText('Nothing is filled in for a missing result.')).toBeInTheDocument()

    // No rating value is substituted from the intake check or computed here.
    expect(screen.queryByText('Importance')).not.toBeInTheDocument()
    expect(screen.queryByText('Urgency')).not.toBeInTheDocument()
    expect(screen.queryByText('Handled by')).not.toBeInTheDocument()
    expect(screen.queryByText('High')).not.toBeInTheDocument()
    expect(screen.queryByText('Medium')).not.toBeInTheDocument()
    expect(screen.queryByText('Low')).not.toBeInTheDocument()
    expect(screen.queryByText('SARA suggested to handle this')).not.toBeInTheDocument()
    // The intake check itself is untouched: its own numbers still stand where they belong.
    expect(screen.getByText('Trusted')).toBeInTheDocument()
  })

  it('states that topic matching was unavailable instead of omitting the section', async () => {
    const detail: InboundEmailMessageDetail = {
      ...baseDetail,
      topic: null,
      topic_absence: { reason: 'unavailable', source_status: 'unavailable' },
    }
    renderInboundEmail(<InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(detail)} />)

    expect(await screen.findByText('Topic match')).toBeInTheDocument()
    expect(
      screen.getByText('Topic matching was unavailable when this message arrived.')
    ).toBeInTheDocument()
    expect(screen.queryByText('Closest role')).not.toBeInTheDocument()
  })

  it('states that the intake check did not run when only that block is absent', async () => {
    const detail: InboundEmailMessageDetail = {
      ...baseDetail,
      intake: null,
      intake_absence: { reason: 'not_processed', source_status: null },
    }
    renderInboundEmail(<InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(detail)} />)

    expect(
      await screen.findByText('The intake check did not run for this message.')
    ).toBeInTheDocument()
    // The neighbouring blocks are unaffected: each is nullable on its own.
    expect(screen.getAllByText('Finance').length).toBeGreaterThan(0)
    expect(screen.getByText('Closest role')).toBeInTheDocument()
  })

  it('keeps the advanced disclosure collapsed until it is opened, then shows the configuration', async () => {
    renderInboundEmail(
      <InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(baseDetail)} />
    )

    await screen.findByText('Rating')
    expect(screen.queryByText('Effective values')).not.toBeInTheDocument()
    expect(screen.queryByText('intake-hash-abc')).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    expect(await screen.findByText('Effective values')).toBeInTheDocument()
    expect(screen.getByText('intake-hash-abc')).toBeInTheDocument()
    expect(screen.getByText('rating-hash-xyz')).toBeInTheDocument()
    expect(screen.getByText('trust_drop_threshold')).toBeInTheDocument()
    expect(screen.getByText('Configuration')).toBeInTheDocument()
    expect(screen.getByText('Timing')).toBeInTheDocument()
  })

  /**
   * The effective values are the mailbox owner's current ones; the values a past decision used are
   * stored nowhere. When they differ, the disclosure has to say so rather than let today's
   * thresholds read as the inputs to a historical verdict.
   */
  it('says inside the advanced disclosure that the effective values are not the ones that produced the outcome when a stage changed', async () => {
    const detail: InboundEmailMessageDetail = {
      ...baseDetail,
      advanced: {
        ...baseDetail.advanced,
        configuration: configurationWith({ intake: true, rating: false }),
      },
    }
    renderInboundEmail(<InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(detail)} />)

    await screen.findByText('Rating')
    // Not outside the disclosure: the verdict and the evidence above are still accurate.
    expect(
      screen.queryByText(
        'Your rules changed after this message was rated. The values below are the ones in force now, not the ones that produced this outcome.'
      )
    ).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    expect(
      await screen.findByText(
        'Your rules changed after this message was rated. The values below are the ones in force now, not the ones that produced this outcome.'
      )
    ).toBeInTheDocument()
    // And the stage that changed is named, not just the disclosure as a whole.
    expect(screen.getByText('Changed since this message was rated.')).toBeInTheDocument()
    expect(screen.getByText('Unchanged since this message was rated.')).toBeInTheDocument()
  })

  it('makes no claim of change when every stage still matches the current rules', async () => {
    renderInboundEmail(
      <InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(baseDetail)} />
    )

    await screen.findByText('Rating')
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    await screen.findByText('Effective values')
    expect(
      screen.queryByText(
        'Your rules changed after this message was rated. The values below are the ones in force now, not the ones that produced this outcome.'
      )
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Changed since this message was rated.')).not.toBeInTheDocument()
    expect(screen.getAllByText('Unchanged since this message was rated.')).toHaveLength(2)
  })

  it('presents a stage that stamped no configuration as neither matching nor changed', async () => {
    const detail: InboundEmailMessageDetail = {
      ...baseDetail,
      advanced: {
        ...baseDetail.advanced,
        configuration: configurationWith({ intake: null, rating: true }),
      },
    }
    renderInboundEmail(<InboundEmailMessagePanel messageId="msg-1" loadMessage={loader(detail)} />)

    await screen.findByText('Rating')
    fireEvent.click(screen.getByRole('button', { name: /Advanced/ }))

    expect(
      await screen.findByText('No configuration was recorded, so this cannot be answered.')
    ).toBeInTheDocument()
    // A missing answer is not evidence of drift, and it is not evidence of a match either.
    expect(
      screen.queryByText(
        'Your rules changed after this message was rated. The values below are the ones in force now, not the ones that produced this outcome.'
      )
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Changed since this message was rated.')).not.toBeInTheDocument()
    expect(screen.getAllByText('Unchanged since this message was rated.')).toHaveLength(1)
  })

  it('renders the not-found state for a missing id without calling the API', () => {
    const loadMessage = loader(baseDetail)
    renderInboundEmail(<InboundEmailMessagePanel messageId="" loadMessage={loadMessage} />)

    expect(screen.getByText('This message is not available.')).toBeInTheDocument()
    expect(loadMessage).not.toHaveBeenCalled()
  })

  it('renders the forbidden state and offers no action it would refuse', async () => {
    const loadMessage = vi.fn(async (_input: DetailInput): Promise<InboundEmailMessageDetail> => {
      throw new InboundEmailRequestError(403, 'FORBIDDEN', 'Not your mailbox.')
    })
    renderInboundEmail(<InboundEmailMessagePanel messageId="msg-1" loadMessage={loadMessage} />)

    expect(
      await screen.findByText('You do not have access to inbound email settings.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('offers retry on error and calls the loader again', async () => {
    const loadMessage = vi.fn(async (_input: DetailInput): Promise<InboundEmailMessageDetail> => {
      throw new Error('Unable to load this message.')
    })
    renderInboundEmail(<InboundEmailMessagePanel messageId="msg-1" loadMessage={loadMessage} />)

    expect(await screen.findByText('Unable to load this message.')).toBeInTheDocument()
    await waitFor(() => expect(loadMessage).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))

    await waitFor(() => expect(loadMessage).toHaveBeenCalledTimes(2))
  })
})
