import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import enSettings from '@/../messages/en/settings.json'
import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import {
  ReviewCenterRequestError,
  getReviewItem,
  getReviewQueue,
  saveReviewDraft,
  type ReviewItemPresentation,
  type ReviewQueueItemSummary,
} from '@/lib/api/review-center'
import { ReviewQueue } from './ReviewQueue'

vi.mock('@/lib/api/review-center', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/api/review-center')>('@/lib/api/review-center')
  return {
    ...actual,
    getReviewItem: vi.fn(),
    getReviewQueue: vi.fn(),
    saveReviewDraft: vi.fn(),
  }
})

const queueItem: ReviewQueueItemSummary = {
  id: 'item-observation-1',
  title: 'Review source-bound observation',
  source: { value: 'prepared_source', label: 'Prepared source' },
  reviewType: { value: 'representative_evidence', label: 'Representative evidence' },
  status: { value: 'awaiting_review', label: 'Awaiting review' },
  risk: { value: 'high', label: 'High risk' },
  reviewReason: 'Independent review is required.',
  createdAt: '2026-07-15T10:00:00.000Z',
  owner: null,
  nextAction: 'Review the structured observation.',
  bulk: { compatible: false, reason: 'Individual structured review is required.' },
}

function observationPresentation(
  overrides: Partial<ReviewItemPresentation> = {}
): ReviewItemPresentation {
  return {
    schema: 'sara.review-center.item.v1',
    item: queueItem,
    revision: '6.revision',
    reviewQuestion: 'Does this redacted source support the expected observation?',
    redactedContext: 'The supplied source establishes the reviewed contact name.',
    evidenceExcerpts: [],
    ambiguity: [],
    coverage: 'One redacted source snapshot is available.',
    limitations: [],
    injectionWarning: null,
    decisions: [
      {
        value: 'correct_as_shown',
        label: 'Correct as shown',
        description: 'Accept the proposed observation.',
        available: true,
        unavailableReason: null,
      },
      {
        value: 'correct_with_changes',
        label: 'Correct with changes',
        description: 'Correct the proposed observation.',
        available: true,
        unavailableReason: null,
        requiresChanges: true,
      },
    ],
    draft: {
      decision: null,
      notes: '',
      changes: '',
      observation: {
        subject: { name: 'Ada Lovelace' },
        source: { support: '' },
      },
      revision: '6.revision',
      savedAt: null,
    },
    observationForm: {
      lane: 'au3',
      title: 'Source-bound observation',
      fields: [
        {
          key: 'subject.name',
          label: 'Reviewed name',
          description: 'The name supported by the redacted source.',
          controlKind: 'text',
          proposedValue: 'Ada Lovelace',
          required: true,
        },
        {
          key: 'source.support',
          label: 'Source support',
          description: 'The source-grounded support statement.',
          controlKind: 'text',
          proposedValue: 'The redacted source explicitly names the subject.',
          required: true,
        },
      ],
    },
    technical: [],
    ...overrides,
  }
}

function renderObservationReview(data = observationPresentation()) {
  vi.mocked(getReviewQueue).mockResolvedValueOnce({
    schema: 'sara.review-center.queue.v1',
    items: [queueItem],
    page: { nextCursor: null, previousCursor: null, totalCount: 1 },
    filters: { status: [], source: [], risk: [], type: [] },
  })
  vi.mocked(getReviewItem).mockResolvedValueOnce(data)
  vi.mocked(saveReviewDraft).mockResolvedValue({
    draft: {
      decision: null,
      notes: '',
      changes: '',
      observation: null,
      revision: '7.revision',
      savedAt: null,
    },
    revision: '7.revision',
  })

  render(<ReviewQueue tenantId="tenant-1" />)
}

async function waitForDraftSave() {
  await waitFor(
    () => {
      expect(saveReviewDraft).toHaveBeenCalled()
    },
    { timeout: 2_000 }
  )
}

