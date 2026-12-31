import { writeFile } from 'node:fs/promises'

import { expect, test, type Page, type TestInfo } from '@playwright/test'

type AppearanceMetrics = {
  densityOption: { height: number; paddingBlock: string }
  densityOptionsGap: string
  densityPanelHeight: number
  documentHeight: number
  fontSizeHistogram: Record<string, number>
  mainHeight: number
  pageDescription: {
    fontSize: string
    letterSpacing: string
    lineHeight: string
    marginBlockStart: string
    wordSpacing: string
  }
  readingDescription: {
    fontSize: string
    letterSpacing: string
    lineHeight: string
    marginBlockStart: string
    wordSpacing: string
  }
  root: {
    density: string | null
    motionDuration: string
    readingSpacing: string | null
    reducedMotion: string | null
    textScale: string | null
  }
  themeOption: { height: number; transitionDuration: string }
  titleFontSize: string
}

type AppearanceEvidence = {
  comfortable: AppearanceMetrics
  compact: AppearanceMetrics
  normal: AppearanceMetrics
  readingIncreased: AppearanceMetrics
  readingNormal: AppearanceMetrics
  reducedMotion: AppearanceMetrics
  viewport: { height: number; width: number }
  xLarge: AppearanceMetrics
}

const VIEWPORTS = [
  { name: 'mobile-390x844', width: 390, height: 844 },
  { name: 'desktop-1440x900', width: 1440, height: 900 },
] as const

const FAKE_USER = {
  id: '00000000-0000-4000-8000-000000000208',
  aud: 'authenticated',
  role: 'authenticated',
  email: 'appearance-harness@example.invalid',
  email_confirmed_at: '2026-08-15T00:00:00.000Z',
  phone: '',
  app_metadata: { provider: 'email', providers: ['email'] },
  user_metadata: { tenant_id: 'appearance-harness-tenant' },
  identities: [],
  created_at: '2026-08-15T00:00:00.000Z',
  updated_at: '2026-08-15T00:00:00.000Z',
}

function fakeSession() {
  const encode = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url')
  const expiresAt = Math.floor(Date.now() / 1000) + 3600
  const accessToken = `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
    aud: 'authenticated',
    exp: expiresAt,
    role: 'authenticated',
    sub: FAKE_USER.id,
  })}.appearance-harness`
  return {
    access_token: accessToken,
    token_type: 'bearer',
    expires_in: 3600,
    expires_at: expiresAt,
    refresh_token: 'appearance-harness-refresh-token',
    user: FAKE_USER,
  }
}

async function installIsolatedAuth(page: Page) {
  await page.route('**/supabase/auth/v1/**', async (route) => {
    const request = route.request()
    const pathname = new URL(request.url()).pathname
    if (pathname.endsWith('/user')) {
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(FAKE_USER),
      })
      return
    }
    if (pathname.endsWith('/logout')) {
      await route.fulfill({ status: 204, body: '' })
      return
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(fakeSession()),
    })
  })
}

async function openAuthenticatedAppearance(page: Page, baseURL: string) {
  await page.context().addCookies([{ name: 'sara_locale', value: 'en', url: baseURL }])
  await page.goto('/login', { waitUntil: 'networkidle' })
  const email = page.locator('input[name="email"]')
  const password = page.locator('input[name="password"]')
  await email.fill(FAKE_USER.email)
  await password.fill('appearance-harness-password')
  await expect(email).toHaveValue(FAKE_USER.email)
  await expect(password).toHaveValue('appearance-harness-password')
  await page.getByTestId('login-submit').click()
  await page.waitForURL((url) => !url.pathname.startsWith('/login'))
  await page.goto('/settings/appearance', { waitUntil: 'domcontentloaded' })
  await expect(page.getByTestId('appearance-title')).toHaveText('Appearance')
}

