import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { expect, test } from '@playwright/test'

const configSource = readFileSync(resolve(process.cwd(), 'playwright.visual.config.ts'), 'utf8')
const preflightSource = readFileSync(
  resolve(process.cwd(), 'tests/visual/locale-control-preflight.spec.ts'),
  'utf8'
)

test('pins the locale-control preflight to exact mobile and canonical desktop', () => {
  expect(configSource).toContain("'mobile-390x844' | 'desktop-1440x900'")
  expect(configSource).toContain('visual-locale-control-preflight-en-light-${viewportName}')
  expect(configSource).toMatch(
    /localeControlPreflightProject\(\s*'mobile-390x844',\s*STANDARD_VIEWPORTS\['mobile-390x844'\]\s*\)/u
  )
  expect(configSource).toMatch(
    /localeControlPreflightProject\(\s*'desktop-1440x900',\s*STANDARD_VIEWPORTS\['desktop-1440x900'\]\s*\)/u
  )
  expect(configSource.match(/localeControlPreflightProject\(/gu)).toHaveLength(3)
  expect(configSource).not.toMatch(/localeControlPreflightProject\([^)]*768/u)
})

test('pins a real bidirectional user activation and German navigation sentinel', () => {
  expect(preflightSource).toContain(
    "page.goto('/design-system', { waitUntil: 'domcontentloaded' })"
  )
  expect(preflightSource).toContain("page.locator('.sara-toast--success')")
  expect(preflightSource).toContain("page.locator('[data-preview-section]')).toHaveCount(30)")
  expect(preflightSource).toContain('await page.evaluate(() => document.fonts.ready)')
  expect(preflightSource).toContain('await advanceVisualReadiness(page)')
  expect(preflightSource).not.toContain('openDesignSystem')
  expect(preflightSource).toContain('await germanLabel.click()')
  expect(preflightSource).toContain("await page.keyboard.press('Space')")
  expect(preflightSource).toContain("toHaveAttribute('data-locale', 'de')")
  expect(preflightSource).toContain("toHaveAccessibleName('Fragen')")
  expect(preflightSource).toContain("toHaveAttribute('data-locale', 'en')")
  expect(preflightSource.match(/await expect\([^)]*\)\.toBeChecked\(\)/gu)).toHaveLength(3)
  expect(preflightSource.match(/not\.toBeChecked\(\)/gu)).toHaveLength(3)
})
