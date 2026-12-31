import { PREVIEW_LONG_COPY } from '../../src/app/design-system/preview-copy'
import {
  semanticVariablesFromPalette,
  THEME_ROLE_TO_CSS_VARIABLE,
} from '../../src/design-system/themes/theme-css'
import { THEME_PRESETS } from '../../src/design-system/themes/tokens'
import { expect, FIXED_TIME, test } from './fixtures/deterministic'
import { VISUAL_PREVIEW_ROOT } from './matrix'

type AppearanceSmokeMetadata = {
  resolvedTheme: 'light' | 'dark'
  uiLocale: 'en' | 'de'
  viewportName: 'mobile-390x844' | 'desktop-1440x900'
}

type PlatformAppearanceEvidence = {
  customScrollbar: {
    scrollable: boolean
    scrollTop: number
    thumbBackground: string
    thumbRadius: string
    trackBackground: string
    width: string
  }
  fixtureOverrideCount: number
  nativeControl: {
    accentColor: string
    appearance: string
    colorScheme: string
    tokenColor: string
  }
  noScrollbar: {
    pseudoDisplay: string
    scrollable: boolean
    scrollTop: number
    width: string
  }
  reducedMotion: {
    animationDuration: string
    animationName: string
    mediaMatches: boolean
    tokens: string[]
    transitionDuration: string
  }
}

function isThemeAppearanceProject(projectName: string) {
  return projectName.startsWith('visual-theme-appearance-')
}

function appearanceSmokeMetadata(metadata: unknown): AppearanceSmokeMetadata {
  const candidate = metadata as Partial<AppearanceSmokeMetadata>
  if (
    !['light', 'dark'].includes(candidate.resolvedTheme ?? '') ||
    !['en', 'de'].includes(candidate.uiLocale ?? '') ||
    !['mobile-390x844', 'desktop-1440x900'].includes(candidate.viewportName ?? '')
  ) {
    throw new Error('Appearance smoke project metadata is missing or invalid.')
  }
  return candidate as AppearanceSmokeMetadata
}

