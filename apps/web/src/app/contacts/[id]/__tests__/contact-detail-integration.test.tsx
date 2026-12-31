import { describe, expect, it, vi } from 'vitest'
import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import ContactDetailPage, { generateMetadata } from '../page'
import NotFound from '../not-found'

vi.mock('next-intl/server', () => ({
  getLocale: async () => 'en',
  getTimeZone: async () => 'Europe/Vienna',
  getMessages: async () => ({}),
}))
vi.mock('next/navigation', () => ({ usePathname: () => '/contacts/contact-1' }))
vi.mock('@/lib/server-core-api', () => ({ getServerAuthHeaders: async () => ({}) }))
vi.mock('@/components/auth/AuthGuard', () => ({
  AuthGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('@/features/contacts/screens/ContactScreen', () => ({
  ContactScreen: ({ id }: { id: string }) => <div data-testid="contact-screen">{id}</div>,
}))
vi.mock('@/features/contacts/shared/ContactNotFound', () => ({
  ContactNotFound: () => <section data-testid="contact-not-found" />,
}))

describe('Contact detail route', () => {
  it('mounts the canonical screen for a deep link without a legacy server read', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const element = await ContactDetailPage({
      params: Promise.resolve({ id: 'contact-1' }),
      searchParams: Promise.resolve({}),
    })
    render(
      <NextIntlClientProvider locale="en" messages={{}} timeZone="Europe/Vienna">
        {element}
      </NextIntlClientProvider>
    )

    expect(screen.getByTestId('contact-screen')).toHaveTextContent('contact-1')
    expect(fetchSpy).not.toHaveBeenCalled()
    fetchSpy.mockRestore()
  })

  it('uses stable metadata while the authorized client read resolves the contact', () => {
    expect(generateMetadata()).toEqual({ title: 'SARA Contacts' })
  })

  it('renders the same not-found state the screen shows for a Core 404', () => {
    render(<NotFound />)
    expect(screen.getByTestId('contact-not-found')).toBeInTheDocument()
  })
})
