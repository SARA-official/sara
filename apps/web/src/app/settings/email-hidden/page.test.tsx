import { screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import { renderInboundEmail } from '@/components/settings/inbound-email/test-utils'
import HiddenEmailPage from './page'

vi.mock('@/lib/api/settings-email-triage', () => {
  const pagination = { page: 1, total_pages: 1, total: 0 }
  return {
    getEmailSenderPolicies: async () => ({ policies: [], pagination }),
    getEmailSenderDomainPolicies: async () => ({ policies: [] }),
    getEmailSenderPolicySuggestionBacklog: async () => ({
      suggestions: [],
      pagination,
      status_counts: { pending: 0, approved: 0, rejected: 0 },
    }),
  }
})

describe('HiddenEmailPage', () => {
  it.each([
    ['en', 'Email address or domain', 'Hide', 'No matching sender rules.', 'Pending (0)'],
    [
      'de',
      'E-Mail-Adresse oder Domain',
      'Ausblenden',
      'Keine passenden Absenderregeln.',
      'Offen (0)',
    ],
  ] as const)(
    'shows the rule form and results in %s',
    async (locale, label, action, empty, status) => {
      renderInboundEmail(<HiddenEmailPage />, { locale })
      expect(await screen.findByText(empty)).toBeVisible()
      expect(screen.getByLabelText(label)).toBeVisible()
      expect(screen.getByRole('button', { name: action })).toBeVisible()
      expect(screen.getByRole('button', { name: status })).toBeVisible()
    }
  )
})