describe('ReviewQueue', { timeout: 20_000 }, () => {
  it('shows an explicit unavailable state instead of fabricated queue data', async () => {
    vi.mocked(getReviewQueue).mockRejectedValueOnce(
      new ReviewCenterRequestError(
        404,
        'REVIEW_QUEUE_UNAVAILABLE',
        'Queue endpoint is unavailable.'
      )
    )

    render(<ReviewQueue tenantId="tenant-1" />)

    await waitFor(() => {
      expect(screen.getByRole('heading', { name: 'Review queue unavailable' })).toBeInTheDocument()
    })
    expect(screen.getByText(/not available for this workspace yet/i)).toBeInTheDocument()
    expect(screen.queryByText('Review prepared source evidence')).not.toBeInTheDocument()
  })

  it('announces a possible private pre-choice prediction without showing its choice', async () => {
    const recordedItem = {
      ...queueItem,
      id: 'item-recorded-2',
      title: 'Review recorded prediction',
    }
    const notEligibleItem = {
      ...queueItem,
      id: 'item-not-eligible-3',
      title: 'Review without an eligible prediction',
    }
    const unavailableItem = {
      ...queueItem,
      id: 'item-unavailable-4',
      title: 'Review with unavailable prediction status',
    }
    vi.mocked(getReviewQueue).mockResolvedValueOnce({
      schema: 'sara.review-center.queue.v1',
      items: [queueItem, recordedItem, notEligibleItem, unavailableItem],
      page: { nextCursor: null, previousCursor: null, totalCount: 4 },
      filters: { status: [], source: [], risk: [], type: [] },
    })

    let resolveItem: ((item: ReviewItemPresentation) => void) | undefined
    vi.mocked(getReviewItem)
      .mockReturnValueOnce(
        new Promise((resolve) => {
          resolveItem = resolve
        })
      )
      .mockResolvedValueOnce(
        observationPresentation({
          item: recordedItem,
          predictionCapture: { status: 'recorded', occurredAt: '2026-09-29T13:00:00.000Z' },
        })
      )
      .mockResolvedValueOnce(
        observationPresentation({
          item: notEligibleItem,
          predictionCapture: { status: 'not_eligible', occurredAt: null },
        })
      )
      .mockResolvedValueOnce(
        observationPresentation({
          item: unavailableItem,
          predictionCapture: { status: 'unavailable', occurredAt: null },
        })
      )

    render(<ReviewQueue tenantId="tenant-1" />)

    const notice = await screen.findByRole('note')
    expect(notice).toHaveTextContent(
      'Opening this item may create a private prediction before you decide.'
    )
    expect(notice).toHaveTextContent('frozen for later comparison')
    expect(notice).toHaveTextContent('predicted choice stays hidden while you decide')
    expect(notice).not.toHaveTextContent(/prediction is queued|prediction was recorded/i)
    expect(screen.queryByText(/^Predicted choice:/i)).not.toBeInTheDocument()
    expect(getReviewItem).toHaveBeenCalledWith(
      queueItem.id,
      expect.objectContaining({ tenantId: 'tenant-1' })
    )

    resolveItem?.(
      observationPresentation({ predictionCapture: { status: 'scheduled', occurredAt: null } })
    )
    expect(
      await screen.findByText('A private prediction is queued; it has not been recorded yet.')
    ).toBeInTheDocument()
    await screen.findByRole('radio', { name: 'Correct as shown' })
    expect(screen.getByRole('note')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Review recorded prediction/ }))
    expect(await screen.findByText('A private prediction was recorded.')).toBeInTheDocument()
    expect(screen.queryByText(/^Predicted choice:/i)).not.toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Review without an eligible prediction/ }))
    expect(
      await screen.findByText('No new prediction is scheduled for this review.')
    ).toBeInTheDocument()

    fireEvent.click(
      screen.getByRole('button', { name: /Review with unavailable prediction status/ })
    )
    expect(await screen.findByText('Prediction status is unavailable.')).toBeInTheDocument()
  })

  it('keeps approved items read-only when they appear in the queue', async () => {
    const item = {
      id: 'item-1',
      title: 'Review prepared source evidence',
      source: { value: 'prepared_source', label: 'Prepared source' },
      reviewType: { value: 'representative_evidence', label: 'Representative evidence' },
      status: { value: 'approved' as const, label: 'Approved' },
      risk: { value: 'high', label: 'High risk' },
      reviewReason: 'Independent review is required.',
      createdAt: '2026-07-15T10:00:00.000Z',
      owner: null,
      nextAction: null,
      bulk: { compatible: false, reason: 'Finalized items cannot be bulk reviewed.' },
    }
    vi.mocked(getReviewQueue).mockResolvedValueOnce({
      schema: 'sara.review-center.queue.v1',
      items: [item],
      page: { nextCursor: null, previousCursor: null, totalCount: 1 },
      filters: { status: [], source: [], risk: [], type: [] },
    })
    vi.mocked(getReviewItem).mockResolvedValueOnce({
      schema: 'sara.review-center.item.v1',
      item,
      revision: '4.revision',
      reviewQuestion: 'Does this redacted source support the expected observation?',
      redactedContext: 'Status is active.',
      evidenceExcerpts: [],
      ambiguity: [],
      coverage: 'One redacted source snapshot is available.',
      limitations: [],
      injectionWarning: null,
      decisions: [
        {
          value: 'correct_as_shown',
          label: 'Correct as shown',
          description: 'The presentation is correct.',
          available: true,
          unavailableReason: null,
        },
      ],
      draft: null,
      observationForm: null,
      technical: [],
    })

    render(<ReviewQueue tenantId="tenant-1" />)

    await waitFor(() => {
      expect(screen.getByText(/approved and is read-only/i)).toBeInTheDocument()
    })
    expect(screen.getByText('Prediction status is unavailable.')).toBeInTheDocument()
    expect(
      screen.queryByText(/Opening this item may create a private prediction/i)
    ).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Finalize review' })).not.toBeInTheDocument()
    expect(screen.queryByRole('radio', { name: 'Correct as shown' })).not.toBeInTheDocument()
  })

  it('shows server-unavailable decisions without making them actionable', async () => {
    const item = {
      id: 'item-2',
      title: 'Review representative source evidence',
      source: { value: 'prepared_source', label: 'Prepared source' },
      reviewType: { value: 'representative_evidence', label: 'Representative evidence' },
      status: { value: 'awaiting_review' as const, label: 'Awaiting review' },
      risk: { value: 'high', label: 'High risk' },
      reviewReason: 'Independent review is required.',
      createdAt: '2026-07-15T10:00:00.000Z',
      owner: null,
      nextAction: 'Provide a structured observation.',
      bulk: { compatible: false, reason: 'Individual structured review is required.' },
    }
    vi.mocked(getReviewQueue).mockResolvedValueOnce({
      schema: 'sara.review-center.queue.v1',
      items: [item],
      page: { nextCursor: null, previousCursor: null, totalCount: 1 },
      filters: { status: [], source: [], risk: [], type: [] },
    })
    vi.mocked(getReviewItem).mockResolvedValueOnce({
      schema: 'sara.review-center.item.v1',
      item,
      revision: '5.revision',
      reviewQuestion: 'Does this redacted source support the expected observation?',
      redactedContext: 'Status is active.',
      evidenceExcerpts: [],
      ambiguity: [],
      coverage: 'One redacted source snapshot is available.',
      limitations: [],
      injectionWarning: null,
      decisions: [
        {
          value: 'correct_as_shown',
          label: 'Correct as shown',
          description: 'The presentation is correct.',
          available: false,
          unavailableReason: 'A reviewer-authored structured observation is required first.',
        },
      ],
      draft: null,
      observationForm: null,
      technical: [],
    })

    render(<ReviewQueue tenantId="tenant-1" />)

    const option = await screen.findByRole('radio', { name: 'Correct as shown' })
    expect(option).toBeDisabled()
    expect(screen.getByText(/structured observation is required first/i)).toBeInTheDocument()
    fireEvent.click(option)
    expect(screen.getByRole('button', { name: 'Finalize review' })).toBeDisabled()
  })

  it('requires every source-bound observation field before a positive decision can finalize', async () => {
    renderObservationReview()

    await screen.findByRole('radio', { name: 'Correct as shown' })
    fireEvent.click(screen.getByRole('radio', { name: 'Correct as shown' }))
    await waitForDraftSave()

    expect(screen.getByRole('button', { name: 'Finalize review' })).toBeDisabled()

    fireEvent.change(screen.getByRole('textbox', { name: 'Source support' }), {
      target: { value: 'The redacted source explicitly names the subject.' },
    })
    await waitForDraftSave()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Finalize review' })).toBeEnabled()
    })
  })

  it('does not allow correct-as-shown after the proposed observation has changed', async () => {
    renderObservationReview(
      observationPresentation({
        draft: {
          decision: null,
          notes: '',
          changes: '',
          observation: {
            subject: { name: 'Ada Lovelace' },
            source: { support: 'The source names Ada Lovelace.' },
          },
          revision: '6.revision',
          savedAt: null,
        },
        observationForm: {
          lane: 'au3',
          title: 'Source-bound observation',
          fields: [
            {
              key: 'subject.name',
              label: 'Reviewed name',
              description: 'The name supported by the redacted source.',
              controlKind: 'text',
              proposedValue: 'Ada Lovelace',
              required: true,
            },
            {
              key: 'source.support',
              label: 'Source support',
              description: 'The source-grounded support statement.',
              controlKind: 'text',
              proposedValue: 'The source names Ada Lovelace.',
              required: true,
            },
          ],
        },
      })
    )

    await screen.findByRole('radio', { name: 'Correct as shown' })
    fireEvent.click(screen.getByRole('radio', { name: 'Correct as shown' }))
    await waitForDraftSave()
    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Finalize review' })).toBeEnabled()
    })

    fireEvent.change(screen.getByRole('textbox', { name: 'Reviewed name' }), {
      target: { value: 'Augusta Ada King' },
    })
    await waitForDraftSave()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Finalize review' })).toBeDisabled()
    })
  })

  it('requires a real source-bound change and correction explanation for corrected observations', async () => {
    renderObservationReview(
      observationPresentation({
        draft: {
          decision: null,
          notes: '',
          changes: '',
          observation: {
            subject: { name: 'Ada Lovelace' },
            source: { support: 'The source names Ada Lovelace.' },
          },
          revision: '6.revision',
          savedAt: null,
        },
        observationForm: {
          lane: 'au3',
          title: 'Source-bound observation',
          fields: [
            {
              key: 'subject.name',
              label: 'Reviewed name',
              description: 'The name supported by the redacted source.',
              controlKind: 'text',
              proposedValue: 'Ada Lovelace',
              required: true,
            },
            {
              key: 'source.support',
              label: 'Source support',
              description: 'The source-grounded support statement.',
              controlKind: 'text',
              proposedValue: 'The source names Ada Lovelace.',
              required: true,
            },
          ],
        },
      })
    )

    await screen.findByRole('radio', { name: 'Correct with changes' })
    fireEvent.click(screen.getByRole('radio', { name: 'Correct with changes' }))
    await waitForDraftSave()
    expect(screen.getByRole('button', { name: 'Finalize review' })).toBeDisabled()

    fireEvent.change(screen.getByRole('textbox', { name: 'Reviewed name' }), {
      target: { value: 'Augusta Ada King' },
    })
    await waitForDraftSave()
    expect(screen.getByRole('button', { name: 'Finalize review' })).toBeDisabled()

    fireEvent.change(screen.getByRole('textbox', { name: 'Changes made' }), {
      target: { value: 'Used the source-supported name.' },
    })
    await waitForDraftSave()

    await waitFor(() => {
      expect(screen.getByRole('button', { name: 'Finalize review' })).toBeEnabled()
    })
  })

  it('keeps raw source references and hashes out of the normal review surface', async () => {
    const sourceReference = 'source-ref-5b623cf1-7b2e-4e2c-b65c-1e6f4e9c6912'
    const packetHash = 'sha256:13d1716c0fbbc2ff11d5a820b6f38f0ad9ecfe670c9dd11f4e6e1242c70acd7a'
    renderObservationReview(
      observationPresentation({
        technical: [
          { label: 'Source reference', value: sourceReference },
          { label: 'Packet hash', value: packetHash },
        ],
      })
    )

    await screen.findByText('Source-bound observation')

    const technicalDetails = screen.getByRole('button', { name: 'Technical details' })
    expect(technicalDetails).toHaveAttribute('aria-expanded', 'false')
    expect(screen.queryByText(sourceReference)).not.toBeInTheDocument()
    expect(screen.queryByText(packetHash)).not.toBeInTheDocument()
    fireEvent.click(technicalDetails)
    expect(screen.getByText(sourceReference)).toBeVisible()
    expect(screen.getByText(packetHash)).toBeVisible()
  })
})

function render(ui: ReactElement) {
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}