async function measure(page: Page): Promise<AppearanceMetrics> {
  return page.evaluate(() => {
    const required = (testId: string) => {
      const element = document.querySelector<HTMLElement>(`[data-testid="${testId}"]`)
      if (!element) throw new Error(`Missing appearance measurement target: ${testId}`)
      return element
    }
    const textMetrics = (element: HTMLElement) => {
      const style = getComputedStyle(element)
      return {
        fontSize: style.fontSize,
        letterSpacing: style.letterSpacing,
        lineHeight: style.lineHeight,
        marginBlockStart: style.marginBlockStart,
        wordSpacing: style.wordSpacing,
      }
    }

    const main = document.querySelector<HTMLElement>('main')
    if (!main) throw new Error('Appearance page main element is missing.')
    const rootStyle = getComputedStyle(document.documentElement)
    const densityOption = required('appearance-density-option-comfortable')
    const densityOptionStyle = getComputedStyle(densityOption)
    const themeOption = required('appearance-theme-option-light')
    const themeOptionStyle = getComputedStyle(themeOption)
    const fontSizeHistogram: Record<string, number> = {}

    for (const element of main.querySelectorAll<HTMLElement>('*')) {
      if (element.children.length > 0 || !element.textContent?.trim()) continue
      const fontSize = getComputedStyle(element).fontSize
      fontSizeHistogram[fontSize] = (fontSizeHistogram[fontSize] ?? 0) + 1
    }

    return {
      densityOption: {
        height: densityOption.getBoundingClientRect().height,
        paddingBlock: `${densityOptionStyle.paddingBlockStart} ${densityOptionStyle.paddingBlockEnd}`,
      },
      densityOptionsGap: getComputedStyle(required('appearance-density-options')).gap,
      densityPanelHeight: required('appearance-density-panel').getBoundingClientRect().height,
      documentHeight: document.documentElement.scrollHeight,
      fontSizeHistogram,
      mainHeight: main.getBoundingClientRect().height,
      pageDescription: textMetrics(required('appearance-description')),
      readingDescription: textMetrics(required('appearance-reading-spacing-description')),
      root: {
        density: document.documentElement.getAttribute('data-density'),
        motionDuration: rootStyle.getPropertyValue('--sara-motion-fast').trim(),
        readingSpacing: document.documentElement.getAttribute('data-reading-spacing'),
        reducedMotion: document.documentElement.getAttribute('data-reduced-motion'),
        textScale: document.documentElement.getAttribute('data-text-scale'),
      },
      themeOption: {
        height: themeOption.getBoundingClientRect().height,
        transitionDuration: themeOptionStyle.transitionDuration,
      },
      titleFontSize: getComputedStyle(required('appearance-title')).fontSize,
    }
  })
}

async function attachScreenshot(page: Page, testInfo: TestInfo, name: string) {
  await page.evaluate(() => {
    window.scrollTo({ left: 0, top: 0, behavior: 'instant' })
    for (const element of document.querySelectorAll<HTMLElement>('*')) {
      if (element.scrollTop !== 0) element.scrollTop = 0
      if (element.scrollLeft !== 0) element.scrollLeft = 0
    }
  })
  const path = testInfo.outputPath(name)
  await page.screenshot({ path, fullPage: true })
  await testInfo.attach(name, { path, contentType: 'image/png' })
}

