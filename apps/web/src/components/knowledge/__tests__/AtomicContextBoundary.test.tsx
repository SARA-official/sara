import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import enKnowledge from '@/../messages/en/knowledge.json'
import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AtomicContextApiError } from '@/lib/api/atomic-context'
import { AtomicContextBoundary, mergeAtomicContextPages } from '../AtomicContextBoundary'
import { atomicContextFixture, atomicContextV2Fixture } from './atomic-context-test-fixture'

const fallback = <div data-testid="legacy-panel">Legacy knowledge panel</div>

describe('AtomicContextBoundary', () => {
  it('is exact fallback-only and performs no context read while the page flag is off', () => {
    const loadContext = vi.fn()
    render(
      <AtomicContextBoundary
        enabled={false}
        objectType="initiative"
        objectId="initiative-1"
        legacyFallback={fallback}
        loadContext={loadContext}
      />
    )

    expect(screen.getByTestId('legacy-panel')).toBeInTheDocument()
    expect(screen.queryByTestId('atomic-context-panel')).not.toBeInTheDocument()
    expect(loadContext).not.toHaveBeenCalled()
  })

  it('keeps fallback during loading and removes it only after a successful bounded read', async () => {
    let resolveContext: (context: ReturnType<typeof atomicContextFixture>) => void = () => undefined
    const loadContext = vi.fn(
      () =>
        new Promise<ReturnType<typeof atomicContextFixture>>((resolve) => {
          resolveContext = resolve
        })
    )
    render(
      <AtomicContextBoundary
        enabled
        objectType="initiative"
        objectId="initiative-1"
        legacyFallback={fallback}
        loadContext={loadContext}
      />
    )

    expect(screen.getByTestId('legacy-panel')).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading Atomic Context' })).toBeInTheDocument()
    resolveContext(atomicContextFixture())

    await waitFor(() => expect(screen.queryByTestId('legacy-panel')).not.toBeInTheDocument())
    expect(screen.getByText('Vendor review is in progress')).toBeInTheDocument()
  })

  it('keeps the legacy fallback for disabled and error responses', async () => {
    const loadContext = vi
      .fn()
      .mockRejectedValue(
        new AtomicContextApiError('Atomic context is not enabled.', 'ATOMIC_CONTEXT_DISABLED', 403)
      )
    const { rerender } = render(
      <AtomicContextBoundary
        enabled
        objectType="asset"
        objectId="asset-1"
        legacyFallback={fallback}
        loadContext={loadContext}
      />
    )

    expect(await screen.findByText('Atomic Context is disabled')).toBeInTheDocument()
    expect(screen.getByTestId('legacy-panel')).toBeInTheDocument()

    const failedLoad = vi.fn().mockRejectedValue(new Error('Network unavailable'))
    rerender(
      <AtomicContextBoundary
        enabled
        objectType="asset"
        objectId="asset-2"
        legacyFallback={fallback}
        loadContext={failedLoad}
      />
    )
    expect(await screen.findByText('Atomic Context unavailable')).toBeInTheDocument()
    expect(screen.getByTestId('legacy-panel')).toBeInTheDocument()
  })

  it('retains current bounded results and restores fallback when continuation fails', async () => {
    const context = atomicContextFixture({ continuation_ref: '9'.repeat(64) })
    const loadPage = vi.fn().mockRejectedValue(new Error('Continuation failed.'))
    render(
      <AtomicContextBoundary
        enabled
        objectType="initiative"
        objectId="initiative-1"
        legacyFallback={fallback}
        loadContext={vi.fn().mockResolvedValue(context)}
        loadContextPage={loadPage}
      />
    )

    await waitFor(() => expect(screen.queryByTestId('legacy-panel')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Load more context' }))

    expect(await screen.findByText(/Continuation failed/)).toBeInTheDocument()
    expect(screen.getByText('Vendor review is in progress')).toBeInTheDocument()
    expect(screen.getByTestId('legacy-panel')).toBeInTheDocument()
  })

  it('removes prior Atomic content when continuation reports a server rollback', async () => {
    const context = atomicContextFixture({ continuation_ref: '9'.repeat(64) })
    const loadPage = vi
      .fn()
      .mockRejectedValue(
        new AtomicContextApiError('Atomic context is disabled.', 'ATOMIC_CONTEXT_DISABLED', 403)
      )
    render(
      <AtomicContextBoundary
        enabled
        objectType="initiative"
        objectId="initiative-1"
        legacyFallback={fallback}
        loadContext={vi.fn().mockResolvedValue(context)}
        loadContextPage={loadPage}
      />
    )

    await waitFor(() => expect(screen.queryByTestId('legacy-panel')).not.toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: 'Load more context' }))

    expect(await screen.findByText('Atomic Context is disabled')).toBeInTheDocument()
    expect(screen.queryByText('Vendor review is in progress')).not.toBeInTheDocument()
    expect(screen.getByTestId('legacy-panel')).toBeInTheDocument()
  })

  it('retains all loaded relation edges across Load More without duplicating object-level candidates', async () => {
    const transition = {
      relation_class: 'superseded_by' as const,
      owner: 'transition' as const,
      unit_id: 'old-unit',
      related_unit_id: 'new-unit',
      related_object_ref_id: null,
      reason_code: 'correction',
      observed_at: '2026-07-13T08:00:00.000Z',
    }
    const candidate = {
      relation_class: 'inferred_business_relation' as const,
      owner: 'relation_candidate' as const,
      unit_id: null,
      related_unit_id: null,
      related_object_ref_id: 'target-object',
      reason_code: 'works_with:pending:review_required',
      observed_at: '2026-07-13T09:00:00.000Z',
    }
    const derived = {
      relation_class: 'derived_from' as const,
      owner: 'derivation_source' as const,
      unit_id: 'new-unit',
      related_unit_id: null,
      related_object_ref_id: 'source-object',
      reason_code: 'origin',
      observed_at: '2026-07-13T10:00:00.000Z',
    }
    const relations = (entries: (typeof transition | typeof candidate | typeof derived)[]) => ({
      schema: 'sara.semantic-unit-relation-view-result.v1' as const,
      entries,
      coverage: {
        state: 'complete' as const,
        scanned_count: entries.length,
        returned_count: entries.length,
        omitted_count: 0,
      },
      limitations: [],
    })
    const first = atomicContextV2Fixture({
      continuation_ref: '9'.repeat(64),
      relations: relations([transition, candidate]),
    })
    const next = atomicContextV2Fixture({
      continuation_ref: null,
      relations: relations([derived, candidate]),
    })
    const loadPage = vi.fn().mockResolvedValue(next)
    render(
      <AtomicContextBoundary
        enabled
        objectType="initiative"
        objectId="initiative-1"
        legacyFallback={fallback}
        loadContext={vi.fn().mockResolvedValue(first)}
        loadContextPage={loadPage}
      />
    )

    expect(await screen.findByText('Superseded by')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Load more context' }))
    expect(await screen.findByText('Derived from')).toBeInTheDocument()
    expect(screen.getByText('Superseded by')).toBeInTheDocument()
    expect(screen.getAllByText('Inferred business relation')).toHaveLength(1)
    expect(
      screen.getByText(
        /Coverage for loaded units: Complete\. No relation data omitted from loaded pages/
      )
    ).toBeInTheDocument()
  })

  it('keeps prior relation evidence but marks coverage unknown if a continuation has no relation section', () => {
    const first = atomicContextV2Fixture({
      relations: {
        schema: 'sara.semantic-unit-relation-view-result.v1',
        entries: [
          {
            relation_class: 'supports',
            owner: 'evidence',
            unit_id: 'unit-1',
            related_unit_id: null,
            related_object_ref_id: 'source-object',
            reason_code: 'supporting',
            observed_at: '2026-07-13T08:00:00.000Z',
          },
        ],
        coverage: { state: 'complete', scanned_count: 1, returned_count: 1, omitted_count: 0 },
        limitations: [],
      },
    })
    const merged = mergeAtomicContextPages(first, atomicContextV2Fixture())
    expect(merged.schema).toBe('sara.atomic-context-result.v2')
    if (merged.schema !== 'sara.atomic-context-result.v2') return
    expect(merged.relations?.entries).toHaveLength(1)
    expect(merged.relations?.coverage.state).toBe('unknown')
    expect(merged.relations?.limitations).toContain('RELATION_PAGE_NOT_LOADED')
  })
})

function render(ui: ReactElement) {
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ knowledge: enKnowledge }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}
