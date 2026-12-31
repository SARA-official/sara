import { fireEvent, render as testingRender, screen } from '@testing-library/react'
import type { ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import enKnowledge from '@/../messages/en/knowledge.json'
import { AtomicContextPanel } from '../AtomicContextPanel'
import { atomicContextFixture, atomicContextV2Fixture } from './atomic-context-test-fixture'

function render(ui: ReactNode) {
  return testingRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ knowledge: enKnowledge }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

describe('AtomicContextPanel', () => {
  it('announces loading and exposes an accessible disabled state', () => {
    const { rerender } = render(<AtomicContextPanel mode="loading" />)
    expect(screen.getByRole('status', { name: 'Loading Atomic Context' })).toBeInTheDocument()

    const retry = vi.fn()
    rerender(
      <AtomicContextPanel mode="disabled" message="Server rollout is disabled." onRetry={retry} />
    )
    expect(screen.getByText('Atomic Context is disabled')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry Atomic Context' }))
    expect(retry).toHaveBeenCalledTimes(1)
  })

  it('renders current units and redacted evidence while technical references stay collapsed', () => {
    const context = atomicContextFixture()
    render(<AtomicContextPanel mode="ready" context={context} />)

    expect(screen.getByText('Vendor review is in progress')).toBeInTheDocument()
    expect(screen.getByText('Evidence references')).toBeInTheDocument()
    expect(screen.getByText('Tenant internal')).toBeInTheDocument()
    expect(screen.queryByText('private-subject-id-not-for-display')).not.toBeInTheDocument()

    const address = context.units[0].assertion.lineage.evidence_refs[0].address_hash
    const trigger = screen.getByRole('button', { name: 'Technical details' })
    expect(trigger).toHaveAttribute('aria-expanded', 'false')
    expect(screen.getByText(new RegExp(address))).toBeInTheDocument()
    fireEvent.click(trigger)
    expect(trigger).toHaveAttribute('aria-expanded', 'true')
    expect(screen.queryByText('private-subject-id-not-for-display')).not.toBeInTheDocument()
  })

  it('preserves partial, stale, contradiction, omission, limitation, and continuation semantics', () => {
    const base = atomicContextFixture()
    const conflicting = {
      ...base.units[0].assertion,
      unit_id: '10000000-0000-4000-8000-000000000099',
      value: 'Vendor review is blocked',
    }
    const context = atomicContextFixture({
      status: 'partial',
      units: [],
      contradictions: [
        {
          contradiction_group_id: '10000000-0000-4000-8000-000000000098',
          head: { ...base.units[0].head, exposure_state: 'contested' },
          assertions: [base.units[0].assertion, conflicting],
          omitted_assertion_count: 1,
        },
      ],
      coverage: {
        ...base.coverage,
        status: 'partial',
        contradiction_count: 1,
        omitted_head_count: 2,
        continuation_available: true,
        limitations: ['COVERAGE_INCOMPLETE'],
      },
      freshness: { ...base.freshness, state: 'mixed' },
      omissions: { ...base.omissions, total_count: 2, incomplete_head_count: 2 },
      omitted_count: 2,
      continuation_ref: '9'.repeat(64),
      prepared_generation: { ...base.prepared_generation, state: 'mixed' },
      limitations: ['MISSING_SOURCE_VERSION'],
    })
    const loadMore = vi.fn()
    render(<AtomicContextPanel mode="ready" context={context} onLoadMore={loadMore} />)

    expect(screen.getAllByText('Stale').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Contradictions').length).toBeGreaterThan(0)
    expect(screen.getByText('Vendor review is blocked')).toBeInTheDocument()
    expect(screen.getByText('Incomplete head')).toBeInTheDocument()
    expect(screen.getByText(/Coverage incomplete/)).toBeInTheDocument()
    expect(screen.getByText(/Missing source version/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more context' }))
    expect(loadMore).toHaveBeenCalledTimes(1)
  })

  // The panel only ever received v1, because the API client rejected everything else.
  // The route emits v2 on origin/dev, so this is the shape the panel will actually be handed once
  // the page flags default on -- rendered here end to end rather than asserted at the type level.
  it('renders the v2 envelope the route actually returns, including its timeline count', () => {
    const context = atomicContextV2Fixture()
    render(<AtomicContextPanel mode="ready" context={context} />)

    // Units live under `current` on v2. Reaching them at all is the fix.
    expect(screen.getByText('Vendor review is in progress')).toBeInTheDocument()
    // Not the error state, and not the empty state: a v2 response with units is a success.
    expect(screen.queryByText('Atomic Context could not be loaded')).not.toBeInTheDocument()
    expect(screen.queryByText('Atomic Context is disabled')).not.toBeInTheDocument()

    // v2-only content is surfaced rather than silently dropped.
    expect(screen.getByText('Timeline events')).toBeInTheDocument()

    // The timeline assertion's own evidence is counted, so a v2 response does not under-report.
    expect(screen.getByText('Evidence references')).toBeInTheDocument()
    expect(screen.queryByText('private-subject-id-not-for-display')).not.toBeInTheDocument()
  })

  it('shows relation classes and complete coverage in the narrow panel', () => {
    const previousWidth = window.innerWidth
    window.innerWidth = 390
    render(
      <AtomicContextPanel
        mode="ready"
        context={atomicContextV2Fixture({
          relations: {
            schema: 'sara.semantic-unit-relation-view-result.v1',
            entries: [
              {
                relation_class: 'superseded_by',
                owner: 'transition',
                unit_id: 'unit-1',
                related_unit_id: 'unit-2',
                related_object_ref_id: null,
                reason_code: 'correction',
                observed_at: '2026-07-13T08:00:00.000Z',
              },
            ],
            coverage: {
              state: 'complete',
              scanned_count: 1,
              returned_count: 1,
              omitted_count: 0,
            },
            limitations: [],
          },
        })}
      />
    )

    expect(screen.getByText('Derived relations')).toBeInTheDocument()
    expect(screen.getByText('Superseded by')).toBeInTheDocument()
    expect(
      screen.getByText(
        /Coverage for loaded units: Complete\. No relation data omitted from loaded pages/
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/private-subject-id-not-for-display/)).not.toBeInTheDocument()
    window.innerWidth = previousWidth
  })

  it('distinguishes an unloaded view, a complete empty view, and unavailable relations', () => {
    const { rerender } = render(
      <AtomicContextPanel mode="ready" context={atomicContextV2Fixture()} />
    )
    expect(screen.getByText('Relation view was not loaded.')).toBeInTheDocument()

    const empty = {
      schema: 'sara.semantic-unit-relation-view-result.v1' as const,
      entries: [],
      coverage: {
        state: 'complete' as const,
        scanned_count: 0,
        returned_count: 0,
        omitted_count: 0,
      },
      limitations: [],
    }
    rerender(
      <AtomicContextPanel mode="ready" context={atomicContextV2Fixture({ relations: empty })} />
    )
    expect(
      screen.getByText('No derived relations were found for the visible units.')
    ).toBeInTheDocument()

    rerender(
      <AtomicContextPanel
        mode="ready"
        context={atomicContextV2Fixture({
          relations: {
            ...empty,
            coverage: { ...empty.coverage, state: 'unknown' },
            limitations: ['RELATION_VIEW_UNAVAILABLE'],
          },
        })}
      />
    )
    expect(screen.getByText(/Relations could not be checked/)).toBeInTheDocument()
    expect(screen.getByText(/Relation view unavailable/)).toBeInTheDocument()
    expect(
      screen.queryByText('No derived relations were found for the visible units.')
    ).not.toBeInTheDocument()
  })

  // The v1 path must keep working unchanged: v1 has no timeline, and a zero tile would read as
  // "no history found" rather than "this version cannot report history".
  it('omits the timeline tile entirely on a v1 response', () => {
    render(<AtomicContextPanel mode="ready" context={atomicContextFixture()} />)

    expect(screen.getByText('Vendor review is in progress')).toBeInTheDocument()
    expect(screen.queryByText('Timeline events')).not.toBeInTheDocument()
  })

  it('labels unknown empty context without turning it into a negative claim', () => {
    const base = atomicContextFixture()
    const context = atomicContextFixture({
      status: 'unknown',
      units: [],
      contradictions: [],
      coverage: { ...base.coverage, status: 'unavailable', current_unit_count: 0 },
    })
    render(<AtomicContextPanel mode="ready" context={context} />)

    expect(screen.getAllByText('Empty').length).toBeGreaterThan(0)
    expect(screen.getByText(/This is unknown context, not a negative finding/i)).toBeInTheDocument()
  })
})
