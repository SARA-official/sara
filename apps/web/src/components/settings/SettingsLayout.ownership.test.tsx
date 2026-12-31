import {
  cleanup,
  render as testingLibraryRender,
  screen,
  within,
  waitFor,
} from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { ReactElement } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import deNavigation from '../../../messages/de/navigation.json'
import enNavigation from '../../../messages/en/navigation.json'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'

import { SettingsLayout } from './SettingsLayout'
import styles from './SettingsLayout.module.css'

const navigation = vi.hoisted(() => ({ pathname: '/settings' }))
const currentTenant = vi.hoisted(() => ({ get: vi.fn() }))
const setup = vi.hoisted(() => ({ access: undefined as { eligible: boolean; flow?: 'foss' | 'saas' } | undefined }))

vi.mock('next/navigation', () => ({
  usePathname: () => navigation.pathname,
  useRouter: () => ({ back: vi.fn(), push: vi.fn() }),
}))

vi.mock('@/lib/api/current-tenant', () => ({
  getCurrentTenant: currentTenant.get,
}))

vi.mock('@/features/onboarding/use-welcome-reminder', () => ({
  useWelcomeAccess: () => ({ data: setup.access }),
}))

vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({
    user: {
      email: 'member@example.test',
      user_metadata: { display_name: 'Member' },
    },
  }),
}))

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

function renderSettingsLayout(ui: ReactElement, locale: 'de' | 'en' = 'en') {
  const settings = locale === 'de' ? deSettings : enSettings
  const navigation = locale === 'de' ? deNavigation : enNavigation
  return testingLibraryRender(
    <NextIntlClientProvider locale={locale} messages={{ settings, navigation }} timeZone="Europe/Berlin">
      {ui}
    </NextIntlClientProvider>
  )
}

