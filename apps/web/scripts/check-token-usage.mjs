#!/usr/bin/env node

import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

import { filesInScope } from './lib/migrated-scope.mjs'

const REPOSITORY_ROOT = resolve(
  process.env.SARA_CHECK_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
)
const WEB_SRC = resolve(REPOSITORY_ROOT, 'apps/web/src')
const TOKEN_DIRECTORY = resolve(WEB_SRC, 'design-system/tokens')
const ADAPTER_DIRECTORY = resolve(WEB_SRC, 'design-system/adapters')
const RAW_HEX = /#[0-9a-fA-F]{3,8}\b/u
const RAW_COLOR_FUNCTION = /\b(?:rgb|rgba|hsl|hsla)\(\s*[-+]?\d/u
const ARBITRARY_TW_COLOR =
  /(?:bg|text|border|from|to|via|fill|stroke|ring|shadow|divide)-\[#[0-9a-fA-F]{3,8}\]/u
const TW_PALETTE_COLOR =
  /(?:bg|text|border|ring|divide)-(?:slate|gray|zinc|neutral|stone|red|orange|amber|yellow|lime|green|emerald|teal|cyan|sky|blue|indigo|violet|purple|fuchsia|pink|rose)-\d{2,3}\b/u
const FEATURE_DARK_CLASS = /\bdark:/u
const ARBITRARY_Z_INDEX = /\bz-\[\d+\]/u

function isWithin(path, directory) {
  const child = relative(directory, path)
  return child === '' || (!child.startsWith(`..${sep}`) && child !== '..' && !child.startsWith(sep))
}

function exemptions(source, displayFile) {
  const exemptLines = new Set()
  const failures = []
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.JSX, source)
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (
      token !== ts.SyntaxKind.SingleLineCommentTrivia &&
      token !== ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      continue
    }
    const text = scanner.getTokenText()
    if (!text.includes('token-exempt')) continue
    const line = source.slice(0, scanner.getTokenPos()).split('\n').length
    const marker = text.match(/^\/\*\s*token-exempt(?:\s*:\s*([\s\S]*?))?\s*\*\/$/u)
    if (!marker) failures.push(`${displayFile}:${line} MALFORMED_EXEMPTION invalid directive`)
    else if (!marker[1]?.trim()) {
      failures.push(`${displayFile}:${line} EXEMPTION_WITHOUT_REASON`)
    } else {
      exemptLines.add(line)
    }
  }
  return { exemptLines, failures }
}

function stripCssComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//gu, (comment) => comment.replace(/[^\n]/gu, ' '))
}

function reportMatch(failures, seen, displayFile, line, rule, match, exemptLines) {
  if (!match || exemptLines.has(line)) return
  const violation = `${displayFile}:${line} ${rule} ${match[0]}`
  if (!seen.has(violation)) {
    seen.add(violation)
    failures.push(violation)
  }
}

function checkCss(path, source, displayFile, exemptLines, failures, seen) {
  const uncommented = stripCssComments(source)
  for (const [index, lineText] of uncommented.split('\n').entries()) {
    const line = index + 1
    if (!lineText.includes(':')) continue
    reportMatch(failures, seen, displayFile, line, 'RAW_HEX', lineText.match(RAW_HEX), exemptLines)
    reportMatch(
      failures,
      seen,
      displayFile,
      line,
      'RAW_COLOR_FUNCTION',
      lineText.match(RAW_COLOR_FUNCTION),
      exemptLines
    )
  }
}

function containingJsxAttribute(node) {
  let current = node.parent
  while (current) {
    if (ts.isJsxAttribute(current)) return current
    if (ts.isJsxElement(current) || ts.isJsxSelfClosingElement(current)) return null
    current = current.parent
  }
  return null
}

function staticTextNodes(node) {
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return [{ node, text: node.text }]
  }
  if (ts.isTemplateExpression(node)) {
    return [
      { node: node.head, text: node.head.text },
      ...node.templateSpans.map((span) => ({ node: span.literal, text: span.literal.text })),
    ]
  }
  return []
}

function checkTypeScript(path, source, displayFile, exemptLines, failures, seen) {
  const sourceFile = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    path.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS
  )

  function checkText(text, node) {
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
    const attribute = containingJsxAttribute(node)
    const attributeName = attribute?.name.getText(sourceFile)
    const colorContext = ['className', 'style', 'fill', 'stroke'].includes(attributeName)

    if (colorContext) {
      reportMatch(failures, seen, displayFile, line, 'RAW_HEX', text.match(RAW_HEX), exemptLines)
      reportMatch(
        failures,
        seen,
        displayFile,
        line,
        'RAW_COLOR_FUNCTION',
        text.match(RAW_COLOR_FUNCTION),
        exemptLines
      )
    }
    reportMatch(
      failures,
      seen,
      displayFile,
      line,
      'ARBITRARY_TW_COLOR',
      text.match(ARBITRARY_TW_COLOR),
      exemptLines
    )
    reportMatch(
      failures,
      seen,
      displayFile,
      line,
      'TW_PALETTE_COLOR',
      text.match(TW_PALETTE_COLOR),
      exemptLines
    )
    reportMatch(
      failures,
      seen,
      displayFile,
      line,
      'FEATURE_DARK_CLASS',
      text.match(FEATURE_DARK_CLASS),
      exemptLines
    )
    reportMatch(
      failures,
      seen,
      displayFile,
      line,
      'ARBITRARY_Z_INDEX',
      text.match(ARBITRARY_Z_INDEX),
      exemptLines
    )
  }

  function visit(node) {
    for (const entry of staticTextNodes(node)) checkText(entry.text, entry.node)
    if (ts.isTemplateExpression(node)) {
      for (const span of node.templateSpans) ts.forEachChild(span.expression, visit)
      return
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
}

function checkFile(path) {
  if (/\.(?:test|spec)\.tsx?$/u.test(path)) return []
  const source = readFileSync(path, 'utf8')
  const displayFile = relative(REPOSITORY_ROOT, path)
  const { exemptLines, failures } = exemptions(source, displayFile)
  const seen = new Set(failures)
  if (isWithin(path, TOKEN_DIRECTORY) || isWithin(path, ADAPTER_DIRECTORY)) return failures

  if (path.endsWith('.css')) checkCss(path, source, displayFile, exemptLines, failures, seen)
  else checkTypeScript(path, source, displayFile, exemptLines, failures, seen)
  return failures
}

function placeholderDebt() {
  if (!existsSync(TOKEN_DIRECTORY)) return 0
  let count = 0
  const pending = [TOKEN_DIRECTORY]
  while (pending.length > 0) {
    const directory = pending.pop()
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = resolve(directory, entry.name)
      if (entry.isDirectory()) pending.push(path)
      else if (entry.isFile()) {
        count += readFileSync(path, 'utf8')
          .split('\n')
          .filter((line) => line.includes('PLACEHOLDER — D-')).length
      }
    }
  }
  return count
}

function main() {
  const violations = filesInScope(['.ts', '.tsx', '.css']).flatMap(checkFile).sort()
  console.log(`placeholder-debt: ${placeholderDebt()}`)
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation)
    process.exitCode = 1
    return
  }
  console.log('token usage check clean')
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
