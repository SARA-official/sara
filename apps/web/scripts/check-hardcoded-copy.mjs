#!/usr/bin/env node

/**
 * Bounded JSX copy scanner. It uses the TypeScript parser for JSX text, selected user-facing JSX
 * attributes, and static literals nested inside their expressions. Known false negatives: copy
 * passed through identifiers, strings assembled across expressions, computed attribute names, and
 * user-facing text outside JSX are not resolved. Literals inside calls named `t`, `useTranslations`,
 * or `getTranslations` are accepted structurally; this checker does not prove that a referenced
 * catalogue key exists (check:i18n owns catalogue shape).
 */

import { readFileSync } from 'node:fs'
import { dirname, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import ts from 'typescript'

import { filesInScope } from './lib/migrated-scope.mjs'

const REPOSITORY_ROOT = resolve(
  process.env.SARA_CHECK_ROOT || resolve(dirname(fileURLToPath(import.meta.url)), '../../..')
)
const USER_FACING_ATTRIBUTES = new Set(['aria-label', 'title', 'placeholder', 'alt', 'label'])
const TRANSLATION_CALLS = new Set(['t', 'useTranslations', 'getTranslations'])
const IDENTIFIER_VALUE = /^[a-z][a-zA-Z0-9._-]*$/u
const ALPHABETIC_PAIR = /\p{L}{2}/u

function exemptionState(source, file) {
  const exemptLines = new Set()
  const failures = []
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.JSX, source)
  const comments = []
  for (let token = scanner.scan(); token !== ts.SyntaxKind.EndOfFileToken; token = scanner.scan()) {
    if (
      token === ts.SyntaxKind.SingleLineCommentTrivia ||
      token === ts.SyntaxKind.MultiLineCommentTrivia
    ) {
      const position = scanner.getTokenPos()
      comments.push({
        line: source.slice(0, position).split('\n').length,
        text: scanner.getTokenText(),
      })
    }
  }

  let blockStart = null
  for (const comment of comments) {
    if (!comment.text.includes('i18n-exempt')) continue
    const lineMarker = comment.text.match(/^\/\/\s*i18n-exempt(?:\s*:\s*(.*))?\s*$/u)
    const startMarker = comment.text.match(
      /^\/\*\s*i18n-exempt-start(?:\s*:\s*([\s\S]*?))?\s*\*\/$/u
    )
    const endMarker = /^\/\*\s*i18n-exempt-end\s*\*\/$/u.test(comment.text)

    if (lineMarker) {
      if (!lineMarker[1]?.trim()) failures.push(`${file}:${comment.line} EXEMPTION_WITHOUT_REASON`)
      else exemptLines.add(comment.line)
    } else if (startMarker) {
      if (blockStart) failures.push(`${file}:${comment.line} MALFORMED_EXEMPTION nested block`)
      if (!startMarker[1]?.trim()) {
        failures.push(`${file}:${comment.line} EXEMPTION_WITHOUT_REASON`)
      }
      blockStart = comment
    } else if (endMarker) {
      if (!blockStart) {
        failures.push(`${file}:${comment.line} MALFORMED_EXEMPTION orphan block end`)
      } else {
        for (let line = blockStart.line; line <= comment.line; line += 1) exemptLines.add(line)
        blockStart = null
      }
    } else {
      failures.push(`${file}:${comment.line} MALFORMED_EXEMPTION invalid directive`)
    }
  }

  if (blockStart) failures.push(`${file}:${blockStart.line} MALFORMED_EXEMPTION unclosed block`)

  return { exemptLines, failures }
}

function shouldReport(text) {
  const normalized = text.replace(/\s+/gu, ' ').trim()
  if (!normalized || IDENTIFIER_VALUE.test(normalized)) return false
  return ALPHABETIC_PAIR.test(normalized) && (normalized.includes(' ') || normalized.length >= 4)
}

function callName(expression) {
  if (ts.isIdentifier(expression)) return expression.text
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text
  return null
}

function checkFile(path) {
  if (/\.(?:test|spec)\.tsx$/u.test(path)) return []
  const source = readFileSync(path, 'utf8')
  const displayFile = relative(REPOSITORY_ROOT, path)
  const { exemptLines, failures } = exemptionState(source, displayFile)
  const sourceFile = ts.createSourceFile(
    path,
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TSX
  )

  function report(text, node) {
    const normalized = text.replace(/\s+/gu, ' ').trim()
    if (!shouldReport(normalized)) return
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1
    if (exemptLines.has(line)) return
    failures.push(`${displayFile}:${line} HARDCODED_COPY ${JSON.stringify(normalized)}`)
  }

  function insideTranslationCall(node, boundary) {
    for (
      let current = node.parent;
      current && current !== boundary.parent;
      current = current.parent
    ) {
      if (ts.isCallExpression(current) && TRANSLATION_CALLS.has(callName(current.expression))) {
        return true
      }
    }
    return false
  }

  function checkExpression(expression) {
    function inspect(node) {
      if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
        return
      }
      if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
        if (!insideTranslationCall(node, expression)) report(node.text, node)
        return
      }
      if (ts.isTemplateExpression(node)) {
        if (!insideTranslationCall(node.head, expression)) report(node.head.text, node.head)
        for (const span of node.templateSpans) {
          inspect(span.expression)
          if (!insideTranslationCall(span.literal, expression))
            report(span.literal.text, span.literal)
        }
        return
      }
      ts.forEachChild(node, inspect)
    }

    inspect(expression)
  }

  function visit(node) {
    if (ts.isJsxText(node)) {
      report(node.getText(sourceFile), node)
    } else if (ts.isJsxExpression(node) && node.expression) {
      checkExpression(node.expression)
    } else if (ts.isJsxAttribute(node)) {
      const name = node.name.getText(sourceFile)
      if (USER_FACING_ATTRIBUTES.has(name) && node.initializer) {
        if (ts.isStringLiteral(node.initializer)) report(node.initializer.text, node.initializer)
        else if (ts.isJsxExpression(node.initializer) && node.initializer.expression) {
          checkExpression(node.initializer.expression)
        }
      }
      return
    }
    ts.forEachChild(node, visit)
  }

  visit(sourceFile)
  return failures
}

function main() {
  const violations = filesInScope(['.tsx']).flatMap(checkFile).sort()
  if (violations.length > 0) {
    for (const violation of violations) console.error(violation)
    process.exitCode = 1
    return
  }
  console.log('hardcoded copy check clean')
}

try {
  main()
} catch (error) {
  console.error(error instanceof Error ? error.message : error)
  process.exitCode = 1
}
