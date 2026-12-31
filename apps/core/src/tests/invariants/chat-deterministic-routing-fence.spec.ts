/**
 * Chat deterministic-routing migration fence (owner decision X-2, 2026-08-14).
 *
 * Deterministic natural-language routing is a tolerated legacy exception outside the canonical
 * Chat route. These maxima are a migration ratchet: equality and removal pass, while growth or a
 * new production location fails. Deleted canonical Chat route branches are target state and are
 * never required to reappear. CoreEngine may deterministically execute already structured intents;
 * the canonical Chat route must not use it, parseIntent, or keyword/regex gates as an NLP router.
 *
 * Removal remains tracked as workstream WS5 / decision D5.1:
 * docs/agent0826/decisions/0005-audit-remediation-program.md.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { relative, resolve, sep } from 'node:path'

import ts from 'typescript'
import { describe, expect, it } from 'vitest'

const sourceRoot = resolve(process.cwd(), 'src')

const X2_CONTRACT =
  'Owner decision X-2 (2026-08-14) makes deterministic natural-language routing a migration ' +
  'ratchet. Existing legacy locations may remain equal or shrink; no location or occurrence may ' +
  'grow, and canonical Chat must remain model-owned.'

const deterministicRoutingMarker =
  /\bparseIntent\b|\bshouldUseDeterministicCoreEnginePath\b|\blooksWorkspaceRecencyRequest\b|\bisWorkspaceFollowupQuery\b/g

/** Current live legacy maxima outside the canonical Chat route. Missing entries are allowed. */
const legacyRoutingFileMaxima = {
  'coreengine/coreEngine.ts': 4,
  'coreengine/index.ts': 1,
  'coreengine/intents/parseIntent.ts': 1,
  'routes/integrations-telegram.ts': 3,
  'services/AgenticEngineService.ts': 3,
} as const

/** Current live import/export statement maxima for the legacy parseIntent classifier. */
const parseIntentImporterMaxima = {
  'coreengine/coreEngine.ts': 2,
  'coreengine/index.ts': 1,
  'routes/integrations-telegram.ts': 1,
  'services/AgenticEngineService.ts': 1,
} as const

const legacyNaturalLanguageIntentMaxima = [
  'calendar.entries_recent',
  'email.thread_body_excerpt',
  'email.thread_quick_info',
  'workspace.latest_brief',
] as const

function productionTypeScriptFiles(root: string): string[] {
  return readdirSync(root).flatMap((name) => {
    if (['node_modules', 'build', 'dist', '.next', 'coverage'].includes(name)) return []
    const path = resolve(root, name)
    if (statSync(path).isDirectory()) return productionTypeScriptFiles(path)
    if (!path.endsWith('.ts') || /\.(?:test|spec)\.ts$/.test(path) || path.endsWith('.d.ts')) {
      return []
    }
    return [path]
  })
}

function sourceRelativePath(path: string): string {
  return relative(sourceRoot, path).split(sep).join('/')
}

function sourceFile(path: string): ts.SourceFile {
  return ts.createSourceFile(
    path,
    readFileSync(path, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS
  )
}

function isParseIntentModule(specifier: string): boolean {
  return /(?:^|\/)intents\/parseIntent$/.test(specifier)
}

function namedBindingsContainParseIntent(bindings: ts.NamedImportBindings | undefined): boolean {
  return Boolean(
    bindings &&
    ts.isNamedImports(bindings) &&
    bindings.elements.some(
      (element) => (element.propertyName?.text ?? element.name.text) === 'parseIntent'
    )
  )
}

function countParseIntentImportStatements(file: ts.SourceFile): number {
  let count = 0

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      if (
        isParseIntentModule(node.moduleSpecifier.text) ||
        namedBindingsContainParseIntent(node.importClause?.namedBindings)
      ) {
        count += 1
      }
      return
    }

    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      const exportsParseIntent =
        node.exportClause &&
        ts.isNamedExports(node.exportClause) &&
        node.exportClause.elements.some(
          (element) => (element.propertyName?.text ?? element.name.text) === 'parseIntent'
        )
      if (isParseIntentModule(node.moduleSpecifier.text) || exportsParseIntent) count += 1
      return
    }

    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression) &&
      isParseIntentModule(node.moduleReference.expression.text)
    ) {
      count += 1
      return
    }

    if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length === 1 &&
      ts.isStringLiteral(node.arguments[0]) &&
      isParseIntentModule(node.arguments[0].text)
    ) {
      count += 1
      return
    }

    ts.forEachChild(node, visit)
  }

  visit(file)
  return count
}

