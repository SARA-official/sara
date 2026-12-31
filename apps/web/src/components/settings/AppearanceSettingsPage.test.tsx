import { ROOT_ATTRIBUTE } from '@sara/contracts'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import deCommon from '../../../messages/de/common.json'
import enCommon from '../../../messages/en/common.json'
import deSettings from '../../../messages/de/settings.json'
import enSettings from '../../../messages/en/settings.json'
import { BUILT_IN_THEME_PRESET_IDS } from '@/design-system/themes/tokens'
import { resetAppearanceStoreForTests } from '@/design-system/providers/AppearanceSynchronizer'

import { AppearanceSettingsPage } from './AppearanceSettingsPage'

vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: vi.fn() }),
}))

function renderPage(locale: 'de' | 'en') {
  return render(
    <NextIntlClientProvider
      locale={locale}
      messages={{ settings: locale === 'de' ? deSettings : enSettings, common: locale === 'de' ? deCommon : enCommon }}
      timeZone="Europe/Berlin"
    >
      <AppearanceSettingsPage />
    </NextIntlClientProvider>
  )
}

describe('AppearanceSettingsPage', () => {
  beforeEach(() => {
    resetAppearanceStoreForTests()
    localStorage.clear()
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.density)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.textScale)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.readingSpacing)
    document.documentElement.removeAttribute(ROOT_ATTRIBUTE.reducedMotion)
  })

  it('renders all built-in themes and the canonical appearance axes in English', () => {
    renderPage('en')

    expect(screen.getByRole('heading', { level: 1, name: 'Appearance' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Color theme' })).toBeInTheDocument()
    expect(
      BUILT_IN_THEME_PRESET_IDS.map((id) => screen.getByTestId(`appearance-preset-${id}`))
    ).toHaveLength(12)
    expect(screen.getByTestId('appearance-preset-custom-create')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /SARA Calm/ })).toHaveAttribute(
      'aria-pressed',
      'true'
    )
    expect(screen.getByRole('group', { name: 'Light and dark mode' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Light' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'System' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Dark' })).toBeEnabled()
    expect(screen.getByRole('group', { name: 'Interface density' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Text and motion' })).toBeInTheDocument()
    expect(screen.getByText('Saved with your account')).toBeInTheDocument()
    expect(screen.queryByText(/contrast/i)).not.toBeInTheDocument()
  })

  it('selects a built-in preset through the canonical appearance store', async () => {
    renderPage('en')

    fireEvent.click(screen.getByRole('button', { name: /Corporate/ }))

    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Corporate/ })).toHaveAttribute(
        'aria-pressed',
        'true'
      )
    )
    expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.themePreset, 'corporate')
  })

  it('renders the complete canonical surface from the German catalog', () => {
    renderPage('de')

    expect(screen.getByRole('heading', { level: 1, name: 'Darstellung' })).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Farbthema' })).toHaveAccessibleDescription(
      'Wähle eine Farbpalette. Layout, Schrift und Abstände bleiben gleich.'
    )
    expect(screen.getByRole('button', { name: 'Hell' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'System' })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: 'Dunkel' })).toBeEnabled()
    expect(screen.getByRole('group', { name: 'Anzeigedichte' })).toBeInTheDocument()
    expect(
      screen.getByText('Lege fest, wie viel Inhalt auf deinen Bildschirm passt.')
    ).toBeInTheDocument()
    expect(screen.getByRole('group', { name: 'Text und Bewegung' })).toBeInTheDocument()
    expect(screen.getByText('Leseabstände erhöhen')).toBeInTheDocument()
    expect(screen.getByText('In deinem Konto gespeichert')).toBeInTheDocument()
    expect(screen.queryByText('Theme')).not.toBeInTheDocument()
  })

  it('uses coherent panel headings and descriptions with text-owned control names', () => {
    renderPage('en')

    expect(
      screen.getAllByRole('heading', { level: 2 }).map((heading) => heading.textContent)
    ).toEqual([
      'Color theme',
      'Light and dark mode',
      'Interface density',
      'Text and motion',
      enSettings.appearance.phoneFooter.label,
      enSettings.appearance.chatWait.label,
      enCommon.pwa.title,
      'Saved with your account',
    ])

    const theme = screen.getByRole('group', { name: 'Light and dark mode' })
    const density = screen.getByRole('group', { name: 'Interface density' })
    const accessibility = screen.getByRole('group', { name: 'Text and motion' })
    expect(theme).toHaveAccessibleDescription('Choose when SARA uses the light or dark palette.')
    expect(density).toHaveAccessibleDescription('Choose how much content fits on your screen.')
    expect(accessibility).toHaveAccessibleDescription(
      'Make text easier to read and reduce interface movement.'
    )

    const light = within(theme).getByRole('button', { name: 'Light' })
    const system = within(theme).getByRole('button', { name: 'System' })
    const dark = within(theme).getByRole('button', { name: 'Dark' })
    for (const [button, glyphClass] of [
      [light, 'lucide-sun'],
      [system, 'lucide-monitor'],
      [dark, 'lucide-moon'],
    ] as const) {
      const icon = button.querySelector('svg')
      expect(icon).toHaveClass(glyphClass)
      expect(icon).toHaveAttribute('aria-hidden', 'true')
      expect(icon).not.toHaveAttribute('aria-label')
      expect(within(button).queryByRole('img')).not.toBeInTheDocument()
    }

    expect(dark).toBeEnabled()
    fireEvent.click(dark)
    expect(system).toHaveAttribute('aria-pressed', 'false')
    expect(dark).toHaveAttribute('aria-pressed', 'true')
  })

  it('opens the custom editor and rejects an invalid hex value', () => {
    renderPage('en')

    fireEvent.click(screen.getByRole('button', { name: 'Create custom theme' }))
    fireEvent.change(screen.getByLabelText('Theme name'), { target: { value: 'My focus' } })
    fireEvent.change(screen.getByLabelText('App canvas'), { target: { value: '#oops' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save custom theme' }))

    expect(screen.getByText('Use a six-digit hex color such as #0A7D74.')).toBeInTheDocument()
    expect(screen.getByLabelText('App canvas')).toHaveAttribute('aria-invalid', 'true')
  })

  it('blocks insufficient contrast and supports save and delete through the canonical writer', async () => {
    renderPage('en')
    fireEvent.click(screen.getByRole('button', { name: 'Create custom theme' }))
    fireEvent.change(screen.getByLabelText('Theme name'), { target: { value: 'Deep focus' } })
    fireEvent.change(screen.getByLabelText('Primary text'), { target: { value: '#F7F5F3' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save custom theme' }))
    expect(
      screen.getByText('Critical text contrast must pass in both Light and Dark before saving.')
    ).toBeInTheDocument()

    fireEvent.click(screen.getAllByRole('button', { name: 'Reset' })[7])
    fireEvent.click(screen.getByRole('button', { name: 'Save custom theme' }))
    await waitFor(() =>
      expect(screen.getByRole('button', { name: /Deep focus/ })).toHaveAttribute(
        'aria-pressed',
        'true'
      )
    )

    fireEvent.click(screen.getByRole('button', { name: 'Delete custom theme' }))
    await waitFor(() =>
      expect(screen.queryByRole('button', { name: /Deep focus/ })).not.toBeInTheDocument()
    )
  })

  it('applies text, density, reading-spacing, and motion choices from the rendered page', async () => {
    renderPage('en')

    fireEvent.click(screen.getByRole('radio', { name: 'Extra large' }))
    fireEvent.click(screen.getByRole('button', { name: /compact/i }))
    fireEvent.click(screen.getByRole('switch', { name: /increase reading spacing/i }))
    fireEvent.click(screen.getByRole('switch', { name: /reduce motion/i }))

    await waitFor(() => {
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.textScale, 'x-large')
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.density, 'compact')
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.readingSpacing, 'increased')
      expect(document.documentElement).toHaveAttribute(ROOT_ATTRIBUTE.reducedMotion, 'always')
    })

    expect(screen.getByRole('button', { name: /compact/i })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('radio', { name: 'Extra large' })).toBeChecked()
    expect(screen.getByRole('switch', { name: /increase reading spacing/i })).toBeChecked()
    expect(screen.getByRole('switch', { name: /reduce motion/i })).toBeChecked()
  })
})
