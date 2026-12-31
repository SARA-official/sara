import assert from 'node:assert/strict'
import test from 'node:test'
import { brandViolations } from './brand-boundary.mjs'

test('only the mark primitive can use SARA brand paths, including legacy paths', () => {
  const path = 'app/login/page.tsx'
  const image = '<img src="/brand/sara-mark-light.svg" />'
  assert.equal(brandViolations(path, image).length, 1)
  assert.equal(brandViolations('design-system/primitives/SaraLogo/index.tsx', image).length, 0)
  assert.equal(brandViolations('app/login/page.css', 'url(/icons/sara-mark-dark.svg)').length, 1)
  assert.equal(brandViolations(path, '/brand/sara-mark-${ink}.svg').length, 1)
  assert.equal(brandViolations(path, '/icons/sara-light-192.png').length, 0)
  assert.equal(brandViolations(path, '/integrations/brands/anthropic.png').length, 0)
})
