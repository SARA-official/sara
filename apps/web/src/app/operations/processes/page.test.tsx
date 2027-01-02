import { fireEvent, render as renderPage, screen, waitFor, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import ProcessCenterPage from './page'

import type { ReactElement } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import deSettings from '../../../../messages/de/settings.json'
import enSettings from '../../../../messages/en/settings.json'

function render(page: ReactElement) {
  const locale = localeState.value
  const settings = locale === 'de' ? deSettings : enSettings
  return renderPage(page, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale={locale} timeZone="Europe/Vienna" messages={{ settings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

const localeState = vi.hoisted(() => ({ value: 'de' }))
vi.mock('next-intl', async (importOriginal) => ({
  ...await importOriginal<typeof import('next-intl')>(),
  useLocale: () => localeState.value,
}))

const activeWorkMocks = vi.hoisted(() => ({
  getActiveWorkPage: vi.fn(),
  stopActiveWorkItem: vi.fn(),
}))

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn(), useInfiniteQuery: vi.fn() }))
vi.mock('@/lib/api/processes', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/processes')>()
  return {
    ...actual,
    getActiveWorkPage: activeWorkMocks.getActiveWorkPage,
    stopActiveWorkItem: activeWorkMocks.stopActiveWorkItem,
  }
})
const capability = vi.hoisted(() => ({
  isPlatformAdmin: false,
  isChecking: false,
  error: null as Error | null,
  retry: vi.fn(),
}))
vi.mock('@/lib/hooks/usePlatformAdminCapability', () => ({
  usePlatformAdminCapability: () => capability,
}))

beforeEach(() => {
  localeState.value = 'de'
  capability.isPlatformAdmin = false
  capability.isChecking = false
  capability.error = null
  capability.retry.mockReset()
  activeWorkMocks.getActiveWorkPage.mockReset()
  activeWorkMocks.stopActiveWorkItem.mockReset().mockResolvedValue({ cancelled: false })
  vi.mocked(useInfiniteQuery).mockReturnValue({
    data: undefined,
    error: null,
    isLoading: false,
    isFetching: false,
    isFetchingNextPage: false,
    hasNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
  } as never)
  vi.mocked(useQuery).mockReturnValue({
    data: null,
    error: null,
    isLoading: false,
    isFetching: false,
    refetch: vi.fn(),
    dataUpdatedAt: 0,
  } as never)
})

describe('Process Center authorization semantics', () => {
  it('shows per-queue consumers, full backlog and explicitly unknown incomplete age', () => {
    capability.isPlatformAdmin = true
    vi.mocked(useQuery).mockReturnValue({
      data: {
        generated_at: '2026-10-24T14:00:00Z',
        source_freshness: { db: { ok: true }, redis: { ok: true, queues_checked: 3 }, registry: { entries: 0 } },
        items: [], warnings: [],
        queues: [
          { queue_name: 'queue.demo.live', read_ok: true, consumer_count: 2,
            counts: { waiting: 1, delayed: 2, prioritized: 3, paused: 4, waiting_children: 6, active: 5 }, oldest_pending_at: '2026-10-24T13:00:00Z', oldest_pending_complete: true },
          { queue_name: 'queue.demo.unserved', read_ok: true, consumer_count: 0,
            counts: {}, oldest_pending_at: null, oldest_pending_complete: true },
          { queue_name: 'queue.demo.unreadable', read_ok: false, consumer_count: null,
            counts: {}, oldest_pending_at: null, oldest_pending_complete: false },
        ],
      }, error: null, isLoading: false, isFetching: false, refetch: vi.fn(), dataUpdatedAt: 0,
    } as never)
    render(<ProcessCenterPage />)
    const table = screen.getByRole('region', { name: 'Warteschlangen' })
    const live = within(table).getByText('queue.demo.live').closest('tr')!
    expect(live).toHaveTextContent('Ja (2)')
    expect(within(live).getByText('16')).toBeInTheDocument()
    expect(within(live).getByText('5')).toBeInTheDocument()
    const unserved = within(table).getByText('queue.demo.unserved').closest('tr')!
    expect(unserved).toHaveTextContent('Nein')
    expect(unserved).toHaveTextContent('Keiner')
    const unreadable = within(table).getByText('queue.demo.unreadable').closest('tr')!
    expect(unreadable).toHaveTextContent('Unbekannt (unvollständige Messung)')
    expect(unreadable).not.toHaveTextContent('Nein')
  })

  it('keeps platform diagnostics restricted while showing server-scoped active work', () => {
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: {
        pages: [
          {
            items: [
              {
                id: 'own-task',
                source: 'task',
                status: 'waiting',
                who_label: 'Me',
                what_label: 'My follow-up',
                href: '/tasks/own-task',
                since_at: '2026-10-02T10:00:00.000Z',
                cost: { status: 'unknown', amounts: [] },
                stop: null,
                reason: null,
              },
            ],
            next_cursor: null,
            has_more: false,
            generated_at: '2026-10-02T10:30:00.000Z',
          },
        ],
      },
      error: null,
      isLoading: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    } as never)

    render(<ProcessCenterPage />)

    expect(screen.getByRole('heading', { name: 'Aktive Arbeit' })).toBeInTheDocument()
    expect(screen.getByRole('article', { name: 'Aktive Arbeit: My follow-up' })).toHaveTextContent(
      'Me'
    )
    expect(
      screen.getByRole('heading', { name: 'Platform diagnostics are restricted' })
    ).toBeInTheDocument()
    expect(screen.getByText(/No process health conclusion/)).toBeInTheDocument()
    expect(screen.queryByText('Process overview failed')).not.toBeInTheDocument()
    expect(useQuery).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }))
    expect(useInfiniteQuery).toHaveBeenCalledWith(
      expect.objectContaining({ queryKey: ['active-work'], enabled: true })
    )
  })

  it('keeps a server capability failure unknown and retryable', () => {
    capability.error = new Error('Capability service unavailable')

    render(<ProcessCenterPage />)

    expect(
      screen.getByRole('heading', { name: 'Diagnostic access could not be verified' })
    ).toBeInTheDocument()
    expect(screen.queryByText('Platform diagnostics are restricted')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry access check' }))
    expect(capability.retry).toHaveBeenCalledOnce()
  })

  it('hides cached process data while server capability verification is pending', () => {
    capability.isPlatformAdmin = true
    capability.isChecking = true
    vi.mocked(useQuery).mockReturnValue({
      data: {
        generated_at: '2026-07-23T12:00:00.000Z',
        source_freshness: {
          generated_at: '2026-07-23T12:00:00.000Z',
          db: { ok: true, latest_heartbeat_tick_at: '2026-07-23T12:00:00.000Z' },
          redis: { ok: true, queues_checked: 1 },
          registry: { entries: 1 },
        },
        summary: {
          total: 0,
          by_status: {},
          by_classification: {},
          stale_count: 0,
          failed_count: 0,
          blocked_count: 0,
          running_count: 0,
          waiting_count: 0,
        },
        items: [],
        warnings: [{ source: 'cache', message: 'Cached privileged process data' }],
      },
      error: null,
      isLoading: false,
      isFetching: false,
      refetch: vi.fn(),
      dataUpdatedAt: Date.now(),
    } as never)

    render(<ProcessCenterPage />)

    expect(screen.getByRole('heading', { name: 'Verifying diagnostic access' })).toBeInTheDocument()
    expect(screen.getByText(/Process-health data remains hidden/)).toBeInTheDocument()
    expect(screen.queryByText('Cached privileged process data')).not.toBeInTheDocument()
    expect(useQuery).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }))
  })

  it('shows mobile status and cost and only offers the source-provided stop action', async () => {
    capability.isPlatformAdmin = true
    const refetch = vi.fn()
    const stop = {
      method: 'POST',
      path: '/api/chat/threads/thread-1/cancel-active',
      label: 'Chat-Anfrage abbrechen',
    }
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: {
        pages: [
          {
            items: [
              {
                id: 'turn-1',
                source: 'chat_turn',
                status: 'running',
                who_label: 'Mila',
                what_label: 'Antwortentwurf',
                href: '/chat/thread-1',
                since_at: '2026-10-02T10:00:00.000Z',
                cost: {
                  status: 'available',
                  amounts: [
                    {
                      currency: 'USD',
                      amount_micros: '1234567',
                      quality: 'estimated',
                    },
                  ],
                },
                stop,
                reason: null,
              },
              {
                id: 'asset-1',
                source: 'asset_processing_jobs',
                status: 'waiting',
                who_label: 'System',
                what_label: 'OCR-Verarbeitung',
                href: '/operations/assets',
                since_at: '2026-10-02T09:00:00.000Z',
                cost: { status: 'unknown', amounts: [] },
                stop: null,
                reason: 'Wartet auf freie Verarbeitungskapazität.',
              },
            ],
            next_cursor: null,
            has_more: false,
            generated_at: '2026-10-02T10:30:00.000Z',
          },
        ],
      },
      error: null,
      isLoading: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch,
    } as never)

    render(<ProcessCenterPage />)

    const activeHeading = screen.getByRole('heading', { name: 'Aktive Arbeit' })
    const guideHeading = screen.getByText('How to read this page')
    expect(
      activeHeading.compareDocumentPosition(guideHeading) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()

    const chatCard = screen.getByRole('article', { name: 'Aktive Arbeit: Antwortentwurf' })
    const assetCard = screen.getByRole('article', { name: 'Aktive Arbeit: OCR-Verarbeitung' })
    expect(chatCard).toHaveClass('md:hidden')
    expect(chatCard).toHaveTextContent('Läuft')
    expect(chatCard).toHaveTextContent(/1,234567.*geschätzt/)
    expect(assetCard).toHaveTextContent('Wartet')
    expect(assetCard).toHaveTextContent('Nicht erfasst')
    expect(assetCard).toHaveTextContent('Wartet auf freie Verarbeitungskapazität.')
    const sourceStopButton = within(chatCard).getByRole('button', {
      name: 'Chat-Anfrage abbrechen',
    })
    expect(sourceStopButton).toBeInTheDocument()
    expect(within(assetCard).queryByRole('button')).not.toBeInTheDocument()

    fireEvent.click(sourceStopButton)
    await waitFor(() => {
      expect(activeWorkMocks.stopActiveWorkItem).toHaveBeenCalledWith(stop)
      expect(refetch).toHaveBeenCalledOnce()
      const work = screen.getByRole('region', { name: 'Aktive Arbeit' })
      expect(within(work).queryByRole('status')).not.toBeInTheDocument()
    })
  })

  it('shows Abgebrochen only after the source stop response confirms cancellation', async () => {
    capability.isPlatformAdmin = true
    const refetch = vi.fn()
    const stop = {
      method: 'POST',
      path: '/api/assets/processing-jobs/asset-1/cancel',
      label: 'OCR-Job abbrechen',
    }
    activeWorkMocks.stopActiveWorkItem.mockResolvedValue({ cancelled: true })
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: {
        pages: [
          {
            items: [
              {
                id: 'asset-1',
                source: 'asset_processing_jobs',
                status: 'running',
                who_label: 'System',
                what_label: 'OCR-Verarbeitung',
                href: '/operations/assets',
                since_at: '2026-10-02T09:00:00.000Z',
                cost: { status: 'unknown', amounts: [] },
                stop,
                reason: null,
              },
            ],
            next_cursor: null,
            has_more: false,
            generated_at: '2026-10-02T10:30:00.000Z',
          },
        ],
      },
      error: null,
      isLoading: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch,
    } as never)

    render(<ProcessCenterPage />)

    const card = screen.getByRole('article', { name: 'Aktive Arbeit: OCR-Verarbeitung' })
    fireEvent.click(within(card).getByRole('button', { name: 'OCR-Job abbrechen' }))

    await waitFor(() => {
      const work = screen.getByRole('region', { name: 'Aktive Arbeit' })
      expect(within(work).getByRole('status')).toHaveTextContent('Abgebrochen: OCR-Verarbeitung')
      expect(within(card).getByText('Abgebrochen')).toBeInTheDocument()
      expect(within(card).queryByRole('button')).not.toBeInTheDocument()
      expect(refetch).toHaveBeenCalledOnce()
    })
  })

  it('uses cursor pagination and exposes a manual refresh for active work', () => {
    capability.isPlatformAdmin = true
    const fetchNextPage = vi.fn()
    const refetch = vi.fn()
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: {
        pages: [
          {
            items: [],
            next_cursor: 'cursor-2',
            has_more: true,
            generated_at: '2026-10-02T10:30:00.000Z',
          },
        ],
      },
      error: null,
      isLoading: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: true,
      fetchNextPage,
      refetch,
    } as never)

    render(<ProcessCenterPage />)

    expect(
      screen.getByText('Diese Seite enthält keine Vorgänge; weitere Einträge sind verfügbar.')
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Weitere laden' }))
    fireEvent.click(screen.getByRole('button', { name: 'Aktualisieren' }))
    expect(fetchNextPage).toHaveBeenCalledOnce()
    expect(refetch).toHaveBeenCalledOnce()
  })

  it('does not imply an empty work list when the active-work request failed', () => {
    capability.isPlatformAdmin = true
    vi.mocked(useInfiniteQuery).mockReturnValue({
      data: undefined,
      error: new Error('Internal server failure'),
      isLoading: false,
      isFetching: false,
      isFetchingNextPage: false,
      hasNextPage: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    } as never)

    render(<ProcessCenterPage />)

    expect(screen.getByText('Aktive Arbeit konnte nicht geladen werden.')).toBeInTheDocument()
    expect(
      screen.queryByText('Aktuell sind keine aktiven Vorgänge gemeldet.')
    ).not.toBeInTheDocument()
    expect(screen.queryByText('Internal server failure')).not.toBeInTheDocument()
  })
})

