import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  getInboundEmailMessages,
  getInboundEmailSummary,
  InboundEmailRequestError,
  type InboundEmailListItem,
  type InboundEmailMessages,
  type InboundEmailSummary,
} from '@/lib/api/settings-inbound-email'

import { InboundEmailOverviewPanel } from './InboundEmailOverviewPanel'
import { renderInboundEmail } from './test-utils'

type SummaryInput = Parameters<typeof getInboundEmailSummary>[0]
type MessagesInput = Parameters<typeof getInboundEmailMessages>[0]

const WINDOW = {
  key: '7d',
  from: '2026-08-02T00:00:00.000Z',
  to: '2026-08-09T00:00:00.000Z',
} as const

const summary: InboundEmailSummary = {
  schema: 'sara.inbound-email-summary.v1',
  window: WINDOW,
  total: 10,
  counts: { accepted: 5, blocked: 2, held_back: 1, needs_review: 1, unrated: 1 },
  mailbox: { connected: true, count: 1 },
  generated_at: '2026-08-09T12:00:00.000Z',
}

const acceptedItem: InboundEmailListItem = {
  id: 'msg-accepted',
  received_at: '2026-08-08T09:15:00.000Z',
  sender: { address: 'ada@example.com', name: 'Ada Lovelace' },
  subject: 'Quarterly plan',
  verdict: 'accepted',
  confidence: 'high',
  rating: { importance: 'high', urgency: 'normal', handled_by: { id: 'hat-1', name: 'Finance' } },
  rating_absence: null,
}

const blockedItem: InboundEmailListItem = {
  id: 'msg-blocked',
  received_at: '2026-08-07T20:00:00.000Z',
  sender: { address: 'noise@example.com', name: null },
  subject: 'Win a prize',
  verdict: 'blocked',
  confidence: null,
  rating: null,
  rating_absence: { reason: 'skipped', source_status: 'skipped' },
}

function messagesPayload(
  items: InboundEmailListItem[],
  nextCursor: string | null = null,
  connected = true
): InboundEmailMessages {
  return {
    schema: 'sara.inbound-email-messages.v1',
    window: WINDOW,
    items,
    next_cursor: nextCursor,
    mailbox: { connected, count: connected ? 1 : 0 },
  }
}

function loaders(options?: {
  summaryValue?: InboundEmailSummary
  onSummary?: (input?: SummaryInput) => Promise<InboundEmailSummary>
  onMessages?: (input?: MessagesInput) => Promise<InboundEmailMessages>
}) {
  const loadSummary = vi.fn(
    async (input?: SummaryInput): Promise<InboundEmailSummary> =>
      options?.onSummary ? options.onSummary(input) : (options?.summaryValue ?? summary)
  )
  const loadMessages = vi.fn(
    async (input?: MessagesInput): Promise<InboundEmailMessages> =>
      options?.onMessages ? options.onMessages(input) : messagesPayload([acceptedItem, blockedItem])
  )
  return { loadSummary, loadMessages }
}

