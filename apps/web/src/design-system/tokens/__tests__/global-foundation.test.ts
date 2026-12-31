import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import postcss from 'postcss'
import tailwindcss from 'tailwindcss'
import { describe, expect, it } from 'vitest'

import tailwindConfig from '../../../../tailwind.config'

const TOKEN_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const WEB_DIRECTORY = resolve(TOKEN_DIRECTORY, '../../..')

function collectRootCustomProperties(stylesheets: string[]): Map<string, string> {
  const values = new Map<string, string>()

  for (const stylesheet of stylesheets) {
    postcss.parse(stylesheet).walkRules((rule) => {
      const appliesToRoot = rule.selectors.some((selector) => selector.trim() === ':root')
      if (!appliesToRoot) return

      rule.walkDecls(/^--/u, (declaration) => {
        values.set(declaration.prop, declaration.value.trim())
      })
    })
  }

  return values
}

function resolveCustomProperty(name: string, values: ReadonlyMap<string, string>): string {
  const visited = new Set<string>()
  let current = name

  while (true) {
    if (visited.has(current)) throw new Error(`Circular custom property reference: ${current}`)
    visited.add(current)

    const value = values.get(current)
    if (value === undefined) throw new Error(`Missing custom property: ${current}`)

    const referencedName = /^var\((--[^),]+)\)$/u.exec(value)?.[1]
    if (referencedName === undefined) return value
    current = referencedName
  }
}

describe('global design foundation', () => {
  it('emits the canonical border alias from Tailwind preflight', async () => {
    const result = await postcss([
      tailwindcss({
        ...tailwindConfig,
        content: [{ raw: '<div></div>', extension: 'html' }],
      }),
    ]).process('@tailwind base;', { from: undefined })

    expect(result.css).toContain('border-color: hsl(var(--border))')
    expect(result.css).not.toContain('#e5e7eb')
  })

  it('resolves brownfield component roles through the canonical token cascade', () => {
    const globals = readFileSync(resolve(WEB_DIRECTORY, 'src/app/globals.css'), 'utf8')
    const values = collectRootCustomProperties([
      globals,
      readFileSync(resolve(TOKEN_DIRECTORY, '_placeholder-values.css'), 'utf8'),
      readFileSync(resolve(TOKEN_DIRECTORY, 'reference.css'), 'utf8'),
      readFileSync(resolve(TOKEN_DIRECTORY, 'colors.light.css'), 'utf8'),
      readFileSync(resolve(TOKEN_DIRECTORY, 'colors.dark.css'), 'utf8'),
      readFileSync(resolve(TOKEN_DIRECTORY, 'semantic-aliases.css'), 'utf8'),
    ])

    expect(resolveCustomProperty('--secondary', values)).toBe('35 24% 90.2%')
    expect(resolveCustomProperty('--muted', values)).toBe('35 24% 90.2%')
    expect(resolveCustomProperty('--accent', values)).toBe('38.2 20.8% 89.6%')
    expect(resolveCustomProperty('--destructive', values)).toBe('358 75% 59%')

    for (const role of [
      'background',
      'foreground',
      'card',
      'card-foreground',
      'popover',
      'popover-foreground',
      'border',
      'input',
      'ring',
      'primary',
      'primary-foreground',
      'secondary',
      'secondary-foreground',
      'muted',
      'muted-foreground',
      'accent',
      'accent-foreground',
      'destructive',
      'destructive-foreground',
    ]) {
      expect(globals).not.toMatch(new RegExp(`--${role}:`))
    }
  })

  it('uses the canonical canvas alias for shared Settings content', () => {
    const settingsLayout = readFileSync(
      resolve(WEB_DIRECTORY, 'src/components/settings/SettingsLayout.tsx'),
      'utf8'
    )

    const layoutCss = readFileSync(
      resolve(WEB_DIRECTORY, 'src/components/settings/SettingsLayout.module.css'),
      'utf8'
    )

    expect(layoutCss).toMatch(/\.layout \{[^}]*background: hsl\(var\(--sara-color-bg-canvas\)\);/u)
    expect(settingsLayout.match(/className=\{styles\.layout\}/gu)).toHaveLength(2)
    expect(settingsLayout).not.toContain('md:hidden bg-gray-50 dark:bg-gray-950')
  })
})