for (const viewport of VIEWPORTS) {
  test(`appearance controls visibly affect their own page at ${viewport.name}`, async ({
    baseURL,
    page,
  }, testInfo) => {
    if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL is required.')
    await page.setViewportSize(viewport)

    const preferenceStore = {
      theme: 'system',
      density: 'comfortable',
      additional_preferences: {
        appearance: {
          contrastMode: 'normal',
          readingSpacing: 'normal',
          reducedMotion: 'system',
          textScale: 'normal',
        },
      },
    }
    await installIsolatedAuth(page)
    await page.route('**/api/**', async (route) => {
      const request = route.request()
      const pathname = new URL(request.url()).pathname
      if (pathname === '/api/user/preferences') {
        if (request.method() === 'PATCH') {
          const patch = request.postDataJSON() as Partial<typeof preferenceStore>
          Object.assign(preferenceStore, patch)
        }
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ data: preferenceStore }),
        })
        return
      }

      const payload = (() => {
        if (pathname === '/api/tenants') {
          return [{ id: 'appearance-harness-tenant', name: 'Appearance harness' }]
        }
        if (pathname === '/api/me') {
          return { current_tenant: { id: 'appearance-harness-tenant' } }
        }
        if (pathname === '/api/tenant/current') {
          return { id: 'appearance-harness-tenant', role: 'member' }
        }
        if (pathname === '/api/hats') return []
        if (pathname === '/api/user/profile') {
          return { data: { first_name: 'Appearance', last_name: 'Harness' } }
        }
        if (pathname === '/api/settings/modules') {
          return { version: 'v1', modules: {}, order: [], catalog: [] }
        }
        if (pathname === '/api/user/notifications/summary') {
          return { unread_count: 0, active_issue_count: 0, toast_pending_count: 0 }
        }
        if (pathname === '/api/user/notifications') {
          return { notifications: [], next_cursor: null }
        }
        return null
      })()

      if (payload === null || request.method() !== 'GET') {
        await route.fulfill({
          status: 501,
          contentType: 'application/json',
          body: JSON.stringify({
            error: `Unexpected isolated harness request: ${request.method()} ${pathname}`,
          }),
        })
        return
      }

      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: JSON.stringify(payload),
      })
    })

    await openAuthenticatedAppearance(page, baseURL)
    await expect(page.locator('html')).toHaveAttribute('data-text-scale', 'normal')
    await expect(page.getByRole('heading', { level: 2 })).toHaveText([
      'Theme',
      'Interface density',
      'Text and motion',
      'Saved with your account',
    ])
    const textAndMotionGroup = page.getByRole('group', { name: 'Text and motion' })
    expect(
      await textAndMotionGroup.evaluate((element) =>
        getComputedStyle(element).getPropertyValue('border-block-start-width')
      )
    ).toBe('0px')
    const normal = await measure(page)
    await attachScreenshot(page, testInfo, `${viewport.name}-normal.png`)

    await page.getByRole('radio', { name: 'Extra large' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-text-scale', 'x-large')
    const xLarge = await measure(page)
    expect(xLarge.fontSizeHistogram).not.toEqual(normal.fontSizeHistogram)
    expect(parseFloat(xLarge.titleFontSize)).toBeGreaterThan(parseFloat(normal.titleFontSize))
    expect(parseFloat(xLarge.pageDescription.fontSize)).toBeGreaterThan(
      parseFloat(normal.pageDescription.fontSize)
    )
    expect(parseFloat(xLarge.readingDescription.fontSize)).toBeGreaterThan(
      parseFloat(normal.readingDescription.fontSize)
    )

    await page.getByRole('radio', { name: 'Normal' }).click()
    await expect(page.locator('html')).toHaveAttribute('data-text-scale', 'normal')
    const comfortable = await measure(page)
    await page.getByRole('button', { name: /compact/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact')
    const compact = await measure(page)
    expect(parseFloat(compact.densityOptionsGap)).toBeLessThan(
      parseFloat(comfortable.densityOptionsGap)
    )
    expect(compact.densityOption.height).toBeLessThan(comfortable.densityOption.height)
    expect(compact.densityPanelHeight).toBeLessThan(comfortable.densityPanelHeight)

    await page.getByRole('button', { name: /comfortable/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-density', 'comfortable')
    const readingNormal = await measure(page)
    await page.getByRole('switch', { name: /increase reading spacing/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-reading-spacing', 'increased')
    const readingIncreased = await measure(page)
    expect(parseFloat(readingIncreased.pageDescription.lineHeight)).toBeGreaterThan(
      parseFloat(readingNormal.pageDescription.lineHeight)
    )
    expect(parseFloat(readingIncreased.pageDescription.marginBlockStart)).toBeGreaterThan(
      parseFloat(readingNormal.pageDescription.marginBlockStart)
    )
    expect(readingIncreased.readingDescription.letterSpacing).not.toBe(
      readingNormal.readingDescription.letterSpacing
    )
    expect(readingIncreased.readingDescription.wordSpacing).not.toBe(
      readingNormal.readingDescription.wordSpacing
    )

    await page.getByRole('switch', { name: /reduce motion/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-reduced-motion', 'always')
    const reducedMotion = await measure(page)
    expect(readingIncreased.root.motionDuration).not.toBe('0ms')
    expect(reducedMotion.root.motionDuration).toMatch(/^0(?:s|ms)$/)
    expect(reducedMotion.themeOption.transitionDuration).not.toBe(
      readingIncreased.themeOption.transitionDuration
    )
    expect(reducedMotion.themeOption.transitionDuration).toMatch(/^(0s)(, 0s)?$/)

    await page.getByRole('radio', { name: 'Extra large' }).click()
    await page.getByRole('button', { name: /compact/i }).click()
    await expect(page.locator('html')).toHaveAttribute('data-text-scale', 'x-large')
    await expect(page.locator('html')).toHaveAttribute('data-density', 'compact')
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= document.documentElement.clientWidth
      )
    ).toBe(true)
    await attachScreenshot(page, testInfo, `${viewport.name}-adapted.png`)

    const evidence: AppearanceEvidence = {
      comfortable,
      compact,
      normal,
      readingIncreased,
      readingNormal,
      reducedMotion,
      viewport,
      xLarge,
    }
    const metricsName = `${viewport.name}-appearance-metrics.json`
    const metricsPath = testInfo.outputPath(metricsName)
    await writeFile(metricsPath, JSON.stringify(evidence, null, 2))
    await testInfo.attach(metricsName, { path: metricsPath, contentType: 'application/json' })
  })
}