describe('SettingsLayout canonical ownership', () => {
  it('keeps the way back into the setup, named after the installation, for accounts that have one', () => {
    navigation.pathname = '/settings/profile'
    setup.access = { eligible: true, flow: 'foss' }
    const own = renderSettingsLayout(<SettingsLayout>Profil</SettingsLayout>, 'de')
    expect(screen.getByRole('link', { name: 'Installation' }))
      .toHaveAttribute('href', '/welcome?resume=1&returnUrl=%2Fsettings')
    own.unmount()
    setup.access = { eligible: true, flow: 'saas' }
    const invited = renderSettingsLayout(<SettingsLayout>Profil</SettingsLayout>, 'de')
    expect(screen.getByRole('link', { name: 'Meine Einrichtung' })).toBeInTheDocument()
    invited.unmount()
    setup.access = { eligible: false }
    renderSettingsLayout(<SettingsLayout>Profil</SettingsLayout>, 'de')
    expect(screen.queryByRole('link', { name: /Einrichtung/ })).toBeNull()
    setup.access = undefined
  })

  it('renders Proactive as one guarded workspace without an outer Settings rail', async () => {
    navigation.pathname = '/settings/sara/proactive'
    const view = renderSettingsLayout(
      <SettingsLayout>
        <div>Private Proactive workspace</div>
      </SettingsLayout>
    )
    await screen.findByText('Private Proactive workspace')
    expect(document.querySelector('[data-proactive-workspace]')).not.toBeNull()
    expect(document.querySelector('aside')).toBeNull()
    expect(document.querySelector('[data-settings-content]')).toBeNull()
    currentTenant.get.mockResolvedValue({ id: 'tenant-a', role: 'member' })
    view.unmount()
    renderSettingsLayout(
      <SettingsLayout>
        <div>Private Proactive workspace</div>
      </SettingsLayout>
    )
    await screen.findByRole('alert')
    expect(screen.queryByText('Private Proactive workspace')).not.toBeInTheDocument()
  })

  beforeEach(() => {
    navigation.pathname = '/settings'
    currentTenant.get.mockResolvedValue({ id: 'tenant-a', role: 'admin' })
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it.each([
    ['admin', 'Workspace admin'],
    ['user', 'Team member'],
    ['viewer', 'Viewer'],
  ])('shows the current workspace role on the mobile profile row for %s', async (role, label) => {
    currentTenant.get.mockResolvedValue({ id: 'tenant-a', role })
    renderSettingsLayout(<SettingsLayout>Workspace</SettingsLayout>)
    expect(await screen.findByText(`Member · ${label}`)).toBeInTheDocument()
    expect(currentTenant.get).toHaveBeenCalledTimes(1)
  })

  it('lists durable workspace policy without separate Integrations routes', async () => {
    renderSettingsLayout(
      <SettingsLayout>
        <div>Workspace settings home</div>
      </SettingsLayout>
    )

    await waitFor(() =>
      expect(
        screen
          .getAllByRole('link')
          .some((link) => link.getAttribute('href') === '/settings/integrations')
      ).toBe(true)
    )
    const hrefs = screen.getAllByRole('link').map((link) => link.getAttribute('href'))
    expect(hrefs).toContain('/settings/profile')
    expect(hrefs).toContain('/settings/workspace')
    expect(hrefs).toContain('/settings/appearance')
    expect(hrefs).not.toContain('/settings/ai')
    expect(hrefs).toContain('/settings/semantic-memory')
    expect(hrefs).toContain('/settings/integrations')
    expect(hrefs).not.toContain('/settings/provider-credentials')
    // Decided 2026-10-08: Security, Notifications and Data and privacy are Settings pages
    // in the v4 format, listed under Account next to Profile.
    expect(hrefs).toContain('/settings/security')
    expect(hrefs).toContain('/settings/notifications')
    expect(hrefs).toContain('/settings/data')
    expect(hrefs.some((href) => href?.startsWith('/account/'))).toBe(false)
    expect(hrefs).not.toContain('/settings/dashboard')
    expect(hrefs).not.toContain('/settings/processes')
    expect(hrefs).not.toContain('/settings/system')
    expect(hrefs).not.toContain('/settings/ai-employees')
    expect(hrefs).not.toContain('/settings/email-triage')
  })

  it('hides tenant-wide policy entries from ordinary members', async () => {
    currentTenant.get.mockResolvedValue({ id: 'tenant-a', role: 'member' })
    renderSettingsLayout(
      <SettingsLayout>
        <div>Workspace settings home</div>
      </SettingsLayout>
    )

    await waitFor(() => expect(currentTenant.get).toHaveBeenCalled())
    const hrefs = screen.getAllByRole('link').map((link) => link.getAttribute('href'))
    expect(hrefs).toContain('/settings/workspace')
    expect(hrefs).toContain('/settings/appearance')
    expect(hrefs).toContain('/settings/integrations')
    expect(hrefs).toContain('/settings/wiki-editor')
    expect(hrefs).not.toContain('/settings/memory')
    expect(hrefs).not.toContain('/settings/ai')
    expect(hrefs).not.toContain('/settings/sara')
    expect(hrefs).not.toContain('/settings/semantic-memory')
    expect(hrefs).not.toContain('/settings/provider-credentials')
    expect(hrefs).not.toContain('/settings/roles')
  })

  it('keeps every authorized settings route in the grouped rail', async () => {
    navigation.pathname = '/settings/integrations'
    renderSettingsLayout(
      <SettingsLayout>
        <div>Integration tabs</div>
      </SettingsLayout>
    )
    await waitFor(() =>
      expect(screen.getAllByRole('link', { name: 'SARA' }).length).toBeGreaterThan(0)
    )
    const rail = document.querySelector('aside')!
    const hrefs = Array.from(rail.querySelectorAll('a')).map((link) => link.getAttribute('href'))
    for (const href of [
      '/settings/profile',
      '/settings/security',
      '/settings/notifications',
      '/settings/data',
      '/settings/workspace',
      '/settings/appearance',
      '/settings/sara',
      '/settings/semantic-memory',
      '/settings/wiki-editor',
      '/settings/modules',
      '/settings/data-model',
      '/settings/inbound-email',
      '/settings/routes',
      '/settings/integrations',
    ]) {
      expect(hrefs).toContain(href)
    }
    expect(within(rail).getByRole('heading', { name: 'Connections' })).toBeInTheDocument()
    expect(within(rail).getByRole('link', { name: 'Integrations' })).toHaveAttribute(
      'aria-current',
      'page'
    )
    expect(rail).toHaveAttribute('data-open')
    const content = document.querySelector('[data-settings-content]')!
    expect(rail.contains(content)).toBe(false)

    // The rail has the height of the window below the command bar and scrolls inside itself, the
    // content may shrink, and the rail appears from 1080 px on.
    expect(rail).toHaveClass(styles.railBox!)
    expect(rail.querySelector('nav')!.parentElement).toHaveClass(styles.railPane!)
    expect(content.parentElement).toHaveClass(styles.main!)
    const css = readFileSync(
      path.resolve(process.cwd(), 'src/components/settings/SettingsLayout.module.css'),
      'utf8'
    )
    expect(css).toMatch(
      /\n\.railBox \{[^{}]*display: none;[^{}]*height: calc\(100dvh - var\(--sara-measure-command-bar\)\);/
    )
    expect(css).toMatch(/\n\.railPane \{[^{}]*min-height: 0;[^{}]*overflow-y: auto;/)
    expect(css).toMatch(/\n\.main,[^{}]*\{[^{}]*min-width: 0;/)
    expect(css).toMatch(
      /@media \(min-width: 1080px\) \{\s*\.layout,\s*\.railBox \{\s*display: flex;/
    )
  })

  it('fails closed on a direct privileged settings route', async () => {
    navigation.pathname = '/settings/ai'
    currentTenant.get.mockResolvedValue({ id: 'tenant-a', role: 'member' })
    renderSettingsLayout(
      <SettingsLayout>
        <div>Private AI policy</div>
      </SettingsLayout>
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Workspace administrator access required'
    )
    expect(screen.queryByText('Private AI policy')).not.toBeInTheDocument()
  })

  it('fails closed on the direct Semantic Memory settings route', async () => {
    navigation.pathname = '/settings/semantic-memory'
    currentTenant.get.mockResolvedValue({ id: 'tenant-a', role: 'member' })
    renderSettingsLayout(
      <SettingsLayout>
        <div>Private Semantic Memory policy</div>
      </SettingsLayout>
    )

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Workspace administrator access required'
    )
    expect(screen.queryByText('Private Semantic Memory policy')).not.toBeInTheDocument()
  })

  it('localizes every member-visible Settings navigation item in German', async () => {
    renderSettingsLayout(
      <SettingsLayout>
        <div>Einstellungen</div>
      </SettingsLayout>,
      'de'
    )

    await waitFor(() => expect(currentTenant.get).toHaveBeenCalled())
    expect(screen.getAllByText('Einstellungen').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Arbeitsbereich').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Darstellung').length).toBeGreaterThan(0)
    expect(
      screen.getByText('Farbschema, Anzeigedichte sowie Einstellungen für Text und Bewegung')
    ).toBeInTheDocument()
    expect(screen.getAllByText('Eingehende E-Mails').length).toBeGreaterThan(0)
    expect(
      screen.getByText('Wie deine E-Mails bewertet werden und welche Regeln dahinterstehen')
    ).toBeInTheDocument()
    expect(screen.getAllByText('Integrationen').length).toBeGreaterThan(0)
    expect(screen.queryByText('Workspace')).not.toBeInTheDocument()
    expect(screen.queryByText('Integrations')).not.toBeInTheDocument()
  })
  it('localizes every authorized settings label and mobile profile copy in German', async () => {
    renderSettingsLayout(
      <SettingsLayout>
        <div>Settings content</div>
      </SettingsLayout>,
      'de'
    )
    await waitFor(() =>
      expect(screen.getAllByRole('link', { name: /Woraus SARA lernt/ }).length).toBeGreaterThan(0)
    )
    for (const label of ['Gedächtnis', 'Wiki-Editor', 'Aufgabenrichtlinie', 'Routen']) {
      expect(screen.getAllByRole('link', { name: new RegExp(label) }).length).toBeGreaterThan(0)
    }
    expect(screen.getByText('Mein Profil')).toBeInTheDocument()
    expect(screen.queryByText('My Profile')).not.toBeInTheDocument()
    expect(screen.queryByText('Semantic Memory')).not.toBeInTheDocument()
    expect(screen.queryByText('Task Policy')).not.toBeInTheDocument()
  })
})