describe('Verlauf of all-tenant recovery calls (24.5)', () => {
  const overview = {
    generated_at: '2026-10-25T01:00:00Z',
    source_freshness: { db: { ok: true }, redis: { ok: true, queues_checked: 0 }, registry: { entries: 0 } },
    summary: { total: 0, by_status: {}, by_classification: {}, stale_count: 0,
      failed_count: 0, blocked_count: 0, running_count: 0, waiting_count: 0 },
    items: [], warnings: [],
  }
  const tenantA = 'aaaaaaaa-0000-4000-8000-00000000000a'
  const tenantB = 'bbbbbbbb-0000-4000-8000-00000000000b'

  function mockQueries(auditData: unknown) {
    vi.mocked(useQuery).mockImplementation(((options: { queryKey: unknown[] }) => ({
      data: options.queryKey[0] === 'recovery-audit' ? auditData : overview,
      error: null, isLoading: false, isFetching: false, refetch: vi.fn(), dataUpdatedAt: 0,
    })) as never)
  }

  it('shows the audit row of a dry run with actor, route and affected tenants under Verlauf', () => {
    capability.isPlatformAdmin = true
    mockQueries({
      generated_at: '2026-10-25T01:00:00Z',
      entries: [
        {
          id: 'row-1',
          created_at: '2026-10-25T00:30:00.000Z',
          actor_id: '22222222-2222-4222-8222-222222222222',
          status: 'success',
          route: '/api/processes/recovery/expired-object-enrichment-jobs/dry-run',
          detail: {
            dry_run: true, outcome: 'success', actor_label: 'operator@example.invalid',
            affected_tenant_ids: [tenantA, tenantB], affected_tenant_count: 2,
          },
        },
      ],
    })
    render(<ProcessCenterPage />)
    const verlauf = screen.getByRole('region', { name: 'Verlauf' })
    expect(within(verlauf).getByRole('heading', { name: 'Verlauf' })).toBeInTheDocument()
    const row = within(verlauf).getAllByRole('listitem')
    expect(row).toHaveLength(1)
    expect(row[0]).toHaveTextContent('Testlauf')
    expect(row[0]).toHaveTextContent('operator@example.invalid')
    expect(row[0]).toHaveTextContent('expired-object-enrichment-jobs/dry-run')
    expect(row[0]).toHaveTextContent(`2 Mandanten: ${tenantA}, ${tenantB}`)
  })

  it('labels a forced apply as Reparatur and a guard fallback as test run only', () => {
    capability.isPlatformAdmin = true
    mockQueries({
      generated_at: '2026-10-25T01:00:00Z',
      entries: [
        { id: 'a', created_at: '2026-10-25T00:30:00.000Z', actor_id: 'u1', status: 'success',
          route: '/api/processes/recovery/stale-email-processing-leases/apply',
          detail: { dry_run: false, outcome: 'success', affected_tenant_ids: [tenantA], affected_tenant_count: 1 } },
        { id: 'b', created_at: '2026-10-25T00:20:00.000Z', actor_id: 'u1', status: 'success',
          route: '/api/processes/recovery/stale-email-processing-leases/apply',
          detail: { dry_run: true, outcome: 'guard_blocked_dry_run', affected_tenant_ids: [], affected_tenant_count: 0 } },
      ],
    })
    render(<ProcessCenterPage />)
    const rows = within(screen.getByRole('region', { name: 'Verlauf' })).getAllByRole('listitem')
    expect(rows[0]).toHaveTextContent('Reparatur')
    expect(rows[0]).toHaveTextContent('1 Mandant: ' + tenantA)
    expect(rows[1]).toHaveTextContent('Testlauf')
    expect(rows[1]).toHaveTextContent('Nur Testlauf (Bestätigung fehlte)')
    expect(rows[1]).toHaveTextContent('Keine Mandanten betroffen')
  })

  it('shows an empty state and stays hidden for non-platform users', () => {
    capability.isPlatformAdmin = true
    mockQueries({ generated_at: '2026-10-25T01:00:00Z', entries: [] })
    const { unmount } = render(<ProcessCenterPage />)
    expect(
      within(screen.getByRole('region', { name: 'Verlauf' })).getByText(
        'Noch kein mandantenübergreifender Reparaturaufruf aufgezeichnet.'
      )
    ).toBeInTheDocument()
    unmount()

    capability.isPlatformAdmin = false
    render(<ProcessCenterPage />)
    expect(screen.queryByRole('region', { name: 'Verlauf' })).not.toBeInTheDocument()
  })
})