test('proves shipped reduced motion, native controls, and scrollbar behavior', async ({
  openDesignSystem,
  page,
  visualProject,
}, testInfo) => {
  test.skip(
    isThemeAppearanceProject(testInfo.project.name),
    'Covered by the dedicated theme appearance smoke test in this spec.'
  )
  await openDesignSystem()

  expect(['mobile-390x844', 'desktop-1440x900']).toContain(visualProject.viewportName)
  await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute(
    'data-theme-preference',
    visualProject.themePreference
  )
  await expect(page.locator(VISUAL_PREVIEW_ROOT)).toHaveAttribute('data-resolved-theme', 'light')

  const evidence = await page.evaluate<PlatformAppearanceEvidence>(() => {
    const fixtureStyles = [...document.querySelectorAll('style')].filter((style) => {
      const source = style.textContent ?? ''
      return (
        source.includes('scrollbar-gutter: stable both-edges') &&
        source.includes('scrollbar-color: rgb(126, 120, 111)') &&
        source.includes('caret-color: transparent')
      )
    })
    const fixtureOverrideCount = fixtureStyles.length
    fixtureStyles.forEach((style) => style.remove())

    const previewRoot = document.querySelector<HTMLElement>('main[data-theme-preference]')
    const nativeControl = document.querySelector<HTMLInputElement>(
      'input[name="preview-theme"][value="light"]'
    )
    if (!previewRoot || !nativeControl) {
      throw new Error('The platform-appearance fixtures are missing from the design-system route.')
    }

    const motionProbe = document.createElement('div')
    motionProbe.className = 'animate-in'
    previewRoot.append(motionProbe)
    const motionStyle = getComputedStyle(motionProbe)
    const rootStyle = getComputedStyle(document.documentElement)

    const tokenProbe = document.createElement('span')
    tokenProbe.style.color = 'hsl(var(--sara-color-action-primary))'
    previewRoot.append(tokenProbe)
    const nativeStyle = getComputedStyle(nativeControl)

    const createScrollProbe = (className: string) => {
      const probe = document.createElement('div')
      probe.className = className
      probe.style.cssText = 'block-size:40px;inline-size:80px;overflow:auto;'
      const content = document.createElement('div')
      content.style.cssText = 'block-size:120px;inline-size:160px;'
      probe.append(content)
      previewRoot.append(probe)
      probe.scrollTop = 24
      return probe
    }

    const customScrollbar = createScrollProbe('custom-scrollbar')
    const customScrollbarStyle = getComputedStyle(customScrollbar, '::-webkit-scrollbar')
    const customTrackStyle = getComputedStyle(customScrollbar, '::-webkit-scrollbar-track')
    const customThumbStyle = getComputedStyle(customScrollbar, '::-webkit-scrollbar-thumb')
    const noScrollbar = createScrollProbe('no-scrollbar')
    const noScrollbarStyle = getComputedStyle(noScrollbar)
    const noScrollbarPseudoStyle = getComputedStyle(noScrollbar, '::-webkit-scrollbar')

    const result: PlatformAppearanceEvidence = {
      customScrollbar: {
        scrollable: customScrollbar.scrollHeight > customScrollbar.clientHeight,
        scrollTop: customScrollbar.scrollTop,
        thumbBackground: customThumbStyle.backgroundColor,
        thumbRadius: customThumbStyle.borderRadius,
        trackBackground: customTrackStyle.backgroundColor,
        width: customScrollbarStyle.width,
      },
      fixtureOverrideCount,
      nativeControl: {
        accentColor: nativeStyle.accentColor,
        appearance: nativeStyle.appearance,
        colorScheme: nativeStyle.colorScheme,
        tokenColor: getComputedStyle(tokenProbe).color,
      },
      noScrollbar: {
        pseudoDisplay: noScrollbarPseudoStyle.display,
        scrollable: noScrollbar.scrollHeight > noScrollbar.clientHeight,
        scrollTop: noScrollbar.scrollTop,
        width: noScrollbarStyle.scrollbarWidth,
      },
      reducedMotion: {
        animationDuration: motionStyle.animationDuration,
        animationName: motionStyle.animationName,
        mediaMatches: matchMedia('(prefers-reduced-motion: reduce)').matches,
        tokens: [
          '--sara-motion-fast',
          '--sara-motion-enter',
          '--sara-motion-panel',
          '--sara-motion-spinner',
        ].map((token) => rootStyle.getPropertyValue(token).trim()),
        transitionDuration: motionStyle.transitionDuration,
      },
    }

    motionProbe.remove()
    tokenProbe.remove()
    customScrollbar.remove()
    noScrollbar.remove()
    return result
  })

  expect(evidence.fixtureOverrideCount).toBe(1)
  expect(evidence.reducedMotion).toEqual({
    animationDuration: '0s',
    animationName: 'none',
    mediaMatches: true,
    tokens: ['0ms', '0ms', '0ms', '0ms'],
    transitionDuration: '0s',
  })
  expect(evidence.nativeControl.appearance).toBe('auto')
  expect(evidence.nativeControl.colorScheme).toBe('light')
  expect(evidence.nativeControl.accentColor).toBe(evidence.nativeControl.tokenColor)
  expect(evidence.nativeControl.accentColor).not.toBe('auto')
  expect(evidence.customScrollbar).toEqual({
    scrollable: true,
    scrollTop: 24,
    thumbBackground: 'rgb(209, 213, 219)',
    thumbRadius: '2px',
    trackBackground: 'rgba(0, 0, 0, 0)',
    width: '4px',
  })
  expect(evidence.noScrollbar).toEqual({
    pseudoDisplay: 'none',
    scrollable: true,
    scrollTop: 24,
    width: 'none',
  })

  await testInfo.attach('platform-appearance.json', {
    body: Buffer.from(JSON.stringify({ ...evidence, project: visualProject }, null, 2)),
    contentType: 'application/json',
  })
})

