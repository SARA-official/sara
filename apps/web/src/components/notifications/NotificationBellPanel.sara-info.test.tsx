import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import notifications from '../../../messages/de/notifications.json'
import { NotificationBellPanel } from './NotificationBellPanel'

const mocks = vi.hoisted(() => ({ list: vi.fn(), refresh: vi.fn() }))
vi.mock('@/lib/api/notifications', () => ({ listNotifications: mocks.list, markNotificationRead: vi.fn() }))
vi.mock('next/navigation', () => ({ useRouter: () => ({ push: vi.fn() }) }))
vi.mock('./NotificationProvider', () => ({ useNotifications: () => ({ summary: { active_issue_count: 0, new_count: 1, test_count: 0 }, refreshNotifications: mocks.refresh }) }))
vi.mock('./RestartIntegrationSyncButton', () => ({ RestartIntegrationSyncButton: () => null }))
vi.mock('@/lib/locale-cookie', () => ({ resolveClientTimezone: () => 'UTC' }))

beforeEach(() => {
  vi.stubGlobal('ResizeObserver', class {
    observe() {}
    disconnect() {}
  })
})

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllGlobals()
})

it('renders SARA’s words with localized heading, urgency, decision link and source provenance', async () => {
  mocks.list.mockImplementation(({ state }) => Promise.resolve({ notifications: state === 'new' ? [{
    id: 'one', type: 'sara.info', title: 'Ich habe die Frist gesehen', body: 'Ich brauche deine Freigabe.', href: '/emails?message=source', created_at: '2026-11-03T12:00:00Z',
    metadata: { urgency: 'time_critical', needs_decision: true, source_label: 'Freigabe bis morgen · 03.11.' },
  }] : [], next_cursor: null }))
  mocks.refresh.mockResolvedValue(undefined)
  render(<NextIntlClientProvider locale="de" messages={{ notifications }}><NotificationBellPanel onNavigate={() => {}} /></NextIntlClientProvider>)
  expect(screen.queryByRole('status')).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  expect(await screen.findByText('Info von SARA · zeitkritisch')).toBeInTheDocument()
  expect(screen.getByText('Ich habe die Frist gesehen').closest('a')).toHaveAttribute('href', '/emails?message=source')
  expect(screen.getByRole('link', { name: 'Wartet auf deine Entscheidung' })).toHaveAttribute('href', '/decide')
  expect(screen.queryByText('SARA im Hintergrund · Anlass: Freigabe bis morgen · 03.11.')).not.toBeInTheDocument()
  fireEvent.click(screen.getByRole('button', { name: 'Herkunft' }))
  expect(await screen.findByText('SARA im Hintergrund · Anlass: Freigabe bis morgen · 03.11.')).toBeInTheDocument()
})

it('expands a long SARA info in the bell without navigating', async () => {
  const body = 'Start. ' + 'x'.repeat(1989) + ' End'
  vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(120)
  vi.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(34)
  mocks.list.mockImplementation(({ state }) => Promise.resolve({ notifications: state === 'new' ? [{
    id: 'long', type: 'sara.info', title: 'TEST', body, href: '/emails?message=source', created_at: '2026-11-03T12:00:00Z',
  }] : [], next_cursor: null }))
  mocks.refresh.mockResolvedValue(undefined)
  const onNavigate = vi.fn()
  render(<NextIntlClientProvider locale="de" messages={{ notifications }}><NotificationBellPanel onNavigate={onNavigate} /></NextIntlClientProvider>)

  const more = await screen.findByRole('button', { name: 'Mehr' })
  expect(more).toHaveAttribute('aria-expanded', 'false')
  fireEvent.click(more)

  const less = screen.getByRole('button', { name: 'Weniger' })
  expect(less).toHaveAttribute('aria-expanded', 'true')
  const fullBody = document.getElementById(less.getAttribute('aria-controls')!)
  expect(fullBody).toHaveAttribute('data-expanded')
  expect(fullBody?.textContent).toBe(body)
  expect(onNavigate).not.toHaveBeenCalled()

  fireEvent.click(less)
  expect(screen.getByRole('button', { name: 'Mehr' })).toHaveAttribute('aria-expanded', 'false')
})
