import { expect, test } from '@playwright/test'
import authDe from '../messages/de/auth.json'
import authEn from '../messages/en/auth.json'

const AUTH_COPY = { en: authEn.login, de: authDe.login } as const

test('renders the login pilot with locale-aware names and stable selectors', async ({
  context,
  page,
}, testInfo) => {
  const localeMetadata: unknown = testInfo.project.metadata.uiLocale
  if (localeMetadata !== 'en' && localeMetadata !== 'de') {
    throw new Error(`Pilot project has unsupported uiLocale metadata: ${String(localeMetadata)}`)
  }
  const locale: keyof typeof AUTH_COPY = localeMetadata

  const baseURL = testInfo.project.use.baseURL
  if (typeof baseURL !== 'string') throw new Error('Pilot project requires a string baseURL.')

  await context.addCookies([{ name: 'sara_locale', value: locale, url: baseURL }])
  await page.goto('/login')

  const copy = AUTH_COPY[locale]
  await expect(page.locator('html')).toHaveAttribute('lang', locale)
  await expect(page.getByRole('heading', { name: copy.signIn })).toBeVisible()

  const email = page.locator('input[name="email"]')
  const password = page.locator('input[name="password"]')
  const remember = page.locator('input[type="checkbox"]')
  const submit = page.getByTestId('login-submit')
  const forgotPassword = page.locator('a[href="/forgot-password"]')

  await expect(email).toHaveAccessibleName(copy.email)
  await expect(password).toHaveAccessibleName(copy.password)
  await expect(remember).toHaveAccessibleName(copy.rememberMe)
  await expect(submit).toHaveAccessibleName(copy.signIn)
  await expect(forgotPassword).toHaveAccessibleName(copy.forgotPassword)
})
