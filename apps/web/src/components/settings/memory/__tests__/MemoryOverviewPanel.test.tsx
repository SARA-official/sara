import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import deSettings from '@/../messages/de/settings.json'
import enSettings from '@/../messages/en/settings.json'
import enKnowledge from '@/../messages/en/knowledge.json'
import { act, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { MEMORY_OBJECT_TYPES, type MemoryOverviewRow } from '@/lib/api/memory-inspection'
import { MemoryOverviewPanel } from '../MemoryOverviewPanel'

const rows: MemoryOverviewRow[] = [
  {
    object_type: 'contact',
    object_count: 3,
    unit_count: 120,
    latest_observed_at: '2026-08-30T10:00:00.000Z',
    wiki_available: true,
  },
  {
    object_type: 'email_thread',
    object_count: 12,
    unit_count: 46,
    latest_observed_at: '2026-09-01T08:30:00.000Z',
    wiki_available: false,
  },
  {
    object_type: 'chat_thread',
    object_count: 0,
    unit_count: 0,
    latest_observed_at: null,
    wiki_available: false,
  },
]

describe('MemoryOverviewPanel', () => {
  afterEach(() => vi.useRealTimers())

  it('renders all seven table rows before the response, with no loading text or status node', () => {
    render(<MemoryOverviewPanel loadOverview={() => new Promise(() => undefined)} />)
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getAllByRole('row')).toHaveLength(8)
    for (const type of MEMORY_OBJECT_TYPES) {
      expect(document.querySelector(`a[href="/settings/memory/${type}"]`)).toBeInTheDocument()
    }
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/loading|wird geladen|werden geladen/i)
    expect(screen.getAllByText('–')).toHaveLength(14)
  })

  it('shows stale counts and makes exactly three finite follow-ups at 2, 5 and 10 seconds', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => ({ object_types: rows, stale: true, computed_at: null }))
    render(<MemoryOverviewPanel loadOverview={load} />)
    await act(async () => {
      await Promise.resolve()
    })
    expect(screen.getByText('46')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(load).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_999)
    })
    expect(load).toHaveBeenCalledTimes(1)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1)
    })
    expect(load).toHaveBeenCalledTimes(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000)
    })
    expect(load).toHaveBeenCalledTimes(3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5_000)
    })
    expect(load).toHaveBeenCalledTimes(4)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(load).toHaveBeenCalledTimes(4)
  })

  it('cancels later follow-ups when a fresh snapshot arrives and ignores results after unmount', async () => {
    vi.useFakeTimers()
    const load = vi
      .fn()
      .mockResolvedValueOnce({ object_types: rows, stale: true, computed_at: null })
      .mockResolvedValue({ object_types: rows, stale: false, computed_at: '2026-11-03T11:00:00Z' })
    const mounted = render(<MemoryOverviewPanel loadOverview={load} />)
    await act(async () => {
      await Promise.resolve()
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000)
    })
    expect(load).toHaveBeenCalledTimes(2)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(load).toHaveBeenCalledTimes(2)
    mounted.unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(20_000)
    })
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('lists every object type with counts and links into its subroute', async () => {
    render(
      <MemoryOverviewPanel
        loadOverview={async () => ({
          object_types: rows,
          stale: false,
          computed_at: '2026-11-03T11:00:00Z',
        })}
      />
    )

    await screen.findByText('46')
    expect(screen.getByRole('link', { name: 'Email threads' })).toHaveAttribute(
      'href',
      '/settings/memory/email_thread'
    )
    expect(screen.getByText('46')).toBeInTheDocument()
    expect(screen.getByText('01.09.2026, 10:30')).toBeInTheDocument()
    // A type with zero units stays visible; absence is a finding on an inspection surface.
    expect(screen.getByRole('link', { name: 'Chat threads' })).toBeInTheDocument()
  })

  it('renders the load failure with a retry instead of an empty table', async () => {
    render(
      <MemoryOverviewPanel
        loadOverview={async () => {
          throw new Error('The memory overview could not be loaded.')
        }}
      />
    )

    await waitFor(() =>
      expect(screen.getByText('The memory overview could not be loaded.')).toBeInTheDocument()
    )
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})

function render(ui: ReactElement) {
  return rtlRender(
    <NextIntlClientProvider locale="en" messages={{ settings: enSettings, knowledge: enKnowledge }}>
      {ui}
    </NextIntlClientProvider>
  )
}

it('renders German object labels while preserving complete counts and routes', async () => {
  rtlRender(
    <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
      <MemoryOverviewPanel
        loadOverview={async () => ({
          object_types: rows,
          stale: false,
          computed_at: '2026-11-03T11:00:00Z',
        })}
      />
    </NextIntlClientProvider>
  )
  expect(await screen.findByRole('link', { name: 'E-Mail-Verläufe' })).toHaveAttribute(
    'href',
    '/settings/memory/email_thread'
  )
  expect(screen.getByRole('link', { name: 'Chatverläufe' })).toBeInTheDocument()
  expect(screen.getByText('46')).toBeInTheDocument()
})

it('keeps counts unknown until the first snapshot has been computed, including a confirmed zero', async () => {
  vi.useFakeTimers()
  const empty = MEMORY_OBJECT_TYPES.map(object_type => ({
    object_type, object_count: 0, unit_count: 0, latest_observed_at: null, wiki_available: false,
  }))
  const load = vi.fn()
    .mockResolvedValueOnce({ object_types: empty, stale: true, computed_at: null })
    .mockResolvedValue({ object_types: empty, stale: false, computed_at: '2026-11-03T11:00:00Z' })
  try {
    render(<MemoryOverviewPanel loadOverview={load} />)
    await act(async () => { await Promise.resolve() })
    expect(screen.queryAllByText('0')).toHaveLength(0)
    expect(screen.getAllByText('–')).toHaveLength(14)
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000) })
    expect(screen.getAllByText('0')).toHaveLength(14)
  } finally {
    vi.useRealTimers()
  }
})