describe('process overview snapshot time', () => {
  function setSnapshot(generatedAt: string, stale = false, fetchedAt = Date.now()) {
    capability.isPlatformAdmin = true
    vi.mocked(useQuery).mockReturnValue({
      data: {
        generated_at: generatedAt,
        source_freshness: {
          generated_at: generatedAt,
          db: { ok: true, latest_heartbeat_tick_at: null },
          redis: { ok: true, queues_checked: 0 },
          registry: { entries: 0 },
        },
        summary: { total: 0, by_status: {}, by_classification: {}, stale_count: 0,
          failed_count: 0, blocked_count: 0, running_count: 0, waiting_count: 0 },
        items: [],
        warnings: stale ? [{ source: 'process-overview.snapshot', message: 'Saved snapshot is stale.' }] : [],
      },
      error: null, isLoading: false, isFetching: false, refetch: vi.fn(), dataUpdatedAt: fetchedAt,
    } as never)
  }

  it('shows the stored timestamp in Vienna rather than the browser fetch time', () => {
    setSnapshot('2026-10-23T17:01:00.000Z', false, Date.parse('2026-10-23T17:59:00Z'))
    render(<ProcessCenterPage />)
    const stand = document.querySelector('[data-process-overview-stand]')!
    expect(stand).toHaveTextContent('Stand: 23.10.2026, 19:01')
    expect(stand.querySelector('time')).toHaveAttribute('dateTime', '2026-10-23T17:01:00.000Z')
    expect(stand.querySelector('time')).toHaveAttribute('title', 'Europe/Vienna')
    expect(stand).not.toHaveTextContent('19:59')
    expect(document.querySelectorAll('[data-process-overview-stand]')).toHaveLength(1)
  })

  it('keeps the stand for repeated reads and updates it when the existing poll receives a new snapshot', () => {
    setSnapshot('2026-10-23T17:01:00.000Z')
    const { rerender } = render(<ProcessCenterPage />)
    setSnapshot('2026-10-23T17:01:00.000Z', false, Date.now() + 15_000)
    rerender(<ProcessCenterPage />)
    expect(document.querySelector('[data-process-overview-stand]')).toHaveTextContent('Stand: 23.10.2026, 19:01')
    setSnapshot('2026-10-23T17:05:00.000Z')
    rerender(<ProcessCenterPage />)
    expect(document.querySelector('[data-process-overview-stand]')).toHaveTextContent('Stand: 23.10.2026, 19:05')
    expect(useQuery).toHaveBeenLastCalledWith(expect.objectContaining({ refetchInterval: 15_000 }))
  })

  it.each([
    ['de', 'Stand: 23.10.2026, 19:01 · veraltet'],
    ['en', 'As of: 23/10/2026, 19:01 · stale'],
  ])('marks the saved stand as stale in %s', (locale, label) => {
    localeState.value = locale
    setSnapshot('2026-10-23T17:01:00.000Z', true)
    render(<ProcessCenterPage />)
    const stand = document.querySelector('[data-process-overview-stand]')!
    expect(stand).toHaveTextContent(label)
    expect(stand).toHaveAttribute('data-stale', 'true')
    expect(screen.getByText('Saved snapshot is stale.')).toBeInTheDocument()
  })

  it.each(['', 'not-a-timestamp'])('does not invent a stand for %j', (value) => {
    setSnapshot(value)
    render(<ProcessCenterPage />)
    expect(document.querySelector('[data-process-overview-stand]')).toHaveTextContent('Stand: —')
    expect(document.querySelector('[data-process-overview-stand] time')).not.toBeInTheDocument()
  })
})
