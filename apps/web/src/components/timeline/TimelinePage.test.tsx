import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { expect, it, vi } from 'vitest'

import de from '../../../messages/de/navigation.json'
import en from '../../../messages/en/navigation.json'
import { TimelinePage } from './TimelinePage'

vi.mock('@/lib/api/tasks', () => ({ getTenantId: async () => 'workspace' }))
vi.mock('@/lib/api/timeline', () => ({
  getTimelineHats: async () => [],
  getTimelineEvents: async () =>
    ['coreengine.command.executed', 'tools.catalog_synced'].map((event_type, index) => ({
      id: String(index),
      event_type,
      occurred_at: '2026-12-31T12:00:00Z',
      payload: {},
    })),
}))

it.each([
  ['en', en, 'Command executed', 'Tool catalog synchronized'],
  ['de', de, 'Befehl ausgeführt', 'Werkzeugkatalog synchronisiert'],
] as const)('shows localized journal entries in %s', async (locale, navigation, command, sync) => {
  render(
    <NextIntlClientProvider locale={locale} messages={{ navigation }} timeZone="Europe/Vienna">
      <TimelinePage />
    </NextIntlClientProvider>
  )
  await screen.findByText(/^(Trace|Spur): 0$/)
  expect(screen.getByText(command)).toBeVisible()
  expect(screen.getByText(sync)).toBeVisible()
  expect(screen.queryByText(/^(coreengine\.command\.executed|tools\.catalog_synced)$/)).toBeNull()
})
