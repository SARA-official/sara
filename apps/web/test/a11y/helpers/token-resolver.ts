import { existsSync, readdirSync, readFileSync } from 'node:fs'
import path from 'node:path'

interface TokenDeclaration {
  file: string
  value: string
}

export interface CssSourceEvidence {
  file: string
  selector: string
  appliedClass: string
  /** The element fills its line (`inline-size: 100%`), so only the block axis has to name the target token. */
  fullRow?: boolean
}

const TOKEN_NAME = /^--sara-[a-z0-9-]+$/
let tokenDeclarations: ReadonlyMap<string, readonly TokenDeclaration[]> | undefined

function tokenDirectory(): string {
  const candidates = [
    path.resolve(process.cwd(), 'src/design-system/tokens'),
    path.resolve(process.cwd(), 'apps/web/src/design-system/tokens'),
  ].filter(existsSync)
  if (candidates.length !== 1) {
    throw new Error(`Expected exactly one frozen SARA token directory; found ${candidates.length}.`)
  }
  return candidates[0]!
}

function webRoot(): string {
  return path.resolve(tokenDirectory(), '../../..')
}

function sourceFile(evidence: CssSourceEvidence): string {
  const normalized = evidence.file.replace(/\\/g, '/')
  if (
    !normalized.endsWith('.module.css') ||
    normalized.startsWith('/') ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    normalized.includes('/../')
  ) {
    throw new Error(`CSS source evidence must be a Web-relative CSS module: ${evidence.file}`)
  }
  const resolved = path.resolve(webRoot(), normalized)
  if (!resolved.startsWith(`${webRoot()}${path.sep}`) || !existsSync(resolved)) {
    throw new Error(`CSS source evidence does not exist inside apps/web: ${evidence.file}`)
  }
  return resolved
}

function exactRule(evidence: CssSourceEvidence): ReadonlyMap<string, string> {
  if (!evidence.selector.trim()) throw new Error('CSS source evidence requires an exact selector.')
  if (!evidence.appliedClass.trim())
    throw new Error('CSS source evidence requires an applied class.')

  const css = readFileSync(sourceFile(evidence), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '')
  const bodiesOf = (source: string): string[] => {
    const found: string[] = []
    for (const match of source.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selectors = (match[1] ?? '')
        .split(',')
        .map((selector) => selector.trim())
        .filter(Boolean)
      if (selectors.includes(evidence.selector.trim())) found.push(match[2] ?? '')
    }
    return found
  }
  let bodies = bodiesOf(css)
  if (bodies.length > 1) {
    // A media query may add to the rule (the 16px text floor), never change what is asserted here.
    const media = /@media[^{]*\{(?:[^{}]*\{[^{}]*\})*\s*\}/g
    const plain = bodiesOf(css.replace(media, ''))
    const added = (css.match(media) ?? []).flatMap(bodiesOf)
    const asserted = /(^|;)\s*(min-|max-)?(width|height|inline-size|block-size|outline[a-z-]*|box-shadow)\s*:/
    if (plain.length === 1 && added.every((body) => !asserted.test(body))) bodies = plain
  }
  if (bodies.length !== 1) {
    throw new Error(
      `Expected exactly one ${evidence.selector} rule in ${evidence.file}; found ${bodies.length}.`
    )
  }

  const declarations = new Map<string, string>()
  for (const declaration of bodies[0]!.split(';')) {
    const separator = declaration.indexOf(':')
    if (separator < 0) continue
    const property = declaration.slice(0, separator).trim().toLowerCase()
    const value = declaration.slice(separator + 1).trim()
    if (!property || !value) continue
    if (declarations.has(property)) {
      throw new Error(`Duplicate ${property} declaration in ${evidence.file} ${evidence.selector}.`)
    }
    declarations.set(property, value)
  }
  return declarations
}

function assertAppliedClass(element: HTMLElement, evidence: CssSourceEvidence): void {
  const classes = evidence.appliedClass.split(/\s+/).filter(Boolean)
  if (
    classes.length === 0 ||
    !classes.every((className) => element.classList.contains(className))
  ) {
    throw new Error(
      `Element does not consume the applied class for ${evidence.file} ${evidence.selector}.`
    )
  }
}

function referencesToken(value: string | undefined, token: string): boolean {
  if (!value) return false
  const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`var\\(\\s*${escaped}(?:\\s*,|\\s*\\))`).test(value)
}

function declarationReferences(
  declarations: ReadonlyMap<string, string>,
  properties: readonly string[],
  token: string
): boolean {
  return properties.some((property) => referencesToken(declarations.get(property), token))
}

export function assertTargetTokenSource(
  element: HTMLElement,
  evidence: CssSourceEvidence,
  token: string
): void {
  assertAppliedClass(element, evidence)
  const declarations = exactRule(evidence)
  const horizontal =
    (evidence.fullRow === true && declarations.get('inline-size') === '100%') ||
    declarationReferences(
      declarations,
      ['width', 'min-width', 'inline-size', 'min-inline-size'],
      token
    )
  const vertical = declarationReferences(
    declarations,
    ['height', 'min-height', 'block-size', 'min-block-size'],
    token
  )
  if (!horizontal || !vertical) {
    throw new Error(
      `${evidence.file} ${evidence.selector} must consume ${token} in both target-size axes.`
    )
  }
}

