import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { describe, expect, it, vi } from 'vitest'
import { DecideView } from './DecideView'

const mocks = vi.hoisted(() => ({ dismiss: vi.fn(), accept: vi.fn(), reject: vi.fn(), refresh: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace: vi.fn() }), usePathname: () => '/decide', useSearchParams: () => new URLSearchParams('view=table') }))
vi.mock('next-intl', () => ({ useLocale: () => 'de', useTranslations: () => (key: string) => key }))
vi.mock('@/lib/api/autonomy', () => ({ getApprovals: async () => ({ approvals: [] }) }))
vi.mock('@/features/work/work-read-data', () => ({ useWorkReadScope: () => ({ scope: { userId: 'test', tenantId: 'tenant' } }) }))
vi.mock('@/components/notifications/NotificationProvider', () => ({ useNotifications: () => ({ refreshNotifications: mocks.refresh }) }))
vi.mock('@/lib/api/notifications', () => ({ dismissNotification: mocks.dismiss }))
vi.mock('@/lib/api/outbound', () => ({ outboundApi: { drafts: () => Promise.resolve({ items: [], total: 0, next_cursor: null }) } }))
vi.mock('@/lib/api/proposals', () => ({ getProposals: () => Promise.resolve([{ id: 'old', title: 'Vorhandener Vorschlag', type: 'summary', updated_at: '2026-11-02' }]), acceptProposal: mocks.accept, rejectProposal: mocks.reject }))
vi.mock('@/lib/api/start', () => ({ getStartOverview: () => Promise.resolve({ blocks: { attention_queue: { items: [
  { id: 'yes', kind: 'info', title: 'Ich brauche deine Entscheidung', reason: 'Ich habe eine Rückfrage zur Freigabe.', href: '/emails', metadata: { notification_id: 'notify-yes', needs_decision: true, decision_question: 'Ja oder nein?' } },
  { id: 'no', kind: 'info', title: 'Nur eine Info', reason: 'Ich habe etwas gesehen.', href: '/emails', metadata: { notification_id: 'notify-no', needs_decision: false } },
] } } }) }))

it('adds only decision infos and completes them without acting on other card kinds', async () => {
  mocks.dismiss.mockResolvedValue({ ok: true })
  mocks.refresh.mockResolvedValue(undefined)
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  render(<QueryClientProvider client={client}><DecideView /></QueryClientProvider>)
  expect(await screen.findByText('Ich brauche deine Entscheidung')).toBeInTheDocument()
  expect(screen.queryByText('Nur eine Info')).not.toBeInTheDocument()
  expect(screen.getByText('Ja oder nein?')).toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'done' }))
  await waitFor(() => expect(mocks.dismiss.mock.calls).toEqual([['notify-yes', { action: 'done' }]]))
  await waitFor(() => expect(screen.queryByText('Ich brauche deine Entscheidung')).not.toBeInTheDocument())
  expect(screen.getByText('Vorhandener Vorschlag')).toBeInTheDocument()
  expect(mocks.accept).not.toHaveBeenCalled()
  expect(mocks.reject).not.toHaveBeenCalled()
  client.clear()
})