test('applies every built-in preset through the shipped bootstrap contract', async ({
  baseURL,
  context,
  page,
}, testInfo) => {
  test.skip(
    !isThemeAppearanceProject(testInfo.project.name),
    'Runs only in the dedicated light and dark theme appearance projects.'
  )

  if (!baseURL) throw new Error('PLAYWRIGHT_BASE_URL did not reach the visual fixture.')
  const base = new URL(baseURL)
  const metadata = appearanceSmokeMetadata(testInfo.project.metadata)
  const unexpectedRequests: string[] = []

  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (
      (url.origin === base.origin && !url.pathname.startsWith('/api/')) ||
      ['about:', 'blob:', 'data:'].includes(url.protocol)
    ) {
      await route.continue()
      return
    }
    unexpectedRequests.push(`${route.request().method()} ${url.href}`)
    await route.abort('blockedbyclient')
  })
  await page.clock.setFixedTime(new Date(FIXED_TIME))
  await context.addCookies([
    {
      name: 'sara_locale',
      value: metadata.uiLocale,
      domain: base.hostname,
      path: '/',
      sameSite: 'Lax',
      secure: base.protocol === 'https:',
    },
  ])

  for (const preset of THEME_PRESETS) {
    const appearance = {
      v: 1,
      p: preset.id,
      m: metadata.resolvedTheme,
      d: 'comfortable',
      c: 'normal',
      t: 'normal',
      r: 'normal',
      x: 'system',
      u: null,
    } as const
    await context.addCookies([
      {
        name: 'SARA_APPEARANCE',
        value: encodeURIComponent(JSON.stringify(appearance)),
        domain: base.hostname,
        path: '/',
        sameSite: 'Lax',
        secure: base.protocol === 'https:',
      },
    ])
    await page.goto('/design-system', { waitUntil: 'domcontentloaded' })

    const root = page.locator('html')
    await expect(root).toHaveAttribute('data-theme-preset', preset.id)
    await expect(root).toHaveAttribute('data-density', 'comfortable')
    await expect(root).toHaveAttribute('data-text-scale', 'normal')
    await expect(root).toHaveAttribute('data-reading-spacing', 'normal')
    await expect(root).toHaveAttribute('data-reduced-motion', 'system')
    await expect(root).toHaveAttribute('lang', metadata.uiLocale)
    if (metadata.resolvedTheme === 'dark') await expect(root).toHaveClass(/(?:^|\s)dark(?:\s|$)/)
    else await expect(root).not.toHaveClass(/(?:^|\s)dark(?:\s|$)/)

    const expectedVariables = semanticVariablesFromPalette(preset[metadata.resolvedTheme])
    const actualVariables = await root.evaluate((element, variables) => {
      const style = getComputedStyle(element)
      return Object.fromEntries(variables.map((name) => [name, style.getPropertyValue(name).trim()]))
    }, Object.values(THEME_ROLE_TO_CSS_VARIABLE))
    expect(actualVariables).toEqual(expectedVariables)
  }

  expect(await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(
    metadata.viewportName === 'mobile-390x844'
      ? { width: 390, height: 844 }
      : { width: 1440, height: 900 }
  )
  expect(await page.evaluate(() => matchMedia('(max-width: 600px)').matches)).toBe(
    metadata.viewportName === 'mobile-390x844'
  )

  const preview = page.locator('main[data-locale]')
  if (metadata.uiLocale === 'de') {
    await page.locator('input[name="preview-locale"][value="de"]').click()
    await expect(preview).toHaveAttribute('lang', 'de')
    await expect(
      preview.getByRole('heading', { level: 1, name: 'SARA Designsystem', exact: true })
    ).toHaveText('SARA Designsystem')
  } else {
    await expect(preview).toHaveAttribute('lang', 'en')
    await expect(
      preview.getByRole('heading', { level: 1, name: 'SARA design system', exact: true })
    ).toHaveText('SARA design system')
  }

  await page.locator('input[name="preview-density"][value="compact"]').click()
  await expect(preview).toHaveAttribute('data-density', 'compact')

  const requiredTargets = await preview
    .locator('input[type="radio"]:not(:disabled)')
    .evaluateAll((inputs) =>
      inputs.map((input) => {
        const target = input.closest('label')
        if (!target) throw new Error('A preview radio is missing its interactive label target.')
        const bounds = target.getBoundingClientRect()
        return {
          height: bounds.height,
          name: input.getAttribute('name'),
          value: input.getAttribute('value'),
          width: bounds.width,
        }
      })
    )
  expect(requiredTargets.length).toBeGreaterThan(0)
  for (const target of requiredTargets) {
    expect(target.width, `${target.name}=${target.value} target width`).toBeGreaterThanOrEqual(44)
    expect(target.height, `${target.name}=${target.value} target height`).toBeGreaterThanOrEqual(44)
  }

  const textScaleEvidence: Array<{
    documentClientWidth: number
    documentScrollWidth: number
    fontSize: number
    lineHeight: number
    mode: 'normal' | 'large' | 'x-large'
    previewClientWidth: number
    previewScrollWidth: number
  }> = []
  for (const [mode, factor] of [
    ['normal', 1],
    ['large', 1.125],
    ['x-large', 1.25],
  ] as const) {
    await page.locator(`input[name="preview-text-scale"][value="${mode}"]`).click()
    await expect(preview).toHaveAttribute('data-text-scale', mode)
    const layout = await preview.locator(':scope > header h1').evaluate((heading) => {
      const documentRoot = document.documentElement
      const previewRoot = heading.closest<HTMLElement>('main[data-locale]')
      if (!previewRoot) throw new Error('The heading is outside the design-system preview root.')
      const style = getComputedStyle(heading)
      return {
        documentClientWidth: documentRoot.clientWidth,
        documentScrollWidth: Math.max(documentRoot.scrollWidth, document.body?.scrollWidth ?? 0),
        fontSize: Number.parseFloat(style.fontSize),
        lineHeight: Number.parseFloat(style.lineHeight),
        previewClientWidth: previewRoot.clientWidth,
        previewScrollWidth: previewRoot.scrollWidth,
      }
    })
    expect(layout.fontSize).toBeCloseTo(34 * factor, 3)
    expect(layout.lineHeight).toBeCloseTo(42 * factor, 3)
    expect(layout.documentScrollWidth).toBeLessThanOrEqual(layout.documentClientWidth)
    expect(layout.previewScrollWidth).toBeLessThanOrEqual(layout.previewClientWidth)
    textScaleEvidence.push({ mode, ...layout })
  }

  await page.locator('input[name="preview-long-text"][value="on"]').click()
  await expect(preview).toHaveAttribute('data-long-text', 'on')
  await expect(preview).toHaveAttribute('lang', metadata.uiLocale)
  const longCopy = PREVIEW_LONG_COPY[metadata.uiLocale]
  const longHeading = preview.getByRole('heading', {
    level: 1,
    name: longCopy.pageTitle,
    exact: true,
  })
  const longDescription = preview.getByText(longCopy.pageDescription, { exact: true })
  await expect(longHeading).toBeVisible()
  await expect(longDescription).toBeVisible()

  const normalSpacing = await longDescription.evaluate((description) => {
    const bounds = description.getBoundingClientRect()
    return {
      height: bounds.height,
      lineHeight: Number.parseFloat(getComputedStyle(description).lineHeight),
    }
  })
  await page.locator('input[name="preview-reading-spacing"][value="increased"]').click()
  await expect(preview).toHaveAttribute('data-reading-spacing', 'increased')
  const increasedSpacing = await longDescription.evaluate((description) => {
    const previewRoot = description.closest<HTMLElement>('main[data-locale]')
    if (!previewRoot) throw new Error('The long copy is outside the design-system preview root.')
    const bounds = description.getBoundingClientRect()
    const parentBounds = description.parentElement?.getBoundingClientRect()
    const style = getComputedStyle(description)
    const rootStyle = getComputedStyle(previewRoot)
    return {
      height: bounds.height,
      letterSpacingToken: rootStyle.getPropertyValue('--sara-reading-letter-spacing').trim(),
      lineHeight: Number.parseFloat(style.lineHeight),
      parentWidth: parentBounds?.width ?? 0,
      previewClientWidth: previewRoot.clientWidth,
      previewScrollWidth: previewRoot.scrollWidth,
      width: bounds.width,
      wordSpacingToken: rootStyle.getPropertyValue('--sara-reading-word-spacing').trim(),
    }
  })
  expect(increasedSpacing.lineHeight / normalSpacing.lineHeight).toBeCloseTo(1.5, 3)
  expect(increasedSpacing.height).toBeGreaterThan(normalSpacing.height)
  expect(increasedSpacing.letterSpacingToken).toBe('0.12em')
  expect(increasedSpacing.wordSpacingToken).toBe('0.16em')
  expect(increasedSpacing.width).toBeLessThanOrEqual(increasedSpacing.parentWidth)
  expect(increasedSpacing.previewScrollWidth).toBeLessThanOrEqual(
    increasedSpacing.previewClientWidth
  )
  await context.addCookies([
    {
      name: 'SARA_APPEARANCE',
      value: encodeURIComponent(
        JSON.stringify({
          v: 1,
          p: THEME_PRESETS[0].id,
          m: metadata.resolvedTheme,
          d: 'compact',
          c: 'normal',
          t: 'x-large',
          r: 'increased',
          x: 'always',
          u: null,
        })
      ),
      domain: base.hostname,
      path: '/',
      sameSite: 'Lax',
      secure: base.protocol === 'https:',
    },
  ])
  await page.goto('/design-system', { waitUntil: 'domcontentloaded' })

  const root = page.locator('html')
  await expect(root).toHaveAttribute('data-density', 'compact')
  await expect(root).toHaveAttribute('data-text-scale', 'x-large')
  await expect(root).toHaveAttribute('data-reading-spacing', 'increased')
  await expect(root).toHaveAttribute('data-reduced-motion', 'always')
  expect(
    await root.evaluate((element) => {
      const style = getComputedStyle(element)
      return {
        density: style.getPropertyValue('--sara-density-factor').trim(),
        hitTarget: style.getPropertyValue('--sara-density-hit-target').trim(),
        letterSpacing: style.getPropertyValue('--sara-reading-letter-spacing').trim(),
        lineHeight: style.getPropertyValue('--sara-reading-line-height-factor').trim(),
        motion: style.getPropertyValue('--sara-motion-panel').trim(),
        textScale: style.getPropertyValue('--sara-text-scale-factor').trim(),
        wordSpacing: style.getPropertyValue('--sara-reading-word-spacing').trim(),
      }
    })
  ).toEqual({
    density: '0.875',
    hitTarget: '44px',
    letterSpacing: '0.12em',
    lineHeight: '1.5',
    motion: '0ms',
    textScale: '1.25',
    wordSpacing: '0.16em',
  })
  await testInfo.attach('appearance-accessibility-reflow.json', {
    body: Buffer.from(
      JSON.stringify(
        {
          increasedSpacing,
          locale: metadata.uiLocale,
          longCopy: {
            description: longCopy.pageDescription,
            heading: longCopy.pageTitle,
          },
          normalSpacing,
          project: testInfo.project.name,
          requiredTargets,
          textScaleEvidence,
        },
        null,
        2
      )
    ),
    contentType: 'application/json',
  })
  expect(unexpectedRequests, 'The smoke route must use local synthetic data only.').toEqual([])
})
