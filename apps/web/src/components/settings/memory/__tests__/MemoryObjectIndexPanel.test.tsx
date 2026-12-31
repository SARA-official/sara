import { act, fireEvent, render as rtlRender, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'

import enSettings from '@/../messages/en/settings.json'
import type { MemoryObjectPage } from '@/lib/api/memory-inspection'
import { MemoryObjectIndexPanel } from '../MemoryObjectIndexPanel'

vi.mock('../MemoryObjectDetailPanel', () => ({ MemoryObjectDetailPanel: () => null }))

const page: MemoryObjectPage = {
  objects: [
    {
      object_type: 'contact',
      object_id: 'test-contact',
      object_ref_id: 'test-ref',
      display_name: 'TEST contact',
      unit_count: 4,
      latest_observed_at: '2026-11-16T09:00:00.000Z',
      label_keys: ['contact.fact'],
    },
  ],
  total: 1,
  limit: 50,
  offset: 0,
  stale: false,
  computed_at: '2026-11-16T09:00:00.000Z',
}

function render(ui: ReactElement) {
  return rtlRender(
    <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
      {ui}
    </NextIntlClientProvider>
  )
}

async function flush() {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('MemoryObjectIndexPanel', () => {
  afterEach(() => vi.useRealTimers())

  it('shows the empty table shell immediately without a status or premature empty message', () => {
    render(
      <MemoryObjectIndexPanel objectType="contact" loadObjects={() => new Promise(() => {})} />
    )
    expect(screen.getByRole('table')).toBeInTheDocument()
    expect(screen.getAllByRole('columnheader')).toHaveLength(4)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByTestId('memory-index-empty')).not.toBeInTheDocument()
    expect(document.body.textContent).not.toMatch(/loading|wird geladen|werden geladen/i)
  })

  it('keeps a cold stale cache blank and retries only at 2, 5 and 10 seconds', async () => {
    vi.useFakeTimers()
    const load = vi.fn(async () => ({
      ...page,
      objects: [],
      total: 0,
      stale: true,
      computed_at: null,
    }))
    render(<MemoryObjectIndexPanel objectType="contact" loadObjects={load} />)
    await flush()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.queryByTestId('memory-index-empty')).not.toBeInTheDocument()
    for (const [delay, calls] of [
      [1999, 1],
      [1, 2],
      [3000, 3],
      [5000, 4],
      [60000, 4],
    ]) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(delay)
      })
      expect(load).toHaveBeenCalledTimes(calls)
    }
  })

  it('shows saved rows and cancels remaining retries once fresh', async () => {
    vi.useFakeTimers()
    const load = vi
      .fn()
      .mockResolvedValueOnce({ ...page, stale: true })
      .mockResolvedValue(page)
    render(<MemoryObjectIndexPanel objectType="contact" loadObjects={load} />)
    await flush()
    expect(screen.getByRole('link', { name: 'TEST contact' })).toHaveAttribute(
      'href',
      '/settings/memory/contact?object=test-contact'
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2000)
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60000)
    })
    expect(load).toHaveBeenCalledTimes(2)
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
  })

  it('cancels stale-page timers on pagination and ignores results after unmount', async () => {
    vi.useFakeTimers()
    let finish: (result: MemoryObjectPage) => void = () => {}
    const load = vi
      .fn()
      .mockResolvedValueOnce({ ...page, total: 51, stale: true })
      .mockImplementationOnce(
        () =>
          new Promise<MemoryObjectPage>((resolve) => {
            finish = resolve
          })
      )
    const mounted = render(<MemoryObjectIndexPanel objectType="contact" loadObjects={load} />)
    await flush()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(load).toHaveBeenLastCalledWith({ objectType: 'contact', limit: 50, offset: 50 })
    mounted.unmount()
    await act(async () => {
      finish({ ...page, stale: true })
      await vi.advanceTimersByTimeAsync(60000)
    })
    expect(load).toHaveBeenCalledTimes(2)
    expect(vi.getTimerCount()).toBe(0)
  })

  it('distinguishes a confirmed empty list from a failed read without status nodes', async () => {
    const mounted = render(
      <MemoryObjectIndexPanel
        objectType="contact"
        loadObjects={async () => ({ ...page, total: 0, objects: [] })}
      />
    )
    await flush()
    expect(screen.getByTestId('memory-index-empty')).toBeInTheDocument()
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    mounted.unmount()
    render(
      <MemoryObjectIndexPanel
        objectType="contact"
        loadObjects={async () => {
          throw new Error('TEST read failure')
        }}
      />
    )
    await flush()
    expect(screen.getByRole('alert')).toHaveTextContent('TEST read failure')
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })
})
