import { readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'

import { expect, test } from '@playwright/test'

import {
  CHAT_BASELINE_DIRECTORY,
  CHAT_VISUAL_ROUTE,
  CHAT_VISUAL_STATES,
  EXTENDED_BASELINE_COUNT,
  EXTENDED_VIEWPORTS,
  LAYOUT_SECTION_NAMES,
  NAVIGATION_PREVIEW_NAMES,
  SPLIT_MOBILE_SHEET_BASELINE,
  SPLIT_MOBILE_SHEET_BASELINE_COUNT,
  STANDARD_BASELINE_COUNT,
  STANDARD_CONTEXT_COUNT,
  STANDARD_VIEWPORTS,
  START_BASELINE_DIRECTORY,
  START_VISUAL_ROUTE,
  START_VISUAL_STATES,
  TASKS_BASELINE_DIRECTORY,
  TASKS_VISUAL_ROUTE,
  TASKS_VISUAL_STATES,
  TOTAL_BASELINE_COUNT,
  VISUAL_ROUTE,
  VISUAL_ROUTE_NAMESPACES,
  VISUAL_ROUTE_PATHS,
  VISUAL_LOCALES,
  VISUAL_STATES,
  visualBaselineName,
  visualRouteNamespaceOf,
  type VisualLocale,
  type VisualViewportName,
} from '../matrix'
import {
  VISUAL_READINESS_ADVANCE_MS,
  VISUAL_READINESS_MAX_ADVANCE_MS,
  VISUAL_READINESS_MAX_CALLS_PER_TEST,
} from '../helpers/readiness'
import {
  VISUAL_CAPTURE_MAX_HEIGHT,
  VISUAL_CAPTURE_MAX_INLINE_DRIFT,
  VISUAL_CAPTURE_MAX_TAIL,
  VISUAL_CAPTURE_MIN_PAINTED_COVERAGE,
} from '../helpers/capture'

const deterministicFixtureSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/fixtures/deterministic.ts'),
  'utf8'
)
const visualConfigSource = readFileSync(
  resolve(process.cwd(), 'playwright.visual.config.ts'),
  'utf8'
)
const visualSpecSource = readFileSync(resolve(process.cwd(), 'tests/visual/visual.spec.ts'), 'utf8')
const splitSpecSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/split-mobile-sheet.spec.ts'),
  'utf8'
)
const navigationSheetSpecSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/navigation-mobile-sheet.spec.ts'),
  'utf8'
)
const platformAppearanceSpecSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/platform-appearance.spec.ts'),
  'utf8'
)
const committedBaselineNames = readdirSync(resolve(process.cwd(), 'tests/visual/baselines')).filter(
  (name) => name.endsWith('.png')
)
const chatVisualConfigSource = readFileSync(
  resolve(process.cwd(), 'playwright.chat-visual.config.ts'),
  'utf8'
)
const committedChatBaselineNames = readdirSync(resolve(process.cwd(), CHAT_BASELINE_DIRECTORY))
  .filter((name) => name.endsWith('.png'))
  .sort()
const startVisualConfigSource = readFileSync(
  resolve(process.cwd(), 'playwright.start-visual.config.ts'),
  'utf8'
)
const committedStartBaselineNames = readdirSync(resolve(process.cwd(), START_BASELINE_DIRECTORY))
  .filter((name) => name.endsWith('.png'))
  .sort()
const tasksVisualConfigSource = readFileSync(
  resolve(process.cwd(), 'playwright.tasks-visual.config.ts'),
  'utf8'
)
const committedTasksBaselineNames = readdirSync(resolve(process.cwd(), TASKS_BASELINE_DIRECTORY))
  .filter((name) => name.endsWith('.png'))
  .sort()
const measureSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/helpers/measure.ts'),
  'utf8'
)
const readinessSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/helpers/readiness.ts'),
  'utf8'
)
const accessibilitySource = readFileSync(
  resolve(process.cwd(), 'tests/visual/accessibility.spec.ts'),
  'utf8'
)
const captureSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/helpers/capture.ts'),
  'utf8'
)

test('pins the standard and gate-only visual matrices', () => {
  expect(STANDARD_CONTEXT_COUNT).toBe(8)
  expect(STANDARD_BASELINE_COUNT).toBe(24)
  expect(EXTENDED_BASELINE_COUNT).toBe(36)
  expect(SPLIT_MOBILE_SHEET_BASELINE_COUNT).toBe(1)
  expect(TOTAL_BASELINE_COUNT).toBe(61)
  expect(Object.keys(STANDARD_VIEWPORTS)).toEqual(['mobile-390x844', 'desktop-1440x900'])
  expect(Object.keys(EXTENDED_VIEWPORTS)).toEqual([
    'tablet-768x1024',
    'desktop-1024x768',
    'wide-1728x1117',
  ])
  expect(VISUAL_STATES).toEqual([
    'comfortable',
    'compact',
    'contrast-high',
    'text-scale-x-large',
    'reading-spacing-increased',
    'long-text',
  ])
  expect(LAYOUT_SECTION_NAMES).toEqual([
    'AppFrame',
    'DocumentLayout',
    'WorkspaceLayout',
    'SplitLayout',
    'CanvasLayout',
  ])
  expect(NAVIGATION_PREVIEW_NAMES).toEqual([
    'GlobalNavigation',
    'TopHeader',
    'MobileNavigation',
    'MobileDrawer',
  ])
})

