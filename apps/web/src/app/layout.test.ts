import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'

const rootLayoutSource = readFileSync(resolve(process.cwd(), 'src/app/layout.tsx'), 'utf8')
const viewportSource = rootLayoutSource.match(
  /export const viewport: Viewport = \{([\s\S]*?)\n\}/
)?.[1]

describe('root viewport metadata', () => {
  it('preserves responsive viewport and theme metadata without restricting user zoom', () => {
    expect(viewportSource).toBeDefined()
    expect(viewportSource).toContain("width: 'device-width'")
    expect(viewportSource).toContain('initialScale: 1')
    expect(viewportSource).toContain("colorScheme: 'light dark'")
    expect(viewportSource).not.toContain('themeColor: [')
    expect(viewportSource).not.toContain('maximumScale')
    expect(viewportSource).not.toMatch(/userScalable\s*:\s*false/)
  })

  it('extends the viewport into the display cutout so safe-area insets resolve', () => {
    // Without this every env(safe-area-inset-*) in the codebase evaluates to 0.
    expect(viewportSource).toContain("viewportFit: 'cover'")
  })
})
