import { fireEvent, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import {
  SemanticMemorySettingsRequestError,
  type SemanticMemorySourceStatusAggregate,
  type SemanticMemorySourceStatusEntry,
} from '@/lib/api/settings-semantic-memory'

import { SemanticSourceStatusList } from './SemanticSourceStatusList'
import { renderSemanticMemory } from './test-utils'

const scanningEmail: SemanticMemorySourceStatusEntry = {
  source_family: 'email_message',
  adapter_state: 'registered',
  admission_enabled: true,
  coverage_state: 'scanning',
  control_state: 'active',
  limitation_codes: ['SOURCE_COVERAGE_SCANNING'],
  history_start_at: '2026-08-01T00:00:00.000Z',
  history_end_at: null,
  updated_at: '2026-08-13T10:00:00.000Z',
  admission_revision: 3,
}

const neverActivatedAttachments: SemanticMemorySourceStatusEntry = {
  source_family: 'email_attachment',
  adapter_state: 'registered',
  admission_enabled: false,
  coverage_state: 'idle',
  control_state: 'active',
  limitation_codes: [],
  history_start_at: null,
  history_end_at: null,
  updated_at: null,
  admission_revision: null,
}

const cleanAggregate: SemanticMemorySourceStatusAggregate = {
  force_partial: false,
  stale: false,
  limitations: [],
}

function loaders(options?: {
  sources?: readonly SemanticMemorySourceStatusEntry[]
  aggregate?: SemanticMemorySourceStatusAggregate
  sourcesError?: unknown
}) {
  const loadSources = vi.fn(async (): Promise<readonly SemanticMemorySourceStatusEntry[]> => {
    if (options?.sourcesError) throw options.sourcesError
    return options?.sources ?? [scanningEmail, neverActivatedAttachments]
  })
  const loadAggregate = vi.fn(
    async (): Promise<SemanticMemorySourceStatusAggregate> => options?.aggregate ?? cleanAggregate
  )
  return { loadSources, loadAggregate }
}

describe('SemanticSourceStatusList', () => {
  it('shows the loading state before the fixtures resolve', async () => {
    const { loadSources, loadAggregate } = loaders()
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )
    expect(screen.getByRole('status')).toHaveTextContent('Loading Semantic Memory source status')
    // Let the fixtures settle inside the test so the state update stays within act().
    expect(await screen.findByText('Email messages')).toBeInTheDocument()
  })

  it('renders the per-family entries: states as words, timestamps, no counts', async () => {
    const { loadSources, loadAggregate } = loaders()
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(await screen.findByText('Email messages')).toBeInTheDocument()
    expect(screen.getByText('Scanning')).toBeInTheDocument()
    expect(screen.getByText('A source is being scanned')).toBeInTheDocument()
    expect(screen.getByText('Admission revision 3')).toBeInTheDocument()
    // History timestamps are rendered; absent ones say so instead of pretending.
    expect(screen.getAllByText('Not recorded').length).toBeGreaterThan(0)
  })

  it('renders an off source truthfully as "Off — never activated"', async () => {
    const { loadSources, loadAggregate } = loaders()
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(await screen.findByText('Email attachments')).toBeInTheDocument()
    expect(screen.getByText('Off — never activated')).toBeInTheDocument()
  })

  it('shows the degraded banner with limitation labels when the aggregate says so', async () => {
    const { loadSources, loadAggregate } = loaders({
      aggregate: {
        force_partial: true,
        stale: true,
        limitations: ['SOURCE_COVERAGE_PARTIAL', 'SOURCE_REPROCESS_REQUIRED'],
      },
    })
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(
      await screen.findByText(
        'Source status is degraded — coverage is limited and results may be incomplete.'
      )
    ).toBeInTheDocument()
    expect(screen.getByText(/A source is only partially covered/)).toBeInTheDocument()
    expect(screen.getByText('Some sources are stale and need reprocessing.')).toBeInTheDocument()
  })

  it('renders an unknown limitation code raw rather than hiding it', async () => {
    const { loadSources, loadAggregate } = loaders({
      sources: [{ ...scanningEmail, limitation_codes: ['SOURCE_COVERAGE_SOMETHING_NEW'] }],
    })
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(await screen.findByText('SOURCE_COVERAGE_SOMETHING_NEW')).toBeInTheDocument()
  })

  it('renders an unknown source family as its raw constant', async () => {
    const { loadSources, loadAggregate } = loaders({
      sources: [{ ...scanningEmail, source_family: 'calendar_event' }],
    })
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(await screen.findByText('calendar_event')).toBeInTheDocument()
  })

  it('shows the empty state when no sources are registered', async () => {
    const { loadSources, loadAggregate } = loaders({ sources: [] })
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(await screen.findByText('No semantic sources are registered yet.')).toBeInTheDocument()
  })

  it('shows the error alert with retry, and retry reloads the fixtures', async () => {
    let failNext = true
    const loadAggregate = vi.fn(async () => cleanAggregate)
    const loadSources = vi.fn(async (): Promise<readonly SemanticMemorySourceStatusEntry[]> => {
      if (failNext) {
        failNext = false
        throw new SemanticMemorySettingsRequestError(
          503,
          'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE',
          'Semantic Memory source status is temporarily unavailable'
        )
      }
      return [scanningEmail]
    })
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(
      await screen.findByText('Semantic Memory source status is temporarily unavailable')
    ).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: /Try again/ }))

    expect(await screen.findByText('Email messages')).toBeInTheDocument()
    await waitFor(() => expect(loadSources).toHaveBeenCalledTimes(2))
  })

  it('renders the forbidden state without a retry action', async () => {
    const { loadAggregate } = loaders()
    const loadSources = vi.fn(async (): Promise<readonly SemanticMemorySourceStatusEntry[]> => {
      throw new SemanticMemorySettingsRequestError(403, 'FORBIDDEN', 'Forbidden')
    })
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />
    )

    expect(
      await screen.findByText('You do not have access to Semantic Memory settings.')
    ).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Try again/ })).not.toBeInTheDocument()
  })

  it('renders the whole surface in German', async () => {
    const { loadSources, loadAggregate } = loaders()
    renderSemanticMemory(
      <SemanticSourceStatusList loadSources={loadSources} loadAggregate={loadAggregate} />,
      { locale: 'de' }
    )

    expect(await screen.findByText('E-Mail-Nachrichten')).toBeInTheDocument()
    expect(screen.getByText('Wird durchsucht')).toBeInTheDocument()
    expect(screen.getByText('Aus – nie aktiviert')).toBeInTheDocument()
    expect(screen.getByText('Quellenstatus')).toBeInTheDocument()
  })
})