export function assertFocusTokenSource(
  element: HTMLElement,
  evidence: CssSourceEvidence,
  widthToken: string,
  colorToken: string
): void {
  assertAppliedClass(element, evidence)
  if (!/:focus(?:-visible|-within)?\b/.test(evidence.selector)) {
    throw new Error(`Focus source selector must contain a focus pseudo-class: ${evidence.selector}`)
  }
  const declarations = exactRule(evidence)
  const focusProperties = ['outline', 'outline-width', 'outline-color', 'box-shadow'] as const
  if (!declarationReferences(declarations, focusProperties, widthToken)) {
    throw new Error(`${evidence.file} ${evidence.selector} does not consume ${widthToken}.`)
  }
  if (!declarationReferences(declarations, focusProperties, colorToken)) {
    throw new Error(`${evidence.file} ${evidence.selector} does not consume ${colorToken}.`)
  }
}

function rootBlocks(css: string): string[] {
  const withoutComments = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const blocks: string[] = []
  const blockPattern = /([^{}]+)\{([^{}]*)\}/g

  for (const match of withoutComments.matchAll(blockPattern)) {
    const selectors = (match[1] ?? '')
      .split(',')
      .map((selector) => selector.trim())
      .filter(Boolean)
    if (selectors.includes(':root')) blocks.push(match[2] ?? '')
  }

  return blocks
}

function loadTokenDeclarations(): ReadonlyMap<string, readonly TokenDeclaration[]> {
  if (tokenDeclarations) return tokenDeclarations

  const declarations = new Map<string, TokenDeclaration[]>()
  const directory = tokenDirectory()
  const files = readdirSync(directory)
    .filter((file) => file.endsWith('.css'))
    .sort()

  for (const file of files) {
    const css = readFileSync(path.join(directory, file), 'utf8')
    for (const block of rootBlocks(css)) {
      for (const declaration of block.split(';')) {
        const separator = declaration.indexOf(':')
        if (separator < 0) continue
        const name = declaration.slice(0, separator).trim()
        const value = declaration.slice(separator + 1).trim()
        if (!TOKEN_NAME.test(name) || !value) continue
        const entries = declarations.get(name) ?? []
        entries.push({ file, value })
        declarations.set(name, entries)
      }
    }
  }

  tokenDeclarations = declarations
  return declarations
}

function resolveTokenValue(token: string, chain: readonly string[] = []): string {
  if (!TOKEN_NAME.test(token)) throw new Error(`Invalid SARA token name: ${token}`)
  if (chain.includes(token))
    throw new Error(`Circular SARA token reference: ${[...chain, token].join(' -> ')}`)

  const declarations = loadTokenDeclarations().get(token) ?? []
  if (declarations.length === 0) throw new Error(`Unknown SARA token: ${token}`)
  if (declarations.length > 1) {
    const locations = declarations.map(({ file }) => file).join(', ')
    throw new Error(`Duplicate :root declarations for ${token}: ${locations}`)
  }

  const value = declarations[0]?.value.trim() ?? ''
  const reference = value.match(/^var\(\s*(--sara-[a-z0-9-]+)\s*\)$/)
  if (reference) return resolveTokenValue(reference[1]!, [...chain, token])
  if (value.includes('var('))
    throw new Error(`Unresolvable SARA token expression for ${token}: ${value}`)
  return value
}

export function resolveSaraPixelToken(token: string): number {
  const value = resolveTokenValue(token)
  const match = value.match(/^(\d+(?:\.\d+)?)px$/)
  if (!match)
    throw new Error(`Expected ${token} to resolve to one positive px value; received ${value}`)
  const pixels = Number(match[1])
  if (!(pixels > 0))
    throw new Error(`Expected ${token} to resolve to a positive px value; received ${value}`)
  return pixels
}

export function resolveSaraColorToken(token: string): string {
  const value = resolveTokenValue(token)
  assertNonTransparentColorValue(value, token)
  return value
}

export function assertNonTransparentColorValue(value: string, label = 'color'): void {
  const normalized = value.toLowerCase().replace(/\s+/g, ' ').trim()
  const hex = normalized.match(/^#([\da-f]{3}|[\da-f]{4}|[\da-f]{6}|[\da-f]{8})$/)?.[1]
  const hexAlpha = hex?.length === 4 ? hex.slice(-1) : hex?.length === 8 ? hex.slice(-2) : undefined
  const slashAlpha = normalized.match(/\/\s*(\d*\.?\d+)\s*(%)?\s*\)?$/)
  const legacyAlpha = normalized.match(/^(?:rgba|hsla)\([^)]*,\s*(\d*\.?\d+)\s*(%)?\s*\)$/)
  const alphaValue = slashAlpha?.[1] ?? legacyAlpha?.[1]
  const isTransparent =
    normalized === 'transparent' ||
    hexAlpha === '0' ||
    hexAlpha === '00' ||
    (alphaValue !== undefined && Number(alphaValue) <= 0)
  const isColor =
    hex !== undefined ||
    /^(?:rgb|rgba|hsl|hsla|oklch|color)\(/.test(normalized) ||
    /^\d+(?:\.\d+)?\s+\d+(?:\.\d+)?%\s+\d+(?:\.\d+)?%(?:\s*\/\s*(?:0?\.\d+|\d+(?:\.\d+)?%))?$/.test(
      normalized
    )

  if (!isColor || isTransparent) {
    throw new Error(`Expected ${label} to resolve to a non-transparent color; received ${value}`)
  }
}
