import { render, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import type { ReactNode } from 'react'
import ContactsLayout from '@/app/contacts/layout'
import ContactsPage from '@/app/contacts/page'

const navigation = vi.hoisted(() => ({ pathname: '/contacts', id: undefined as string | undefined }))
vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
  useParams: () => ({ id: navigation.id }),
  useSearchParams: () => new URLSearchParams(),
}))
// Vitest uses React 18. Next's App Router supplies React Activity in the browser.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  Activity: ({ children, mode }: { children: ReactNode; mode: 'hidden' | 'visible' }) => (
    <div hidden={mode === 'hidden'}>{children}</div>
  ),
}))
vi.mock('@/components/auth/AuthGuard', () => ({
  AuthGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}))
vi.mock('@/features/contacts/screens/ContactsScreen', () => ({
  ContactsScreen: () => <div data-testid="contacts-screen" />,
}))

describe('Contacts route integration', () => {
  it('shows the same list after a detail visit without a server capability request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const renderRoute = () => (
      <ContactsLayout>
        {navigation.id ? <div data-testid="contact-detail" /> : <ContactsPage />}
      </ContactsLayout>
    )
    try {
      const { rerender } = render(renderRoute())
      const list = await screen.findByTestId('contacts-screen')

      navigation.pathname = '/contacts/contact-1'
      navigation.id = 'contact-1'
      rerender(renderRoute())
      expect(list).not.toBeVisible()
      expect(screen.getByTestId('contact-detail')).toBeVisible()

      navigation.pathname = '/contacts'
      navigation.id = undefined
      rerender(renderRoute())
      expect(screen.getByTestId('contacts-screen')).toBe(list)
      expect(list).toBeVisible()
      expect(fetchSpy).not.toHaveBeenCalled()
    } finally {
      fetchSpy.mockRestore()
    }
  })
})
