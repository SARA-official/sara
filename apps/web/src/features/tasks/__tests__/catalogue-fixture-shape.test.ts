/**
 * A test catalogue must have the shape of the shipped one.
 *
 * This guard exists because of a bug that shipped green on the chat rebuild, and every pane on this
 * route has the same seam. `TasksStateNotice`, `TaskDetail`, `TaskSelectionBar`, `TasksTable` and
 * the board all resolve more than one namespace through the **root** translator: `tasks.*` for
 * their own copy, `errors.*` for a normalized failure, `status.*` for a workflow status. Those are
 * three sibling files in `messages/{en,de}/`. A fixture that nested `errors` (or `status`) *inside*
 * `tasks` made a namespace-bound translator resolve every key anyway, so the pane looked correct in
 * every test and printed a raw key in the product.
 *
 * The invariant is therefore about shape, not content: in a test catalogue, `errors` and `status`
 * are siblings of `tasks`, never children of it. Anything else lets a test agree with a mistake.
 *
 * The scan is over source text rather than over imported objects on purpose. This feature carries
 * two catalogue shapes — the board's inline `tasks: { … }` inside a whole-provider literal, and the
 * five panes' exported `tasksMessagesEn` / `tasksMessagesDe` — and a guard that only checked the
 * exported harnesses would miss exactly the kind of file the original bug lived in. Both shapes are
 * opened below, and the walk skips string literals, because an ICU plural carries both braces and
 * commas inside a quoted value.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const FEATURE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/** The namespaces that live beside `tasks` in `messages/{en,de}/`, never inside it. */
const ROOT_SIBLING_NAMESPACES = ['errors', 'status'] as const

const TEST_FILE_PATTERN = /\.(test|spec)\.tsx?$|__tests__[/\\]|fixtures\.tsx?$|render\.tsx?$/

/** The two ways this feature opens a `tasks` catalogue literal. */
const CATALOGUE_OPENERS: readonly RegExp[] = [
  /\btasks:\s*\{/g,
  /\btasksMessages(?:En|De)\b[^=]*=\s*\{/g,
]

function listTestFiles(directory: string): string[] {
  const found: string[] = []

  for (const entry of readdirSync(directory)) {
    const absolute = join(directory, entry)

    if (statSync(absolute).isDirectory()) {
      found.push(...listTestFiles(absolute))
      continue
    }

    if (/\.tsx?$/.test(entry) && TEST_FILE_PATTERN.test(absolute)) found.push(absolute)
  }

  return found
}

/**
 * The index just past the string literal that opens at `start`.
 *
 * Needed because catalogue values are ICU messages: `{count, plural, one {# task} other {…}}`
 * carries braces and commas that would otherwise be counted as structure.
 */
function endOfString(source: string, start: number): number {
  const quote = source[start]
  let index = start + 1

  while (index < source.length) {
    const char = source[index]
    if (char === '\\') index += 2
    else if (char === quote) return index + 1
    else index += 1
  }

  return index
}

/** The body of every object literal one of the openers introduces, with nesting preserved. */
function catalogueBodies(source: string): string[] {
  const bodies: string[] = []

  for (const opener of CATALOGUE_OPENERS) {
    opener.lastIndex = 0
    for (let match = opener.exec(source); match; match = opener.exec(source)) {
      let depth = 1
      let index = match.index + match[0].length
      const start = index

      while (index < source.length && depth > 0) {
        const char = source[index]
        if (char === "'" || char === '"' || char === '`') index = endOfString(source, index)
        else {
          if (char === '{') depth += 1
          else if (char === '}') depth -= 1
          index += 1
        }
      }

      bodies.push(source.slice(start, index - 1))
    }
  }

  return bodies
}

/**
 * Keys declared at the top level of an object-literal body.
 *
 * Split on the commas that sit at depth zero outside a string, then read the identifier each
 * segment opens with. A key nested one level down is not this body's key and is not reported.
 */
function directKeys(body: string): string[] {
  const keys: string[] = []
  let depth = 0
  let segmentStart = 0

  function take(segment: string): void {
    const match = /^\s*(?:'([^']*)'|"([^"]*)"|([A-Za-z_$][\w$]*))\s*:/.exec(segment)
    const name = match?.[1] ?? match?.[2] ?? match?.[3]
    if (name) keys.push(name)
  }

  for (let index = 0; index < body.length; index += 1) {
    const char = body[index]

    if (char === "'" || char === '"' || char === '`') {
      index = endOfString(body, index) - 1
      continue
    }

    if (char === '{' || char === '[' || char === '(') depth += 1
    else if (char === '}' || char === ']' || char === ')') depth -= 1
    else if (char === ',' && depth === 0) {
      take(body.slice(segmentStart, index))
      segmentStart = index + 1
    }
  }

  take(body.slice(segmentStart))
  return keys
}

describe('tasks test catalogues keep the shipped namespace shape', () => {
  const files = listTestFiles(FEATURE_ROOT)
  const withCatalogue = files.filter(
    (file) => catalogueBodies(readFileSync(file, 'utf8')).length > 0
  )

  it('finds the harnesses it is meant to guard', () => {
    expect(files.length).toBeGreaterThan(10)
    // Six panes hand a catalogue over; a walk that opened none would pass the assertions below
    // without reading a single literal.
    expect(withCatalogue.length).toBeGreaterThanOrEqual(6)
    expect(withCatalogue.some((file) => file.endsWith('fixtures.tsx'))).toBe(true)
  })

  it.each(ROOT_SIBLING_NAMESPACES)('never nests "%s" under "tasks"', (namespace) => {
    const offenders = withCatalogue.flatMap((file) => {
      const bodies = catalogueBodies(readFileSync(file, 'utf8'))
      return bodies.some((body) => directKeys(body).includes(namespace))
        ? [relative(FEATURE_ROOT, file)]
        : []
    })

    expect(
      offenders,
      `"${namespace}" is a sibling of "tasks" in messages/{en,de}/, so a fixture that nests it under "tasks" lets a namespace-bound translator resolve keys the product cannot: ${offenders.join(', ')}`
    ).toEqual([])
  })
})
