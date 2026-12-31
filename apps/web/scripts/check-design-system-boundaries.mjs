#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

import { checkBrandBoundary } from './lib/brand-boundary.mjs'
import { filesInScope } from './lib/migrated-scope.mjs'

const REPOSITORY_ROOT = resolve(
  process.env.SARA_CHECK_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
)
const WEB_SRC = resolve(REPOSITORY_ROOT, 'apps/web/src')
const LEGACY_COMPONENTS = resolve(WEB_SRC, 'components')
const ICONS = resolve(WEB_SRC, 'design-system/icons')
const PRIMITIVES = resolve(WEB_SRC, 'design-system/primitives')
const FEATURES = resolve(WEB_SRC, 'features')
const SUPABASE_BOUNDARY = resolve(WEB_SRC, 'lib/supabase')
const SUPABASE_FACTORY_EXPORTS = new Set([
  'createClient',
  'createBrowserClient',
  'createServerClient',
  'createSupabaseClient',
])

function isWithin(path, directory) {
  const child = relative(directory, path)
  return child === '' || (!child.startsWith(`..${sep}`) && child !== '..' && !child.startsWith(sep))
}

function lineOf(sourceFile, node) {
  return sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
}

function isTypeOnlyModuleReference(node) {
  if (ts.isExportDeclaration(node)) {
    if (node.isTypeOnly) return true
    return Boolean(
      node.exportClause &&
      ts.isNamedExports(node.exportClause) &&
      node.exportClause.elements.length > 0 &&
      node.exportClause.elements.every((element) => element.isTypeOnly)
    )
  }
  if (ts.isImportDeclaration(node) && node.importClause) {
    if (node.importClause.isTypeOnly) return true
    if (node.importClause.name) return false
    const bindings = node.importClause.namedBindings
    return Boolean(
      bindings &&
      ts.isNamedImports(bindings) &&
      bindings.elements.length > 0 &&
      bindings.elements.every((element) => element.isTypeOnly)
    )
  }
  return false
}

function resolvesToLegacyComponents(specifier, sourcePath) {
  if (specifier === '@/components' || specifier.startsWith('@/components/')) return true
  if (!specifier.startsWith('.')) return false
  const resolved = resolve(dirname(sourcePath), specifier)
  return isWithin(resolved, LEGACY_COMPONENTS)
}

function isRawMessageImport(specifier) {
  return /(?:^|\/)messages\/.*\.json$/u.test(specifier)
}

function moduleViolation(sourcePath, sourceFile, node, specifier, violations) {
  const displayFile = relative(REPOSITORY_ROOT, sourcePath)
  const line = lineOf(sourceFile, node)
  const typeOnly = isTypeOnlyModuleReference(node)
  if (
    ['lucide-react', '@phosphor-icons/react'].includes(specifier) &&
    !isWithin(sourcePath, ICONS)
  ) {
    violations.push(`${displayFile}:${line} DIRECT_ICON_IMPORT ${specifier}`)
  }
  if (specifier.startsWith('@radix-ui/') && !typeOnly && !isWithin(sourcePath, PRIMITIVES)) {
    violations.push(`${displayFile}:${line} DIRECT_RADIX_IMPORT ${specifier}`)
  }
  if (
    (isWithin(sourcePath, FEATURES) || isWithin(sourcePath, resolve(WEB_SRC, 'design-system'))) &&
    resolvesToLegacyComponents(specifier, sourcePath)
  ) {
    violations.push(`${displayFile}:${line} LEGACY_IMPORT ${specifier}`)
  }
  if (isRawMessageImport(specifier) && !isWithin(sourcePath, resolve(WEB_SRC, 'i18n'))) {
    violations.push(`${displayFile}:${line} RAW_MESSAGE_IMPORT ${specifier}`)
  }
}

/**
 * Bounded static Supabase provenance. Proven roots are value/factory/type imports from
 * `@supabase/*`, `@/lib/supabase*`, or relative paths resolving into `src/lib/supabase`; explicit
 * `SupabaseClient` annotations; and receiver identifiers containing "supabase". Provenance is
 * propagated through direct variable assignment, factory calls, and property/call chains. It does
 * not perform cross-file export analysis, destructuring/data-flow analysis, return-type inference,
 * or semantic TypeScript type resolution.
 */
function isProvenSupabaseSource(specifier, sourcePath) {
  if (specifier.startsWith('@supabase/')) return true
  if (specifier.startsWith('@/lib/supabase')) return true
  if (!specifier.startsWith('.')) return false
  return isWithin(resolve(dirname(sourcePath), specifier), SUPABASE_BOUNDARY)
}

function importedName(specifier) {
  return specifier.propertyName?.text || specifier.name.text
}

function typeName(type) {
  if (!type || !ts.isTypeReferenceNode(type)) return null
  let current = type.typeName
  while (ts.isQualifiedName(current)) current = current.right
  return ts.isIdentifier(current) ? current.text : null
}

