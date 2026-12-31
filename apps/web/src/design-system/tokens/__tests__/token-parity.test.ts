import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const TOKEN_DIRECTORY = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DESIGN_SYSTEM_DIRECTORY = resolve(TOKEN_DIRECTORY, '..')
const DECLARATION = /^\s*(--sara-color-[a-z0-9-]+)\s*:/gmu
const REFERENCE = /var\(\s*(--sara-color-[a-z0-9-]+)\b/gmu
const TOP_LEVEL_BLOCK = /([^{}]+)\{([^{}]*)\}/gmu

function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//gu, '')
}

function namesMatching(source: string, pattern: RegExp): Set<string> {
  return new Set(Array.from(withoutComments(source).matchAll(pattern), (match) => match[1]))
}

function themeNames(source: string, expectedSelector: ':root' | '.dark'): Set<string> {
  const blocks = Array.from(withoutComments(source).matchAll(TOP_LEVEL_BLOCK), (match) => ({
    body: match[2],
    selector: match[1].trim(),
  }))
  const intended = blocks.filter(({ selector }) => selector === expectedSelector)
  if (intended.length !== 1) {
    throw new Error(`expected exactly one ${expectedSelector} block; found ${intended.length}`)
  }

  const misplaced = blocks.flatMap(({ body, selector }) =>
    selector === expectedSelector ? [] : [...namesMatching(body, DECLARATION)]
  )
  if (misplaced.length > 0) {
    throw new Error(
      `semantic declarations outside ${expectedSelector}: ${JSON.stringify(misplaced.sort())}`
    )
  }

  return namesMatching(intended[0].body, DECLARATION)
}

function sortedDifference(left: Set<string>, right: Set<string>): string[] {
  return [...left].filter((name) => !right.has(name)).sort()
}

function parityError(light: Set<string>, dark: Set<string>): string | null {
  const missingInDark = sortedDifference(light, dark)
  const missingInLight = sortedDifference(dark, light)
  if (missingInDark.length === 0 && missingInLight.length === 0) return null
  return `missing in dark: ${JSON.stringify(missingInDark)}\nmissing in light: ${JSON.stringify(missingInLight)}`
}

function filesBelow(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const path = join(directory, entry.name)
    if (entry.isDirectory()) return filesBelow(path)
    return entry.isFile() && /\.(?:css|ts|tsx)$/u.test(entry.name) ? [path] : []
  })
}

const lightSource = readFileSync(join(TOKEN_DIRECTORY, 'colors.light.css'), 'utf8')
const darkSource = readFileSync(join(TOKEN_DIRECTORY, 'colors.dark.css'), 'utf8')
const light = themeNames(lightSource, ':root')
const dark = themeNames(darkSource, '.dark')

function declarationValue(fileName: string, tokenName: string): string {
  const source = withoutComments(readFileSync(join(TOKEN_DIRECTORY, fileName), 'utf8'))
  const escapedTokenName = tokenName.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
  const declaration = new RegExp(`^\\s*${escapedTokenName}\\s*:\\s*([^;]+);`, 'mu').exec(source)

  if (!declaration) throw new Error(`missing ${tokenName} in ${fileName}`)
  return declaration[1].trim()
}

describe('semantic color token parity', () => {
  it('defines identical semantic names in light and dark', () => {
    expect(parityError(light, dark)).toBeNull()
  })

  it('reports an explicit missing-dark list for a deliberate in-memory deletion', () => {
    const missingName = [...dark].sort()[0]
    const incompleteDark = new Set(dark)
    incompleteDark.delete(missingName)

    expect(parityError(light, incompleteDark)).toBe(
      `missing in dark: ${JSON.stringify([missingName])}\nmissing in light: []`
    )
  })

  it('rejects missing, duplicate, and misplaced theme selectors', () => {
    expect(() => themeNames(lightSource.replace(':root', '.wrong'), ':root')).toThrow(
      'expected exactly one :root block; found 0'
    )
    expect(() => themeNames(`${darkSource}\n.dark {}`, '.dark')).toThrow(
      'expected exactly one .dark block; found 2'
    )
    expect(() =>
      themeNames(`${darkSource}\n.wrong { --sara-color-misplaced: 0 0% 0%; }`, '.dark')
    ).toThrow('semantic declarations outside .dark: ["--sara-color-misplaced"]')
  })

  it('defines every semantic color reference in both theme files', () => {
    const referenced = new Set(
      filesBelow(DESIGN_SYSTEM_DIRECTORY).flatMap((path) => [
        ...namesMatching(readFileSync(path, 'utf8'), REFERENCE),
      ])
    )
    const missingInLight = sortedDifference(referenced, light)
    const missingInDark = sortedDifference(referenced, dark)

    expect(
      `missing in light: ${JSON.stringify(missingInLight)}\nmissing in dark: ${JSON.stringify(missingInDark)}`
    ).toBe('missing in light: []\nmissing in dark: []')
  })
})

describe('frozen Stage 2 shell token contracts', () => {
  it('exports the exact mobile sheet, bar, sources-rail shadow, and layer values', () => {
    expect(declarationValue('radii.css', '--sara-radius-sheet')).toBe('20px')
    expect(declarationValue('overlays.css', '--sara-sheet-scrim')).toBe('rgba(26, 29, 33, 0.32)')
    expect(declarationValue('measures.css', '--sara-measure-mobile-bar')).toBe('52px')
    expect(declarationValue('measures.css', '--sara-measure-mobile-tab-bar')).toBe('64px')
    expect(declarationValue('measures.css', '--sara-measure-mobile-sheet-max-block-size')).toBe(
      '74dvh'
    )
    expect(declarationValue('elevation.css', '--sara-shadow-sources-rail-overlay')).toBe(
      '-10px 0 28px rgba(26, 29, 33, 0.12)'
    )
    expect(declarationValue('z-index.css', '--sara-z-sources-rail-overlay')).toBe('60')
  })

  it('loads the mobile overlay contract from the canonical token entry point', () => {
    const entryPoint = readFileSync(join(TOKEN_DIRECTORY, 'index.css'), 'utf8')

    expect(entryPoint).toContain("@import './overlays.css';")
  })
})