test('matches the accepted immutable 61-image inventory and keeps Navigation MobileDrawer non-capturing', () => {
  expect(committedBaselineNames).toHaveLength(TOTAL_BASELINE_COUNT)
  expect(committedBaselineNames).toContain(SPLIT_MOBILE_SHEET_BASELINE)
  expect(committedBaselineNames).not.toContain(
    'design-system--en--light--mobile-390x844--navigation-mobile-sheet.png'
  )
  expect(visualConfigSource).toContain(
    "name: 'visual-integrated-navigation-sheet-en-light-mobile-390x844'"
  )
  expect(visualConfigSource).not.toContain(
    "name: 'visual-navigation-sheet-en-light-mobile-390x844'"
  )
  expect(navigationSheetSpecSource).not.toContain('toHaveScreenshot')
})

test('runs platform appearance proof only in the standard Light and System matrix', () => {
  expect(visualConfigSource).toContain('...(EXTENDED ? [] : [PLATFORM_APPEARANCE_TESTS])')
  expect(platformAppearanceSpecSource).toContain("['mobile-390x844', 'desktop-1440x900']")
  expect(platformAppearanceSpecSource).toContain('scrollbar-gutter: stable both-edges')
  expect(platformAppearanceSpecSource).toContain('fixtureStyles.forEach((style) => style.remove())')
  expect(platformAppearanceSpecSource).toContain("createScrollProbe('custom-scrollbar')")
  expect(platformAppearanceSpecSource).toContain("createScrollProbe('no-scrollbar')")
  expect(platformAppearanceSpecSource).toContain("matchMedia('(prefers-reduced-motion: reduce)')")
  expect(platformAppearanceSpecSource).toContain('input[name="preview-theme"][value="light"]')
})

test('uses the exact locale-independent baseline name and never names dark or system', () => {
  const filename = visualBaselineName('de', 'mobile-390x844', 'compact')
  const [, locale, theme, viewport, stateWithExtension] = filename.split('--')
  expect(filename).toBe('design-system--de--light--mobile-390x844--compact.png')
  expect({ locale, theme, viewport, stateWithExtension }).toEqual({
    locale: 'de',
    theme: 'light',
    viewport: 'mobile-390x844',
    stateWithExtension: 'compact.png',
  })
  expect(theme).not.toBe('dark')
  expect(theme).not.toBe('system')
  expect(SPLIT_MOBILE_SHEET_BASELINE).toBe(
    'design-system--en--light--mobile-390x844--split-mobile-sheet.png'
  )
  expect(SPLIT_MOBILE_SHEET_BASELINE).not.toContain('--dark--')
  expect(SPLIT_MOBILE_SHEET_BASELINE).not.toContain('--system--')
})

test('keeps every committed image in the design-system namespace while chat names stay reachable', () => {
  expect([...VISUAL_ROUTE_NAMESPACES]).toEqual(['design-system', 'chat', 'start', 'tasks'])
  expect(VISUAL_ROUTE).toBe('design-system')
  expect(CHAT_VISUAL_ROUTE).toBe('chat')
  expect(VISUAL_ROUTE_PATHS[CHAT_VISUAL_ROUTE]).toBe('/chat')
  expect(START_VISUAL_ROUTE).toBe('start')
  expect(VISUAL_ROUTE_PATHS[START_VISUAL_ROUTE]).toBe('/')
  expect(TASKS_VISUAL_ROUTE).toBe('tasks')
  expect(VISUAL_ROUTE_PATHS[TASKS_VISUAL_ROUTE]).toBe('/tasks')

  // The accepted inventory is entirely design-system. A chat baseline can only ever be added
  // to the chat namespace, so no committed image can be renamed or invalidated by one.
  expect(
    committedBaselineNames
      .map((name) => visualRouteNamespaceOf(name))
      .filter((namespace) => namespace !== VISUAL_ROUTE)
  ).toEqual([])
  expect(visualBaselineName('en', 'desktop-1440x900', 'comfortable', CHAT_VISUAL_ROUTE)).toBe(
    'chat--en--light--desktop-1440x900--comfortable.png'
  )
  expect(committedBaselineNames).not.toContain(
    visualBaselineName('en', 'desktop-1440x900', 'comfortable', CHAT_VISUAL_ROUTE)
  )
  // The catalogue spec names its namespace explicitly rather than leaning on the default.
  expect(visualSpecSource).toContain('const CAPTURED_ROUTE = VISUAL_ROUTE')
})

