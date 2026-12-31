import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { Tabs, TabsContent } from '@/design-system'
import { ContactTabs } from './ContactTabs'

vi.mock('next-intl', () => ({ useTranslations: () => (key: string) => key }))

describe('ContactTabs', () => {
  it('renders the complete horizontal five-tab navigation', () => {
    render(
      <Tabs defaultValue="overview">
        <ContactTabs />
      </Tabs>
    )
    expect(screen.getByRole('tablist')).toHaveAttribute('aria-label', 'detailTabs')
    expect(screen.getAllByRole('tab')).toHaveLength(5)
    expect(screen.getByRole('tab', { name: 'tabs.overview' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'tabs.dossier' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'tabs.communication' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'tabs.relationships' })).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'tabs.data' })).toBeInTheDocument()
  })

  it('W09-A2-T03 moves across tabs with arrow keys and exposes the active panel', async () => {
    const user = userEvent.setup()
    render(
      <Tabs defaultValue="overview">
        <ContactTabs />
        <TabsContent value="overview">Overview panel</TabsContent>
        <TabsContent value="dossier">Dossier panel</TabsContent>
      </Tabs>
    )
    const overview = screen.getByRole('tab', { name: 'tabs.overview' })
    await user.click(overview)
    await user.keyboard('{ArrowRight}')
    expect(screen.getByRole('tab', { name: 'tabs.dossier' })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByRole('tabpanel')).toHaveTextContent('Dossier panel')
  })
})
