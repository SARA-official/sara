import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { expect, it, vi } from 'vitest'

import chat from '../../../../messages/en/chat.json'
import common from '../../../../messages/en/common.json'
import { getAvailableModelsForUser } from '@/lib/api/settings-email-triage'
import AutonomySettingsPage from './page'

vi.mock('@/lib/api/autonomy', () => ({
  getHats: async () => [],
  getAgents: async () => [],
  getPolicies: async () => [],
  getToolCatalogOptions: async () => [],
}))
vi.mock('@/lib/api/automations', () => ({ getAutomations: async () => [] }))
vi.mock('@/lib/api/settings-email-triage', () => ({ getAvailableModelsForUser: vi.fn() }))

function renderRuntime() {
  render(
    <NextIntlClientProvider locale="en" messages={{ chat, common }} timeZone="Europe/Vienna">
      <AutonomySettingsPage />
    </NextIntlClientProvider>
  )
}

it('reports a failed model lookup without claiming there are no models', async () => {
  vi.mocked(getAvailableModelsForUser).mockRejectedValueOnce(new Error('Unavailable'))
  renderRuntime()
  expect(await screen.findByText('The list of connected models could not be loaded.')).toBeVisible()
  expect(screen.queryByText(/No connected models/)).toBeNull()
})

it('identifies a successful empty catalog and links to the runs on the same page', async () => {
  vi.mocked(getAvailableModelsForUser).mockResolvedValueOnce([])
  renderRuntime()
  expect(await screen.findByText(/No connected models/)).toBeVisible()
  expect(screen.getByRole('link', { name: 'Runs' })).toHaveAttribute('href', '#runs')
  expect(document.getElementById('runs')).toHaveTextContent('Runtime Diagnostics')
})
