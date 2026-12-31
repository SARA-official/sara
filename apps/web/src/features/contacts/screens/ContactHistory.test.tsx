import { fireEvent, render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ContactHistory } from './ContactHistory'
import { getLegacyContactSnapshots } from '@/lib/api/contacts'

vi.mock('@/lib/api/contacts', () => ({ getLegacyContactSnapshots: vi.fn() }))
vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key, useLocale: () => 'en' }))

describe('ContactHistory', () => {
  it('opens historical knowledge and stored snapshots for the selected contact', async () => {
    vi.mocked(getLegacyContactSnapshots).mockResolvedValue([
      {
        id: 'snapshot-1',
        summary: 'Historical summary',
        next_action: null,
        created_at: '2026-09-01T00:00:00Z',
      },
    ])
    render(
      <ContactHistory
        contactId="contact-1"
        dossierHref="/contacts/contact-1?tab=dossier&return=%2Fcontacts%3Fpage%3D2"
      />
    )
    expect(getLegacyContactSnapshots).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'snapshots' }))

    expect(await screen.findByText('Historical summary')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'historyDossier' })).toHaveAttribute(
      'href',
      '/contacts/contact-1?tab=dossier&return=%2Fcontacts%3Fpage%3D2'
    )
    expect(getLegacyContactSnapshots).toHaveBeenCalledWith('contact-1')
  })
})