function collectSupabaseImports(sourceFile, sourcePath) {
  const factories = new Set()
  const types = new Set(['SupabaseClient'])
  const receivers = new Set()
  const namespaces = new Set()

  for (const statement of sourceFile.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      !statement.importClause ||
      !ts.isStringLiteral(statement.moduleSpecifier) ||
      !isProvenSupabaseSource(statement.moduleSpecifier.text, sourcePath)
    ) {
      continue
    }

    const clause = statement.importClause
    if (clause.name && !clause.isTypeOnly) {
      factories.add(clause.name.text)
      receivers.add(clause.name.text)
    }
    const bindings = clause.namedBindings
    if (!bindings) continue
    if (ts.isNamespaceImport(bindings)) {
      if (!clause.isTypeOnly) namespaces.add(bindings.name.text)
      continue
    }

    for (const specifier of bindings.elements) {
      const imported = importedName(specifier)
      const local = specifier.name.text
      const typeOnly = clause.isTypeOnly || specifier.isTypeOnly
      if (imported === 'SupabaseClient') types.add(local)
      if (typeOnly) continue
      if (SUPABASE_FACTORY_EXPORTS.has(imported)) factories.add(local)
      else receivers.add(local)
    }
  }

  return { factories, namespaces, receivers, types }
}

function unwrapExpression(expression) {
  if (
    ts.isParenthesizedExpression(expression) ||
    ts.isAsExpression(expression) ||
    ts.isTypeAssertionExpression(expression) ||
    ts.isNonNullExpression(expression)
  ) {
    return unwrapExpression(expression.expression)
  }
  return expression
}

function isProvenFactoryCall(expression, provenance) {
  if (!ts.isCallExpression(expression)) return false
  const callee = unwrapExpression(expression.expression)
  if (ts.isIdentifier(callee)) return provenance.factories.has(callee.text)
  return Boolean(
    ts.isPropertyAccessExpression(callee) &&
    ts.isIdentifier(callee.expression) &&
    provenance.namespaces.has(callee.expression.text) &&
    SUPABASE_FACTORY_EXPORTS.has(callee.name.text)
  )
}

function isSupabaseReceiver(expression, provenance) {
  expression = unwrapExpression(expression)
  if (ts.isIdentifier(expression)) {
    return /supabase/iu.test(expression.text) || provenance.receivers.has(expression.text)
  }
  if (ts.isPropertyAccessExpression(expression)) {
    return (
      /supabase/iu.test(expression.name.text) ||
      isSupabaseReceiver(expression.expression, provenance)
    )
  }
  if (ts.isElementAccessExpression(expression)) {
    const argument = expression.argumentExpression
    return (
      (argument && ts.isStringLiteral(argument) && /supabase/iu.test(argument.text)) ||
      isSupabaseReceiver(expression.expression, provenance)
    )
  }
  if (ts.isCallExpression(expression)) {
    return (
      isProvenFactoryCall(expression, provenance) ||
      isSupabaseReceiver(expression.expression, provenance)
    )
  }
  return false
}

function staticSupabaseProvenance(sourceFile, sourcePath) {
  const provenance = collectSupabaseImports(sourceFile, sourcePath)
  const declarations = []

  function collect(node) {
    if ((ts.isVariableDeclaration(node) || ts.isParameter(node)) && ts.isIdentifier(node.name)) {
      if (provenance.types.has(typeName(node.type))) provenance.receivers.add(node.name.text)
      if (ts.isVariableDeclaration(node) && node.initializer) declarations.push(node)
    }
    ts.forEachChild(node, collect)
  }

  collect(sourceFile)
  for (let changed = true; changed; ) {
    changed = false
    for (const declaration of declarations) {
      if (
        !provenance.receivers.has(declaration.name.text) &&
        isSupabaseReceiver(declaration.initializer, provenance)
      ) {
        provenance.receivers.add(declaration.name.text)
        changed = true
      }
    }
  }
  return provenance
}

function checkFile(sourcePath) {
  const source = readFileSync(sourcePath, 'utf8')
  const sourceFile = ts.createSourceFile(
    sourcePath,
    source,
    ts.ScriptTarget.Latest,
    true,
    sourcePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )
  const displayFile = relative(REPOSITORY_ROOT, sourcePath)
  const violations = []
  const supabaseProvenance = staticSupabaseProvenance(sourceFile, sourcePath)

  function visit(node) {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      moduleViolation(sourcePath, sourceFile, node, node.moduleSpecifier.text, violations)
    }

    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        const argument = node.arguments[0]
        if (
          argument &&
          (ts.isStringLiteral(argument) || ts.isNoSubstitutionTemplateLiteral(argument))
        ) {
          moduleViolation(sourcePath, sourceFile, node, argument.text, violations)
        } else {
          violations.push(
            `${displayFile}:${lineOf(sourceFile, node)} DYNAMIC_IMPORT_PATH computed import`
          )
        }
      }

      if (
        sourcePath.endsWith('.tsx') &&
        isWithin(sourcePath, FEATURES) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'fetch'
      ) {
        violations.push(
          `${displayFile}:${lineOf(sourceFile, node)} DIRECT_FETCH_IN_COMPONENT fetch()`
        )
      }

      if (
        !isWithin(sourcePath, SUPABASE_BOUNDARY) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'from' &&
        isSupabaseReceiver(node.expression.expression, supabaseProvenance) &&
        node.arguments[0] &&
        (ts.isStringLiteral(node.arguments[0]) ||
          ts.isNoSubstitutionTemplateLiteral(node.arguments[0]))
      ) {
        violations.push(
          `${displayFile}:${lineOf(sourceFile, node)} DIRECT_SUPABASE_QUERY ${node.arguments[0].text}`
        )
      }
    }

    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return violations
}

function main() {
  const violations = [
    ...checkBrandBoundary(WEB_SRC),
    ...filesInScope(['.ts', '.tsx']).flatMap(checkFile),
  ].sort()
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation)
    process.exitCode = 1
    return
  }
  console.log('design-system boundary check clean')
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
