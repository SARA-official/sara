import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'

import deSettings from '../../../messages/de/settings.json'
import { IntegrationCallbackBanner } from './IntegrationCallbackBanner'

vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams(window.location.search),
}))

describe('IntegrationCallbackBanner', () => {
  it.each(['google', 'microsoft'])('directs only managers to the %s application for a secret error', provider => {
    window.history.replaceState({}, '', `/settings/integrations?error=${provider}_oauth_failed&error_code=${provider}_oauth_client_secret_invalid`)
    const banner = (canManage: boolean) => (
      <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
        <IntegrationCallbackBanner canManage={canManage} />
      </NextIntlClientProvider>
    )
    const view = render(banner(false))
    expect(view.getByText(/Bitte einen Admin/)).toBeVisible()
    expect(view.queryByRole('link')).toBeNull()
    view.rerender(banner(true))
    expect(view.getByRole('link')).toHaveAttribute('href', `#oauth-${provider}`)
    view.unmount()
  })

  it('restores a rejected secret on a clean URL and clears it after rotation', () => {
    window.history.replaceState({}, '', '/settings/integrations')
    const banner = (expired: boolean) => (
      <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
        <IntegrationCallbackBanner canManage rejectedProviders={expired ? ['microsoft'] : []} />
      </NextIntlClientProvider>
    )
    const view = render(banner(true))
    expect(view.getByRole('alert')).toHaveTextContent(/Microsoft/)
    expect(view.getByRole('link')).toHaveAttribute('href', '#oauth-microsoft')
    view.rerender(banner(false))
    expect(view.queryByRole('alert')).toBeNull()
    view.unmount()
  })

  it('renders the OAuth success message from the German settings catalog', () => {
    window.history.replaceState({}, '', '/settings/integrations?success=google_connected')
    render(
      <NextIntlClientProvider
        locale="de"
        messages={{ settings: deSettings }}
        timeZone="Europe/Berlin"
      >
        <IntegrationCallbackBanner />
      </NextIntlClientProvider>
    )

    expect(screen.getByText('Google-Konto verbunden')).toBeInTheDocument()
    expect(
      screen.getByText('E-Mail und Kalender werden in Kürze synchronisiert.')
    ).toBeInTheDocument()
  })

  it('uses success wording for an unknown provider success code', () => {
    window.history.replaceState({}, '', '/settings/integrations?success=some_new_provider_code')
    render(
      <NextIntlClientProvider
        locale="de"
        messages={{ settings: deSettings }}
        timeZone="Europe/Berlin"
      >
        <IntegrationCallbackBanner />
      </NextIntlClientProvider>
    )

    expect(screen.getByText('Verbindung aktualisiert')).toBeInTheDocument()
    expect(screen.getByText(/some_new_provider_code/)).toBeInTheDocument()
  })

  it('retains the success message after consuming callback parameters and rerendering', () => {
    window.history.replaceState({}, '', '/settings/integrations?success=google_connected#your-accounts')
    const banner = <NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
      <IntegrationCallbackBanner />
    </NextIntlClientProvider>
    const { rerender } = render(banner)
    expect(window.location.search).toBe('')
    expect(window.location.hash).toBe('#your-accounts')
    rerender(<NextIntlClientProvider locale="de" messages={{ settings: deSettings }}>
      <IntegrationCallbackBanner />
    </NextIntlClientProvider>)
    expect(screen.getByRole('status')).toHaveTextContent('Google-Konto verbunden')
  })

})
