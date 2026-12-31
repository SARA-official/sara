import { render, screen } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { expect, it, vi } from 'vitest'

import de from '../../../messages/de/common.json'
import en from '../../../messages/en/common.json'
import { DecideView } from './DecideView'

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: vi.fn() }),
  usePathname: () => '/decide',
  useSearchParams: () => new URLSearchParams(),
}))
vi.mock('@/features/work/work-read-data', () => ({
  useWorkReadScope: () => ({ scope: { userId: 'reader', tenantId: 'workspace' } }),
}))
vi.mock('@/components/notifications/NotificationProvider', () => ({
  useNotifications: () => ({ refreshNotifications: vi.fn() }),
}))
vi.mock('@/lib/api/outbound', () => ({
  outboundApi: { drafts: async () => ({ items: [], total: 0, next_cursor: null }) },
}))
vi.mock('@/lib/api/autonomy', () => ({ getApprovals: async () => ({ approvals: [] }) }))
vi.mock('@/lib/api/proposals', () => ({ getProposals: async () => [] }))
vi.mock('@/lib/api/start', () => ({
  getStartOverview: async () => ({ blocks: { attention_queue: { items: [] } } }),
}))
vi.mock('@/features/communication/compose/Composer', () => ({ Composer: () => null }))

it.each([
  ['en', en, 'Decide', 'Refresh', 'Nothing needs your decision right now.'],
  ['de', de, 'Entscheiden', 'Aktualisieren', 'Gerade wartet nichts auf deine Entscheidung.'],
] as const)('shows the empty decision view in %s', async (locale, common, title, action, empty) => {
  const client = new QueryClient()
  render(
    <NextIntlClientProvider locale={locale} messages={{ common }} timeZone="Europe/Vienna">
      <QueryClientProvider client={client}><DecideView /></QueryClientProvider>
    </NextIntlClientProvider>
  )
  expect(await screen.findByText(empty)).toBeVisible()
  expect(screen.getByText(title)).toBeVisible()
  expect(screen.getByRole('button', { name: action })).toBeVisible()
  client.clear()
})
