/**
 * The work timeline (6C.2).
 *
 * Three rules are load-bearing and each has a test here: events order by their own sequence and not
 * by arrival, a run that has gone quiet says so instead of spinning for ever, and a retry appears
 * only when the caller was given one — which happens only when the backend marked the event
 * retryable.
 */

import { screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'

import { runtimeActivity, runtimeRetryAvailable } from '../../../model/runtime-event'
import { WorkTimeline } from '../WorkTimeline'
import { renderWithIntl, runtimeEventView } from './test-harness'

describe('WorkTimeline', () => {
  it('orders steps by the event sequence, not by arrival order', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 3,
            statusKey: 'failed',
            statusTranslationKey: null,
            phase: 'completed',
            state: 'third',
          }),
          runtimeEventView({
            sequence: 1,
            statusKey: 'queued',
            statusTranslationKey: 'status.queued',
            phase: 'completed',
            state: 'first',
          }),
          runtimeEventView({
            sequence: 2,
            statusKey: 'running',
            statusTranslationKey: 'status.running',
            phase: 'completed',
            state: 'second',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    const states = Array.from(container.querySelectorAll('[data-state]')).map((element) =>
      element.getAttribute('data-state')
    )
    expect(states).toEqual(['first', 'second', 'third'])
  })

  /** Owner2026-10-24: raw runtime names are debug data; unknown work gets neutral activity. */
  it('keeps unknown tool/progress identifiers out of primary rows and preserves their debug trace', () => {
    const { container } = renderWithIntl(<WorkTimeline events={[
      runtimeEventView({ sequence: 1, statusTranslationKey: 'status.completed', phase: 'completed', toolName: 'search_emails' }),
      runtimeEventView({ sequence: 2, statusTranslationKey: 'status.completed', phase: 'completed', progressKey: 'canonical:planning' }),
      runtimeEventView({ sequence: 3, statusTranslationKey: null, phase: 'completed' }),
    ]} activity="terminal" onRetry={null} />)
    const primary = container.querySelector('[data-sara-chat-primary]') as HTMLElement
    expect(within(primary).queryByText('search_emails')).not.toBeInTheDocument()
    expect(within(primary).queryByText('canonical:planning')).not.toBeInTheDocument()
    expect(within(primary).getAllByText('I’m working on it.')).toHaveLength(2)
    expect(within(primary).getByText('×2')).toBeInTheDocument()
    expect(within(primary).getByText('Completed')).toBeInTheDocument()
    const debug = container.querySelector('[data-sara-chat-debug]') as HTMLElement
    expect(within(debug).getByText('search_emails')).toBeInTheDocument()
    expect(within(debug).getByText('canonical:planning')).toBeInTheDocument()
  })

  it('renders a canonical backend tool progress key through the localized catalogue', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            statusTranslationKey: 'status.completed',
            phase: 'completed',
            toolName: 'chat_message_create',
            progressKey: 'chat.tools.chatMessageCreate',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    const primary = container.querySelector('[data-sara-chat-primary]') as HTMLElement
    const translatedName = within(primary).getByText('Writing reply')
    expect(translatedName).toBeInTheDocument()
    expect(translatedName).toHaveAttribute('data-identifier', 'false')
    expect(within(primary).queryByText('chat_message_create')).not.toBeInTheDocument()
  })

  it('keeps an unbound Broker step neutral instead of naming a source from free status text', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[runtimeEventView({
          sequence: 1, phase: 'started', toolName: 'connected_system_read',
          progressKey: 'chat.tools.toolBrokerRead',
          statusMessage: 'Ich suche in sevDesk', source: null,
        })]}
        activity="live"
        onRetry={null}
      />
    )
    expect(within(container).queryByText('Ich suche in sevDesk')).toBeNull()
    expect(within(container).getByText('Reading workspace data')).toBeInTheDocument()
  })

  it('keeps bound provider identity ahead of conflicting free status text', () => {
    const { container, rerender } = renderWithIntl(
      <WorkTimeline
        events={[runtimeEventView({
          sequence: 1,
          statusTranslationKey: 'status.running',
          phase: 'started',
          statusMessage: 'Ich suche in sevDesk',
          source: {
            provider: 'dolibarr', capabilityId: 'dolibarr.invoice.semantic',
            capabilityVersion: '1.0.0', connectionId: 'dolibarr-1', phase: 'requested',
          },
        })]}
        activity="live"
        onRetry={null}
      />
    )
    expect(within(container).getByText('I’m working on it. (Dolibarr)')).toBeInTheDocument()
    expect(within(container).queryByText('Ich suche in sevDesk')).toBeNull()

    rerender(
      <WorkTimeline
        events={[runtimeEventView({
          sequence: 1,
          statusTranslationKey: 'status.completed',
          phase: 'completed',
          statusMessage: 'Ich suche in sevDesk',
          source: {
            provider: 'moco', capabilityId: 'moco.invoice.semantic',
            capabilityVersion: '2.0.0', connectionId: 'moco-1', phase: 'confirmed',
          },
        })]}
        activity="terminal"
        onRetry={null}
      />
    )
    expect(within(container).getByText('I’m working on it. (MOCO)')).toBeInTheDocument()
    expect(within(container).queryByText('Ich suche in sevDesk')).toBeNull()
  })

  /** A failed step says why, in the reader's language, and whether trying again can help. */
  it('gives a failed step a translated reason and its retryability', () => {
    const { container, unmount } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            phase: 'errored',
            statusKey: 'failed',
            statusTranslationKey: 'status.failed',
            errorCode: 'CHAT_UNAVAILABLE',
            errorMessageKey: 'errors.CHAT_UNAVAILABLE',
            retryable: true,
            toolName: 'read_documents',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    const primary = container.querySelector('[data-sara-chat-primary]') as HTMLElement
    expect(within(primary).getByText('I’m working on it.')).toBeInTheDocument()
    expect(within(primary).queryByText('read_documents')).not.toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText(/Chat is unavailable right now/)).toBeInTheDocument()
    expect(screen.getByText('Trying again can help')).toBeInTheDocument()
    unmount()

    renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            phase: 'errored',
            statusKey: 'failed',
            statusTranslationKey: 'status.failed',
            errorCode: 'CHAT_FORBIDDEN',
            errorMessageKey: 'errors.CHAT_FORBIDDEN',
            retryable: false,
            toolName: 'read_documents',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    expect(screen.getByText('Trying again will not help')).toBeInTheDocument()
  })

  /** The live line is a row of the same rail, so it names its step exactly as a step does. */
  it('names the step in flight on the live line', () => {
    renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({ sequence: 1, phase: 'completed', toolName: 'search_emails' }),
          runtimeEventView({ sequence: 2, phase: 'running', toolName: 'summarise_findings' }),
        ]}
        activity="live"
        onRetry={null}
      />
    )

    expect(screen.getByRole('status')).toHaveTextContent('I’m working on it.')
    expect(screen.getByRole('status')).not.toHaveTextContent('summarise_findings')
    expect(screen.getByRole('status')).toHaveTextContent('Running')
  })

  it('opens one detail panel at a time, using the closed label vocabulary', async () => {
    const user = userEvent.setup()
    renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            statusTranslationKey: 'status.completed',
            phase: 'completed',
            params: {
              scope: 'Outlook · Jan 2019 – Dec 2024',
              ignored: '1,204 newsletters and auto-replies',
              unknown_label: 'never rendered',
            },
          }),
          runtimeEventView({
            sequence: 2,
            statusTranslationKey: 'status.completed',
            phase: 'completed',
            params: { kept: '43 of 312' },
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    const [first, second] = screen.getAllByRole('button', { name: 'Show what this step covered' })

    await user.click(first)
    expect(screen.getByText('Outlook · Jan 2019 – Dec 2024')).toBeInTheDocument()
    expect(screen.getByText('Ignored')).toBeInTheDocument()
    expect(screen.queryByText('never rendered')).toBeNull()

    await user.click(second)
    expect(screen.getByText('43 of 312')).toBeInTheDocument()
    expect(screen.queryByText('Outlook · Jan 2019 – Dec 2024')).toBeNull()
  })

  it('replaces the spinner with a stalled sentence once the run has gone quiet', () => {
    const events = [runtimeEventView({ sequence: 1, occurredAt: '2026-08-12T17:00:00.000Z' })]
    const activity = runtimeActivity({
      events,
      nowMs: Date.parse('2026-08-12T17:02:00.000Z'),
    })
    expect(activity).toBe('stalled')

    const { container } = renderWithIntl(
      <WorkTimeline events={events} activity={activity} onRetry={null} />
    )

    expect(screen.getByText('No progress reported for a while')).toBeInTheDocument()
    expect(container.querySelector('[data-activity="stalled"]')).not.toBeNull()
  })

  it('offers retry only when the backend marked the failed event retryable', async () => {
    const notRetryable = runtimeEventView({
      sequence: 1,
      phase: 'errored',
      statusKey: 'failed',
      statusTranslationKey: 'status.failed',
      retryable: false,
    })
    const retryable = { ...notRetryable, retryable: true }

    expect(runtimeRetryAvailable(notRetryable)).toBe(false)
    expect(runtimeRetryAvailable(retryable)).toBe(true)

    const { unmount } = renderWithIntl(
      <WorkTimeline events={[notRetryable]} activity="terminal" onRetry={null} />
    )
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull()
    unmount()

    const onRetry = vi.fn()
    renderWithIntl(<WorkTimeline events={[retryable]} activity="terminal" onRetry={onRetry} />)

    const user = userEvent.setup()
    await user.click(screen.getByRole('button', { name: 'Try again' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('renders nothing when the run has produced no events', () => {
    const { container } = renderWithIntl(
      <WorkTimeline events={[]} activity="idle" onRetry={null} />
    )
    expect(container.querySelector('[data-sara-chat-timeline]')).toBeNull()
  })

  /*
   * Measured on dev.hosted-sara.example 2026-08-19: `toolBrokerExpand` ("Expanding workspace search")
   * fired five times in one turn, printing five identical rows with no detail to open. That reads
   * as a stuck loop, not as progress, so consecutive identical detail-free rows collapse into one
   * with a count — without dropping anything a reader could previously see, because there was
   * nothing per-occurrence to see in the first place.
   */
  it('collapses consecutive identical detail-free rows into one, with a visible and accessible count', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={Array.from({ length: 5 }, (_, index) =>
          runtimeEventView({
            sequence: index + 1,
            toolName: 'web_search',
            statusTranslationKey: 'status.completed',
            phase: 'completed',
          })
        )}
        activity="terminal"
        onRetry={null}
      />
    )

    expect(container.querySelectorAll('[data-phase]')).toHaveLength(1)
    expect(screen.getByText('×5')).toBeInTheDocument()
    expect(screen.getByText('Repeated 5 times')).toBeInTheDocument()
  })

  it('never groups a row that carries its own detail, even when its name and status match', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            toolName: 'web_search',
            statusTranslationKey: 'status.completed',
            phase: 'completed',
            params: { scope: 'Outlook · Jan 2019 – Dec 2024' },
          }),
          runtimeEventView({
            sequence: 2,
            toolName: 'web_search',
            statusTranslationKey: 'status.completed',
            phase: 'completed',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    expect(container.querySelectorAll('[data-phase]')).toHaveLength(2)
    expect(screen.queryByText(/^×/)).toBeNull()
  })

  it('keeps raw runtime detail out of the primary timeline and in collapsed debug details', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            toolName: 'uconnector_connection_action',
            progressKey: 'chat.tools.uconnectorConnectionAction',
            statusTranslationKey: 'status.running',
            phase: 'running',
            detail: 'Reading Invoices from Moco.',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    const primary = container.querySelector('[data-sara-chat-primary]') as HTMLElement
    const debug = screen.getByText('Debug details').closest('details') as HTMLDetailsElement

    expect(within(primary).getByText('Working with connection')).toBeInTheDocument()
    expect(within(primary).queryByText('Reading Invoices from Moco.')).toBeNull()
    expect(debug).not.toHaveAttribute('open')
    expect(within(debug).getByText('Reading Invoices from Moco.')).toHaveAttribute('lang', 'en')
  })

  it('keeps admission, review, heartbeat and worker plumbing out of the primary timeline', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            toolName: 'chat_turn_admission',
            presentationScope: 'debug',
          }),
          runtimeEventView({
            sequence: 2,
            toolName: 'chat_session_review',
            presentationScope: 'debug',
          }),
          runtimeEventView({
            sequence: 3,
            toolName: 'chat_runtime_heartbeat',
            presentationScope: 'debug',
          }),
          runtimeEventView({
            sequence: 4,
            toolName: 'chat_runtime_worker',
            presentationScope: 'debug',
          }),
          runtimeEventView({
            sequence: 5,
            toolName: 'connected_system_read',
            progressKey: 'chat.tools.toolBrokerRead',
            statusTranslationKey: 'status.completed',
            phase: 'completed',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    const primary = container.querySelector('[data-sara-chat-primary]') as HTMLElement
    const debug = screen.getByText('Debug details').closest('details') as HTMLDetailsElement
    expect(primary.querySelectorAll('[data-phase]')).toHaveLength(1)
    expect(within(primary).queryByText('chat_turn_admission')).toBeNull()
    expect(within(primary).queryByText('chat_session_review')).toBeNull()
    expect(within(primary).queryByText('chat_runtime_heartbeat')).toBeNull()
    expect(within(primary).queryByText('chat_runtime_worker')).toBeNull()
    expect(debug.querySelectorAll('li')).toHaveLength(5)
  })

  it('does not manufacture a missing-completion status for a primary event', () => {
    renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            toolName: 'connected_system_read',
            statusTranslationKey: 'status.running',
            phase: 'started',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    expect(screen.getByText('Running')).toBeInTheDocument()
    expect(screen.queryByText('No completion reported')).toBeNull()
  })

  it('keeps background-handoff English detail in debug only', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            toolName: 'chat_background_handoff',
            presentationScope: 'debug',
            detail: 'Continuing in background while the provider run completes.',
          }),
          runtimeEventView({
            sequence: 2,
            toolName: 'chat_message_create',
            progressKey: 'chat.tools.chatMessageCreate',
            phase: 'completed',
            statusTranslationKey: 'status.completed',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    const primary = container.querySelector('[data-sara-chat-primary]') as HTMLElement
    const debug = screen.getByText('Debug details').closest('details') as HTMLDetailsElement
    expect(within(primary).queryByText(/Continuing in background/)).toBeNull()
    expect(within(primary).getByText('Writing reply')).toBeInTheDocument()
    expect(within(debug).getByText(/Continuing in background/)).toBeInTheDocument()
  })

  it('never groups a failed row, even when its name and status match', () => {
    const { container } = renderWithIntl(
      <WorkTimeline
        events={[
          runtimeEventView({
            sequence: 1,
            toolName: 'read_documents',
            phase: 'errored',
            statusKey: 'failed',
            statusTranslationKey: 'status.failed',
            errorCode: 'CHAT_UNAVAILABLE',
            errorMessageKey: 'errors.CHAT_UNAVAILABLE',
          }),
          runtimeEventView({
            sequence: 2,
            toolName: 'read_documents',
            phase: 'errored',
            statusKey: 'failed',
            statusTranslationKey: 'status.failed',
            errorCode: 'CHAT_UNAVAILABLE',
            errorMessageKey: 'errors.CHAT_UNAVAILABLE',
          }),
        ]}
        activity="terminal"
        onRetry={null}
      />
    )

    expect(container.querySelectorAll('[data-phase]')).toHaveLength(2)
    expect(screen.queryByText(/^×/)).toBeNull()
  })
})
