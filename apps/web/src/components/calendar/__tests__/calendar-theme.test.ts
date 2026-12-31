/**
 * Themes and dark mode reach the calendar only through tokens: the stylesheet may name a colour,
 * shadow or radius solely as a `--sara-*` token (or the calendar's own `--cal-accent` data), so
 * every preset, light or dark, recolours it without a calendar-specific override.
 */
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const css = readFileSync(
  resolve(__dirname, '../../../design-system/adapters/calendar/index.css'),
  'utf8'
).replace(/\/\*[\s\S]*?\*\//g, '')

describe('calendar stylesheet', () => {
  it('has no literal colours', () => {
    expect(css).not.toMatch(/#[0-9a-f]{3,8}\b/i)
    expect(css).not.toMatch(/\b(?:rgb|rgba|hsla)\(/)
    for (const hsl of css.match(/hsl\([^)]*\)?/g) ?? []) expect(hsl).toMatch(/^hsl\(var\(--sara-/)
  })

  it('takes shadows and radii from tokens', () => {
    for (const line of css.split('\n').filter((l) => /^\s*(box-shadow|border-radius):/.test(l))) {
      expect(line).toMatch(
        /var\(--|inset 3px 0 0 var\(--cal-accent\)|0 0 0 1px|^\s*box-shadow:\s*$|none/
      )
    }
  })

  it('follows the app density setting instead of keeping its own', () => {
    expect(css).toContain("[data-density='compact'] .calendar-panel")
  })
})