function ratchetViolations(
  observed: Readonly<Record<string, number>>,
  maxima: Readonly<Record<string, number>>
): string[] {
  const violations: string[] = []

  for (const [path, count] of Object.entries(observed)) {
    const maximum = maxima[path]
    if (maximum === undefined) {
      violations.push(`${path}: new legacy location with ${count} occurrence(s)`)
    } else if (count > maximum) {
      violations.push(`${path}: expected at most ${maximum} occurrence(s), found ${count}`)
    }
  }

  return violations
}

function routingMarkerCounts(files: string[]): Record<string, number> {
  return Object.fromEntries(
    files.flatMap((path) => {
      const count = readFileSync(path, 'utf8').match(deterministicRoutingMarker)?.length ?? 0
      return count > 0 ? [[sourceRelativePath(path), count] as const] : []
    })
  )
}

function parseIntentImporterCounts(files: string[]): Record<string, number> {
  return Object.fromEntries(
    files.flatMap((path) => {
      if (sourceRelativePath(path) === 'coreengine/intents/parseIntent.ts') return []
      const count = countParseIntentImportStatements(sourceFile(path))
      return count > 0 ? [[sourceRelativePath(path), count] as const] : []
    })
  )
}

describe('Chat invariant: deterministic-routing migration fence (X-2)', () => {
  const productionFiles = productionTypeScriptFiles(sourceRoot)

  it('allows existing legacy routing sites to stay equal or shrink but blocks growth', () => {
    expect(
      ratchetViolations(routingMarkerCounts(productionFiles), legacyRoutingFileMaxima),
      X2_CONTRACT
    ).toEqual([])
  })

  it('keeps the canonical Chat route free of deterministic natural-language routing', () => {
    const stream = readFileSync(resolve(sourceRoot, 'routes/chat/stream.ts'), 'utf8')

    expect(stream.match(deterministicRoutingMarker) ?? [], X2_CONTRACT).toEqual([])
  })

  it('allows existing parseIntent importers to stay equal or shrink but blocks growth', () => {
    expect(
      ratchetViolations(parseIntentImporterCounts(productionFiles), parseIntentImporterMaxima),
      X2_CONTRACT
    ).toEqual([])
  })

  it('allows the inferred intent vocabulary to shrink but never expand', () => {
    const parseIntentSource = readFileSync(
      resolve(sourceRoot, 'coreengine/intents/parseIntent.ts'),
      'utf8'
    )
    const inferredIntents = [
      ...new Set([...parseIntentSource.matchAll(/intent: '([^']+)'/g)].map((match) => match[1])),
    ].sort()

    expect(inferredIntents.length, X2_CONTRACT).toBeLessThanOrEqual(
      legacyNaturalLanguageIntentMaxima.length
    )
    for (const intent of inferredIntents) {
      expect(legacyNaturalLanguageIntentMaxima, X2_CONTRACT).toContain(intent)
    }
  })

  it('proves equality and shrink pass while growth and new locations fail', () => {
    const maxima = { legacy: 2 }

    expect(ratchetViolations({ legacy: 2 }, maxima)).toEqual([])
    expect(ratchetViolations({ legacy: 1 }, maxima)).toEqual([])
    expect(ratchetViolations({}, maxima)).toEqual([])
    expect(ratchetViolations({ legacy: 3 }, maxima)).toEqual([
      'legacy: expected at most 2 occurrence(s), found 3',
    ])
    expect(ratchetViolations({ legacy: 1, introduced: 1 }, maxima)).toEqual([
      'introduced: new legacy location with 1 occurrence(s)',
    ])
  })
})