describe('InboundEmailOverviewPanel', () => {
  it('renders German copy, plural counts and dates with the active locale', async () => {
    document.documentElement.lang = 'de'
    const { loadSummary, loadMessages } = loaders({
      summaryValue: {
        ...summary,
        total: 1234,
        counts: { accepted: 1230, blocked: 2, held_back: 1, needs_review: 1, unrated: 0 },
      },
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />,
      { locale: 'de' }
    )

    expect(
      await screen.findByText('1.234 Nachrichten sind in den letzten 7 Tagen eingegangen.')
    ).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Eingegangen/ })).toHaveTextContent('1.234')
    expect(screen.getAllByText('Angenommen').length).toBeGreaterThan(0)
    expect(screen.getAllByText(/08\.08\.2026.*11:15/u).length).toBeGreaterThan(0)
  })

  it('renders the distribution counts and one row per message, verdict as a word', async () => {
    const { loadSummary, loadMessages } = loaders()
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    expect(await screen.findByText('Quarterly plan')).toBeInTheDocument()
    expect(screen.getByText('Win a prize')).toBeInTheDocument()
    expect(screen.getByText('10 messages arrived in the last 7 days.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Arrived/ })).toHaveTextContent('10')
    expect(screen.getByRole('button', { name: /Held back/ })).toHaveTextContent('1')
    // The verdict word is present in the row, not only the badge colour.
    expect(screen.getByRole('button', { name: /Blocked/ })).toBeInTheDocument()
    expect(screen.getAllByText('Blocked').length).toBeGreaterThan(0)
  })

  it('does not put a rating in a row that has none', async () => {
    const { loadSummary, loadMessages } = loaders({
      onMessages: async () => messagesPayload([blockedItem]),
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    expect(await screen.findByText('Win a prize')).toBeInTheDocument()
    expect(screen.queryByText('High')).not.toBeInTheDocument()
    expect(screen.queryByText('Medium')).not.toBeInTheDocument()
    expect(screen.queryByText('Low')).not.toBeInTheDocument()
  })

  it('filters the list when a distribution count is clicked', async () => {
    const { loadSummary, loadMessages } = loaders({
      onMessages: async (input) =>
        messagesPayload(input?.verdict === 'blocked' ? [blockedItem] : [acceptedItem, blockedItem]),
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    expect(await screen.findByText('Quarterly plan')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Blocked/ }))

    await waitFor(() =>
      expect(loadMessages).toHaveBeenLastCalledWith(expect.objectContaining({ verdict: 'blocked' }))
    )
    await waitFor(() => expect(screen.queryByText('Quarterly plan')).not.toBeInTheDocument())
    expect(screen.getByText('Win a prize')).toBeInTheDocument()
    expect(screen.getByText('Showing Blocked')).toBeInTheDocument()
  })

  it('shows the rows of the newest selection even when an abandoned request answers last', async () => {
    /* Releases the abandoned request, which is held until the newer one has already answered. */
    const abandoned: Array<() => void> = []
    const { loadSummary, loadMessages } = loaders({
      onMessages: async (input): Promise<InboundEmailMessages> => {
        if (input?.verdict !== 'blocked') return messagesPayload([acceptedItem, blockedItem])
        await new Promise<void>((resolve) => abandoned.push(resolve))
        return messagesPayload([blockedItem])
      },
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    expect(await screen.findByText('Quarterly plan')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Blocked/ }))
    await waitFor(() => expect(abandoned).toHaveLength(1))

    // The user changes their mind before that request settles.
    fireEvent.click(screen.getByRole('button', { name: /Arrived/ }))
    await waitFor(() => expect(screen.queryByText('Showing Blocked')).not.toBeInTheDocument())

    await act(async () => {
      abandoned[0]?.()
      await new Promise((resolve) => setTimeout(resolve, 0))
    })

    // The table still describes the selection the controls show, and an ignored response is not
    // an error the user is told about.
    expect(screen.getByText('Quarterly plan')).toBeInTheDocument()
    expect(screen.getByText('Win a prize')).toBeInTheDocument()
    expect(screen.queryByText('Showing Blocked')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('appends older mail from the cursor the API returned', async () => {
    const older: InboundEmailListItem = { ...acceptedItem, id: 'msg-older', subject: 'Older mail' }
    const { loadSummary, loadMessages } = loaders({
      onMessages: async (input) =>
        input?.cursor ? messagesPayload([older]) : messagesPayload([acceptedItem], 'cursor-page-2'),
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    fireEvent.click(await screen.findByRole('button', { name: 'Show older mail' }))

    expect(await screen.findByText('Older mail')).toBeInTheDocument()
    expect(screen.getByText('Quarterly plan')).toBeInTheDocument()
    expect(loadMessages).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'cursor-page-2' })
    )
  })

  it('shows the empty state with a route to integrations when no mailbox is connected', async () => {
    const { loadSummary, loadMessages } = loaders({
      summaryValue: {
        ...summary,
        total: 0,
        counts: { accepted: 0, blocked: 0, held_back: 0, needs_review: 0, unrated: 0 },
        mailbox: { connected: false, count: 0 },
      },
      onMessages: async () => messagesPayload([], null, false),
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    expect(
      await screen.findByText('No mailbox is connected, so there is nothing to rate yet.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Connect a mailbox' })).toHaveAttribute(
      'href',
      '/settings/integrations'
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('renders the forbidden state and offers no action it would refuse', async () => {
    const { loadMessages } = loaders()
    const loadSummary = vi.fn(async (): Promise<InboundEmailSummary> => {
      throw new InboundEmailRequestError(403, 'FORBIDDEN', 'Not your mailbox.')
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    expect(
      await screen.findByText('You do not have access to inbound email settings.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
    expect(screen.queryByRole('link')).not.toBeInTheDocument()
  })

  it('offers retry on error and calls the loader again', async () => {
    const { loadMessages } = loaders()
    const loadSummary = vi.fn(async (): Promise<InboundEmailSummary> => {
      throw new Error('Unable to load the inbound email summary.')
    })
    renderInboundEmail(
      <InboundEmailOverviewPanel loadSummary={loadSummary} loadMessages={loadMessages} />
    )

    expect(await screen.findByText('Unable to load the inbound email summary.')).toBeInTheDocument()
    await waitFor(() => expect(loadSummary).toHaveBeenCalledTimes(1))

    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))

    await waitFor(() => expect(loadSummary).toHaveBeenCalledTimes(2))
  })
})
