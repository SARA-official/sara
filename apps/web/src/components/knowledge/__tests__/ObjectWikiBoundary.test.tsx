import { act, render as testingLibraryRender, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { describe, expect, it, vi } from 'vitest'

import { ObjectWikiApiError, type GetObjectWikiPageInput } from '@/lib/api/object-wiki'

import enKnowledge from '../../../../messages/en/knowledge.json'
import { ObjectWikiBoundary } from '../ObjectWikiBoundary'
import { objectWikiPageFixture } from '../object-wiki-preview-fixture'

function render(ui: ReactElement) {
  return testingLibraryRender(
    <NextIntlClientProvider
      locale="en"
      timeZone="Europe/Vienna"
      messages={{ knowledge: enKnowledge }}
    >
      {ui}
    </NextIntlClientProvider>
  )
}

const INITIATIVE_ID = '34f7676a-1336-42a6-937e-8f3862c6383d'

describe('ObjectWikiBoundary', () => {
  it('renders only the legacy fallback and never loads when the wiki is switched off', async () => {
    let loads = 0
    render(
      <ObjectWikiBoundary
        enabled={false}
        objectType="initiative"
        objectId={INITIATIVE_ID}
        legacyFallback={<div data-testid="legacy-initiative-detail">Legacy initiative detail</div>}
        loadPage={async () => {
          loads += 1
          return objectWikiPageFixture()
        }}
      />
    )

    expect(screen.getByTestId('legacy-initiative-detail')).toBeInTheDocument()
    expect(screen.queryByTestId('object-wiki-status')).toBeNull()
    // Give an effect a tick to fire if it were going to: it must not.
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(loads).toBe(0)
  })

  it('shows the computed-from-record disclosure for an initiative page it loaded', async () => {
    const calls: GetObjectWikiPageInput[] = []
    render(
      <ObjectWikiBoundary
        enabled
        objectType="initiative"
        objectId={INITIATIVE_ID}
        legacyFallback={<div data-testid="legacy-initiative-detail">Legacy initiative detail</div>}
        loadPage={async (input) => {
          calls.push(input)
          const page = objectWikiPageFixture()
          return {
            ...page,
            subject: { ...page.subject, object_type: 'initiative', object_id: INITIATIVE_ID },
            coverage: {
              ...page.coverage,
              virtual_sources: [
                {
                  provider_key: 'virtual_unit.initiative.v1',
                  object_type: 'initiative',
                  status: 'read',
                  unit_count: 12,
                  absent: [{ field: 'strategic_theme', reason: 'no_canonical_source' }],
                },
              ],
            },
          }
        }}
      />
    )

    await waitFor(() =>
      expect(screen.getByTestId('object-wiki-virtual-source')).toBeInTheDocument()
    )
    expect(calls).toEqual([{ objectType: 'initiative', objectId: INITIATIVE_ID, language: 'en' }])
    expect(screen.getByTestId('object-wiki-virtual-source')).toHaveTextContent(
      '12 facts computed from the initiative record · not kept anywhere in SARA yet: strategic theme'
    )
    // Once the page is ready the legacy detail is no longer the page.
    expect(screen.queryByTestId('legacy-initiative-detail')).toBeNull()
  })
  it('shows page creation without an error and polls until the admitted page is ready', async () => {
    vi.useFakeTimers()
    const loadPage = vi
      .fn()
      .mockRejectedValueOnce(new ObjectWikiApiError('pending', 'WIKI_READ_FAILED', 425, 'pending'))
      .mockResolvedValueOnce(objectWikiPageFixture())
    const view = render(
      <ObjectWikiBoundary
        enabled
        objectType="initiative"
        objectId={INITIATIVE_ID}
        legacyFallback={<div data-testid="legacy-fallback">Not available</div>}
        loadPage={loadPage}
      />
    )
    try {
      await act(async () => undefined)
      expect(screen.getByTestId('object-wiki-pending')).toHaveTextContent('Page is being created')
      expect(screen.queryByRole('alert')).toBeNull()
      expect(screen.queryByTestId('legacy-fallback')).toBeNull()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(5_000)
      })
      expect(screen.getByTestId('object-wiki-panel')).toHaveAttribute('data-mode', 'ready')
      expect(loadPage).toHaveBeenCalledTimes(2)
    } finally {
      view.unmount()
      vi.useRealTimers()
    }
  })

  it('cancels pending creation polling on unmount', async () => {
    vi.useFakeTimers()
    const loadPage = vi
      .fn()
      .mockRejectedValue(new ObjectWikiApiError('pending', 'WIKI_READ_FAILED', 425, 'pending'))
    const view = render(
      <ObjectWikiBoundary
        enabled
        objectType="initiative"
        objectId={INITIATIVE_ID}
        legacyFallback={null}
        loadPage={loadPage}
      />
    )
    try {
      await act(async () => undefined)
      expect(screen.getByTestId('object-wiki-pending')).toBeInTheDocument()
      view.unmount()
      await act(async () => {
        await vi.advanceTimersByTimeAsync(15_000)
      })
      expect(loadPage).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })
  it('keeps a stored page visible during refresh but clears it when server admission becomes pending', async () => {
    const initial = async () => objectWikiPageFixture()
    let rejectRefresh!: (error: unknown) => void
    const refresh = () =>
      new Promise<ReturnType<typeof objectWikiPageFixture>>((_resolve, reject) => {
        rejectRefresh = reject
      })
    const content = (loadPage: typeof initial) => (
      <NextIntlClientProvider
        locale="en"
        timeZone="Europe/Vienna"
        messages={{ knowledge: enKnowledge }}
      >
        <ObjectWikiBoundary
          enabled
          objectType="initiative"
          objectId={INITIATIVE_ID}
          legacyFallback={null}
          loadPage={loadPage}
        />
      </NextIntlClientProvider>
    )
    const view = testingLibraryRender(content(initial))
    await waitFor(() =>
      expect(screen.getByTestId('object-wiki-panel')).toHaveAttribute('data-mode', 'ready')
    )
    view.rerender(content(refresh))
    expect(screen.getByTestId('object-wiki-panel')).toHaveAttribute('data-mode', 'ready')
    await act(async () => {
      rejectRefresh(new ObjectWikiApiError('pending', 'WIKI_READ_FAILED', 425, 'pending'))
    })
    expect(screen.getByTestId('object-wiki-pending')).toBeInTheDocument()
    expect(screen.getByTestId('object-wiki-panel')).toHaveAttribute('data-mode', 'pending')
    view.unmount()
  })
})
