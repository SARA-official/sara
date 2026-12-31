import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const TOKEN_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DESIGN_SYSTEM_DIRECTORY = resolve(TOKEN_DIRECTORY, '..')
const SOURCE_DIRECTORY = resolve(DESIGN_SYSTEM_DIRECTORY, '..')
/** The design system itself plus the catalog route that renders it. */
const SCANNED_DIRECTORIES = [
  DESIGN_SYSTEM_DIRECTORY,
  resolve(SOURCE_DIRECTORY, 'app', 'design-system'),
]

/**
 * `--sara-color-*` tokens hold HSL channel triplets, never a color. Every color-valued use has to
 * go through `hsl(var(--sara-color-...))`; a bare `var(--sara-color-...)` computes to an invalid
 * color and the declaration is dropped. The only legitimate bare use is a custom property that
 * forwards the triplet unchanged so a later `hsl(var(...))` consumer can wrap it.
 */
const REFERENCE = /var\(\s*--sara-color-[a-z0-9-]+/gu
const TRIPLET_FORWARD = /^\s*--[a-z0-9-]+\s*:\s*var\(\s*--sara-color-[a-z0-9-]+\s*\)\s*;?\s*$/iu

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, (match) => match.replace(/[^\n]/gu, ' '))
}

function cssFilesBelow(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const path = join(directory, entry.name)
      if (entry.isDirectory()) return cssFilesBelow(path)
      return entry.isFile() && entry.name.endsWith('.css') ? [path] : []
    })
    .sort()
}

function unwrappedUsesIn(source: string, label: string): string[] {
  return withoutComments(source)
    .split('\n')
    .flatMap((line, index) => {
      if (TRIPLET_FORWARD.test(line)) return []
      return Array.from(line.matchAll(REFERENCE))
        .filter((match) => line.slice(Math.max(0, match.index - 4), match.index) !== 'hsl(')
        .map(() => `${label}:${index + 1}: ${line.trim()}`)
    })
}

const CSS_FILES = SCANNED_DIRECTORIES.flatMap(cssFilesBelow)

describe('semantic color tokens are consumed through hsl()', () => {
  it('finds design-system stylesheets to scan', () => {
    expect(CSS_FILES.length).toBeGreaterThan(30)
  })

  it('wraps every color-valued --sara-color-* reference in hsl()', () => {
    const offenders = CSS_FILES.flatMap((path) =>
      unwrappedUsesIn(
        readFileSync(path, 'utf8'),
        relative(DESIGN_SYSTEM_DIRECTORY, path).split(sep).join('/')
      )
    )

    expect(offenders).toEqual([])
  })

  it('reports a bare reference and accepts wrapped, alpha, and triplet-forwarding forms', () => {
    const bad = ['.a {', '  background: var(--sara-color-bg-surface);', '}'].join('\n')
    expect(unwrappedUsesIn(bad, 'synthetic.css')).toEqual([
      'synthetic.css:2: background: var(--sara-color-bg-surface);',
    ])

    const good = [
      '.a {',
      '  background: hsl(var(--sara-color-bg-surface));',
      '  border-color: hsl(var(--sara-color-border-default) / 40%);',
      '}',
      ':root {',
      '  --card: var(--sara-color-bg-surface);',
      '}',
      '/* background: var(--sara-color-bg-canvas); */',
    ].join('\n')
    expect(unwrappedUsesIn(good, 'synthetic.css')).toEqual([])
  })
})
