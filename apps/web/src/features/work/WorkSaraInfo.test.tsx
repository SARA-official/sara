import { render, screen, waitFor, fireEvent, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { WorkSaraInfo } from './WorkSaraInfo'

const mocks = vi.hoisted(() => ({ list: vi.fn(), dismiss: vi.fn(), refresh: vi.fn() }))
vi.mock('@/lib/api/notifications', () => ({ listNotifications: mocks.list, dismissNotification: mocks.dismiss }))
vi.mock('@/components/notifications/NotificationProvider', () => ({ useNotifications: () => ({ refreshNotifications: mocks.refresh }) }))
vi.mock('./work-read-data', () => ({ useWorkReadScope: () => ({ scope: { userId: 'test', tenantId: 'tenant' } }) }))
vi.mock('next-intl', () => ({ useLocale: () => 'de', useTranslations: () => (key: string, values?: Record<string, unknown>) => values && 'count' in values ? `${key}:${values.count}` : key }))
vi.mock('@/lib/locale-cookie', () => ({ resolveClientTimezone: () => 'UTC' }))
vi.mock('next/link', () => ({ default: ({ href, children, ...props }: any) => <a href={href} {...props}>{children}</a> }))

const info = (id: string) => ({ id, title: `Meine Info ${id}`, body: 'Ich habe die Frist gesehen.', href: '/emails', created_at: '2026-11-03T12:00:00Z', metadata: {} })

beforeEach(() => { vi.clearAllMocks(); mocks.dismiss.mockResolvedValue({ ok: true }); mocks.refresh.mockResolvedValue(undefined) })

describe('Work Info from SARA', () => {
  it('reads every continuation and completes through the notification owner', async () => {
    mocks.list.mockImplementation(({ cursor }) => Promise.resolve(cursor
      ? { notifications: [info('second')], next_cursor: null }
      : { notifications: [info('first')], next_cursor: 'next' }))
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><WorkSaraInfo /></QueryClientProvider>)
    expect(await screen.findByText('Meine Info second')).toBeInTheDocument()
    expect(mocks.list).toHaveBeenCalledWith({ state: 'active', type: 'sara.info', limit: 100, cursor: 'next' })
    fireEvent.click(screen.getAllByRole('button', { name: 'done' })[0]!)
    await waitFor(() => expect(mocks.dismiss.mock.calls).toEqual([['first', { action: 'done' }]]))
    expect(screen.queryByRole('status')).not.toBeInTheDocument()
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled())
    client.clear()
  })
  it('caps the list at five with a "more" button, groups identical entries and keeps tests in a closed group', async () => {
    const make = (id: string, title: string, at: string, extra: Record<string, unknown> = {}) => ({ id, title, body: `Text ${id}`, href: null, created_at: at, metadata: {}, entity_type: null, ...extra })
    mocks.list.mockResolvedValue({
      notifications: [
        ...['a', 'b', 'c', 'd', 'e', 'f', 'g'].map((id, i) => make(id, `Eintrag ${id}`, `2026-11-07T0${i}:00:00Z`)),
        make('w1', 'B konnte nicht geweckt werden', '2026-11-07T08:00:00Z', { entity_type: 'proactive_wake_failure', body: 'Termin 2026-11-07T04:25:06.052Z Grund: worker_failed. Ende' }),
        make('w2', 'B konnte nicht geweckt werden', '2026-11-07T09:00:00Z', { entity_type: 'proactive_wake_failure', body: 'Termin 2026-11-07T05:25:06.052Z Grund: worker_failed. Ende' }),
        make('m1', 'Postkorb', '2026-11-07T07:00:00Z', { body: 'sender@example.invalid · Frist', metadata: { source_label: 'Quelle · 2026-11-04T07:34:18.000Z' } }),
        make('t1', 'TEST 9.14 Mail', '2026-11-07T10:00:00Z'),
      ],
      next_cursor: null,
    })
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(<QueryClientProvider client={client}><WorkSaraInfo /></QueryClientProvider>)
    await screen.findByText('moreCount:4')
    expect(screen.getAllByTestId('work-sara-info-card')).toHaveLength(5)
    expect(screen.queryByText('TEST 9.14 Mail')).not.toBeInTheDocument()
    expect(document.body.textContent).toContain('sender@example.invalid')
    expect(document.body.textContent).not.toMatch(/\d{4}-\d{2}-\d{2}T/)
    fireEvent.click(screen.getByRole('button', { name: 'moreCount:4' }))
    expect(screen.getAllByTestId('work-sara-info-card')).toHaveLength(9)
    const group = screen.getByText('groupBasis:2').closest('[data-testid="work-sara-info-card"]') as HTMLElement
    fireEvent.click(within(group).getByRole('button', { name: 'done' }))
    await waitFor(() => {
      expect(mocks.dismiss.mock.calls).toEqual([['w2', { action: 'done' }], ['w1', { action: 'done' }]])
    })
    await waitFor(() => expect(mocks.refresh).toHaveBeenCalled())
    client.clear()
  })
})