test('captures the chat namespace into its own directory, leaving the accepted inventory alone', () => {
  // The chat images live one level down, so the accepted inventory's own flat listing — which the
  // count above reads — cannot change when a chat baseline is added, renamed, or removed.
  expect(CHAT_BASELINE_DIRECTORY).toBe('tests/visual/baselines/chat')
  expect(chatVisualConfigSource).toContain("snapshotDir: './tests/visual/baselines/chat'")
  expect(committedBaselineNames.filter((name) => name.startsWith('chat--'))).toEqual([])

  // EN and DE, light, at both standard viewports, of the entry state and nothing else.
  expect([...CHAT_VISUAL_STATES]).toEqual(['entry'])
  expect(committedChatBaselineNames).toEqual(
    (Object.keys(VISUAL_LOCALES) as VisualLocale[])
      .flatMap((locale) =>
        (Object.keys(STANDARD_VIEWPORTS) as VisualViewportName[]).map((viewport) =>
          visualBaselineName(locale, viewport, 'entry', CHAT_VISUAL_ROUTE)
        )
      )
      .sort()
  )
  for (const name of committedChatBaselineNames) {
    expect(name).not.toContain('--dark--')
    expect(name).not.toContain('--system--')
  }
})

test('captures the Start namespace into its own directory, leaving the accepted inventory alone', () => {
  // Same rule as the chat namespace: one level down, so the accepted inventory's flat listing —
  // which the count above reads — cannot change when a Start baseline is added or removed.
  expect(START_BASELINE_DIRECTORY).toBe('tests/visual/baselines/start')
  expect(startVisualConfigSource).toContain("snapshotDir: './tests/visual/baselines/start'")
  expect(committedBaselineNames.filter((name) => name.startsWith('start--'))).toEqual([])

  // EN and DE, light, at both standard viewports, of the populated desk and nothing else.
  expect([...START_VISUAL_STATES]).toEqual(['desk'])
  expect(committedStartBaselineNames).toEqual(
    (Object.keys(VISUAL_LOCALES) as VisualLocale[])
      .flatMap((locale) =>
        (Object.keys(STANDARD_VIEWPORTS) as VisualViewportName[]).map((viewport) =>
          visualBaselineName(locale, viewport, 'desk', START_VISUAL_ROUTE)
        )
      )
      .sort()
  )
  for (const name of committedStartBaselineNames) {
    expect(name).not.toContain('--dark--')
    expect(name).not.toContain('--system--')
  }
})

test('captures the tasks namespace into its own directory, leaving the accepted inventory alone', () => {
  // Fourth namespace, same arrangement as the others: its own directory inside `baselines/`, so the
  // accepted inventory's flat listing — which the count above reads — cannot change when a tasks
  // baseline is added, renamed, or removed. Adding this namespace also cannot touch the chat one.
  expect(TASKS_BASELINE_DIRECTORY).toBe('tests/visual/baselines/tasks')
  expect(tasksVisualConfigSource).toContain("snapshotDir: './tests/visual/baselines/tasks'")
  expect(committedBaselineNames.filter((name) => name.startsWith('tasks--'))).toEqual([])
  expect(committedChatBaselineNames.every((name) => name.startsWith('chat--'))).toBe(true)

  // EN and DE, light, at both standard viewports, of the board and nothing else.
  expect([...TASKS_VISUAL_STATES]).toEqual(['board'])
  expect(committedTasksBaselineNames).toEqual(
    (Object.keys(VISUAL_LOCALES) as VisualLocale[])
      .flatMap((locale) =>
        (Object.keys(STANDARD_VIEWPORTS) as VisualViewportName[]).map((viewport) =>
          visualBaselineName(locale, viewport, 'board', TASKS_VISUAL_ROUTE)
        )
      )
      .sort()
  )
  for (const name of committedTasksBaselineNames) {
    expect(name).not.toContain('--dark--')
    expect(name).not.toContain('--system--')
  }
})

