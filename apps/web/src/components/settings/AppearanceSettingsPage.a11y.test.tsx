import { render } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, it, vi } from 'vitest'

import enCommon from '../../../messages/en/common.json'
import enSettings from '../../../messages/en/settings.json'
import { resetAppearanceStoreForTests } from '@/design-system/providers/AppearanceSynchronizer'
import { expectNoAxeViolations } from '../../../test/a11y/axe'

import { AppearanceSettingsPage } from './AppearanceSettingsPage'

vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: null }) }))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: vi.fn() }),
}))
vi.mock('@/lib/auth-utils', () => ({ authFetch: vi.fn() }))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => '' }))

describe('AppearanceSettingsPage accessibility', () => {
  beforeEach(() => {
    resetAppearanceStoreForTests()
    localStorage.clear()
  })

  it('has no detectable WCAG 2.2 AA structure or control violations', async () => {
    const { container } = render(
      <NextIntlClientProvider
        locale="en"
        messages={{ settings: enSettings, common: enCommon }}
        timeZone="Europe/Berlin"
      >
        <AppearanceSettingsPage />
      </NextIntlClientProvider>
    )

    await expectNoAxeViolations(container)
  })
})
