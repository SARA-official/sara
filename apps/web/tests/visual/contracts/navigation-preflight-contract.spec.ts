import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { expect, test } from '../fixtures/deterministic'

const configSource = readFileSync(resolve(process.cwd(), 'playwright.visual.config.ts'), 'utf8')
const preflightSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/navigation-preflight.spec.ts'),
  'utf8'
)

test('pins the 5B preflight to exact mobile and canonical desktop projects', () => {
  expect(configSource).toContain(
    "navigationPreflightProject('mobile-390x844', STANDARD_VIEWPORTS['mobile-390x844'])"
  )
  expect(configSource).toMatch(
    /navigationPreflightProject\(\s*'desktop-1440x900',\s*STANDARD_VIEWPORTS\['desktop-1440x900'\]/u
  )
  expect(configSource).toContain('visual-navigation-preflight-en-light-${viewportName}')
  expect(configSource).toContain('testMatch: NAVIGATION_PREFLIGHT_TESTS')
  expect(preflightSource).toContain("test.skip(visualProject.viewportName !== 'mobile-390x844')")
  expect(preflightSource).toContain("test.skip(visualProject.viewportName !== 'desktop-1440x900')")
  expect(preflightSource).not.toContain('tablet-')
  expect(preflightSource).not.toContain('768')
})

test('guards every 5B visual state against the measured 390px clipping class', () => {
  expect(preflightSource).toContain('for (const state of VISUAL_STATES)')
  expect(preflightSource).toContain('rendered preview width')
  expect(preflightSource).toContain('measureAncestors(preview)')
  expect(preflightSource).toContain('parsedInlineSize > MOBILE_VIEWPORT.width')
  expect(preflightSource).toContain('ancestor ${index} in viewport')
  expect(preflightSource).toContain('ancestor.scrollWidth - ancestor.clientWidth')
  expect(preflightSource).toContain('/^(?:clip|hidden)$/u.test(ancestor.overflowX)')
  expect(preflightSource).toContain('preview inside clipping ancestor')
  expect(preflightSource).toContain('interactive ${index} in viewport')
  expect(preflightSource).toContain('content ${index} in viewport')
  expect(preflightSource).toContain("topHeader.locator('*')")
  expect(preflightSource).toContain("mobileNavigationPreview.locator('*')")
  expect(preflightSource).toContain("mobileDrawerPreview.locator('*')")
  expect(preflightSource).toContain('[data-navigation-section="TopHeader"]')
  expect(preflightSource).toContain('[data-navigation-section="MobileNavigation"]')
  expect(preflightSource).toContain('[data-navigation-section="MobileDrawer"]')
  expect(preflightSource).toContain('await expect(mobileLinks).toHaveCount(4)')
})

test('pins the mobile interaction and canonical desktop evidence', () => {
  expect(preflightSource).toContain('calc\\(100dvh - env\\(safe-area-inset-top\\)\\)')
  expect(preflightSource).toContain('\\{[^}]*max-block-size')
  expect(preflightSource).toContain(
    'padding-block-end:\\s*max\\(var\\(--sara-space-5\\), env\\(safe-area-inset-bottom\\)\\)'
  )
  expect(preflightSource).toContain('\\{[^}]*padding-block-end')
  expect(preflightSource).toMatch(/triggerTarget\.width[\s\S]*toBeGreaterThanOrEqual\(44\)/u)
  expect(preflightSource).toMatch(/page\.keyboard\.press\('Tab'\)[\s\S]*document\.activeElement/u)
  expect(preflightSource).toContain("await input.fill('Keyboard-safe input')")
  expect(preflightSource).toContain("spacer.style.blockSize = '420px'")
  expect(preflightSource).toContain('element.parentElement?.before(spacer)')
  expect(preflightSource).toContain('height: 420')
  expect(preflightSource).toContain('[data-navigation-action="route-change"]')
  expect(preflightSource).toContain('await expect(routeTarget).toBeFocused()')

  expect(preflightSource).toContain('expect(navigationRectangle.width).toBe(248)')
  expect(preflightSource).toContain('await expect(links).toHaveCount(5)')
  expect(preflightSource).toContain("['ask', 'today', 'work', 'relations', 'knowledge']")
  expect(preflightSource).toContain(
    "await expect(activeWork).toHaveAttribute('data-active', 'true')"
  )
  expect(preflightSource).toContain('expect(activePaint).not.toEqual(inactivePaint)')
  expect(preflightSource).toContain("await page.keyboard.press('Shift+Tab')")
  expect(preflightSource).toContain('expect(currentCenter - previousCenter).toBe(31)')
  expect(preflightSource).toContain("expect(border.width).toBe('1px')")
  expect(preflightSource).toContain('desktop TopHeader control ${index}')
  expect(preflightSource).toContain('GlobalNavigation ancestor ${index} horizontal overflow')
  expect(preflightSource).toContain('TopHeader ancestor ${index} horizontal overflow')
  expect(preflightSource).toContain('expect(desktopDefects).toEqual([])')
})