test('pauses time before priming and advances readiness within a bounded budget', () => {
  const openStart = deterministicFixtureSource.indexOf('const open = async () => {')
  const openEnd = deterministicFixtureSource.indexOf('await use(open)', openStart)
  const openDesignSystemSource = deterministicFixtureSource.slice(openStart, openEnd)

  expect(deterministicFixtureSource).toContain(
    'await page.clock.setFixedTime(new Date(FIXED_TIME))'
  )
  expect(openDesignSystemSource).toMatch(
    /await page\.goto\('\/design-system', \{ waitUntil: 'domcontentloaded' \}\)\s+await page\.clock\.pauseAt\(new Date\(FIXED_TIME\)\)\s+const successToast = page\.locator\('\.sara-toast--success'\)\s+await expect\(successToast\)\.toBeVisible\(\)[\s\S]*await primeAsyncComboboxes\(page\)/u
  )
  expect(openDesignSystemSource).toMatch(
    /await advanceVisualReadiness\(page\)\s+await expect\(successToast\)\.toBeVisible\(\)\s+expect\(unexpectedRequests\)/u
  )
  expect(VISUAL_READINESS_ADVANCE_MS).toBe(34)
  expect(VISUAL_READINESS_MAX_CALLS_PER_TEST).toBe(20)
  expect(VISUAL_READINESS_MAX_ADVANCE_MS).toBe(680)
  expect(VISUAL_READINESS_MAX_ADVANCE_MS).toBeLessThan(7_000)
  expect(readinessSource).toContain('await page.clock.runFor(VISUAL_READINESS_ADVANCE_MS)')
  expect(readinessSource).toMatch(
    /requestAnimationFrame\(\(\) => \{\s+requestAnimationFrame\(\(\) => \{/u
  )
  for (const source of [
    deterministicFixtureSource,
    visualSpecSource,
    splitSpecSource,
    navigationSheetSpecSource,
    measureSource,
    accessibilitySource,
  ]) {
    expect(source).not.toContain('freezeVisualClock')
    expect(source).not.toContain('.clock.resume(')
  }
  for (const source of [deterministicFixtureSource, visualSpecSource, measureSource]) {
    expect(source).not.toMatch(/requestAnimationFrame\([\s\S]*requestAnimationFrame\(/u)
  }
  expect(visualSpecSource).toMatch(
    /await page\.evaluate\(\(\) => document\.fonts\.ready\)\s+await advanceVisualReadiness\(page\)/u
  )
  expect(measureSource).toMatch(
    /await page\.setViewportSize[\s\S]*await advanceVisualReadiness\(page\)\s+return documentOverflow/u
  )
  expect(splitSpecSource).toMatch(
    /await trigger\.click\(\)\s+await advanceVisualReadiness\(page\)[\s\S]*await page\.keyboard\.press\('Escape'\)\s+await advanceVisualReadiness\(page\)/u
  )
  expect(accessibilitySource).toMatch(
    /const resultPromise = page\.evaluate[\s\S]*await advanceVisualReadiness\(page\)\s+const result = await resultPromise/u
  )
})

test('captures the expanded route owner with strict landmark and painted-tail contracts', () => {
  expect(VISUAL_CAPTURE_MAX_HEIGHT).toBe(25_600)
  expect(VISUAL_CAPTURE_MAX_TAIL).toBe(192)
  expect(VISUAL_CAPTURE_MIN_PAINTED_COVERAGE).toBe(0.75)
  expect(VISUAL_CAPTURE_MAX_INLINE_DRIFT).toBe(1)
  expect(captureSource).toContain('data-sara-visual-capture-shell')
  expect(captureSource).toContain('data-sara-visual-capture-owner')
  expect(captureSource).toContain('data-sara-visual-capture-navigation')
  expect(captureSource).toContain('data-sara-visual-capture-mobile-footer')
  expect(captureSource).toContain('data-sara-visual-capture-toast')
  expect(captureSource).toContain('tokens.length !== 7')
  expect(captureSource).toContain('primitives.length !== 30')
  expect(captureSource).toContain('navigation.length !== 4')
  expect(captureSource).toContain('layouts.length !== 5')
  expect(captureSource).toContain('navigationNames.join')
  expect(captureSource).toContain('layoutNames.join')
  expect(captureSource).toContain('inlineSizeDrift > VISUAL_CAPTURE_MAX_INLINE_DRIFT')
  expect(captureSource).toContain('coverage.tailPixels > VISUAL_CAPTURE_MAX_TAIL')
  expect(captureSource).toContain('coverage.paintedCoverage < VISUAL_CAPTURE_MIN_PAINTED_COVERAGE')
  expect(captureSource).toContain('buffer.readUInt32BE(20)')
  expect(captureSource).toContain('buffer.readUInt32BE(16)')
  expect(captureSource).toContain('fullPage: true')
  expect(captureSource).toContain('await advanceVisualReadiness(page)')
  expect(visualSpecSource).not.toContain('fullPage: true')
  expect(visualSpecSource).toMatch(
    /expect\(capture\.buffer\)\.toMatchSnapshot[\s\S]*maxDiffPixels: 0, threshold: 0/u
  )
  expect(splitSpecSource).toContain('toHaveScreenshot(SPLIT_MOBILE_SHEET_BASELINE)')
  expect(navigationSheetSpecSource).not.toContain('toHaveScreenshot')
})
