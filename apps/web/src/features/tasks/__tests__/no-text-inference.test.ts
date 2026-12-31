/**
 * The milestone's defining guard (6B), running in the normal suite.
 *
 * The tasks rebuild rests on the same premise as the chat one: nothing on this surface is decided
 * by looking at text. A card is drawn from `status`, `priority` and `label_keys`, a due date from
 * `@/i18n/formats`, a failure from the backend's `code` and `retryable` — never from what a string
 * starts with, contains, or equals. The same premise forbids this feature from formatting a date or
 * a number itself and from fetching anything (`@/lib/api/tasks` owns the transport, `data/` owns
 * the hooks).
 *
 * Those are the kind of rules that hold for exactly as long as someone is watching, so they are
 * asserted here rather than in a reviewer's head. The two patterns are the ones the 6B build
 * contract names verbatim, and they run over the whole feature on every `vitest run`:
 *
 *   startsWith('  includes('  === '[A-Z]        — text inference
 *   toLocale     new Intl.    fetch(            — local formatting and local transport
 *
 * A legitimate need for any of them means the check moves, not the code: `includes(` on an array of
 * ids is not text inference, but allowing it by regex would allow it on a task title too. The
 * feature works without either today, and the exception list below is empty except for this file.
 *
 * The third assertion is this route's own: **`control_state` must never reach a component.** It is
 * a field on `TaskReadModelItem` that describes an execution lifecycle the surface does not draw —
 * paused and stopped are published as `label_keys`, which is what a badge renders. A component that
 * read `control_state` would be inventing a second, disagreeing rendering of the same truth, and
 * `model/read-model.ts` exists to make sure the field never leaves it. Comments are stripped before
 * that check, because naming the forbidden field in a comment that explains why it is forbidden is
 * the documentation, not the violation.
 *
 * The pattern scan, by contrast, reads raw source — which is intended: a commented-out
 * `startsWith('` on a task title is a proposal to reintroduce the thing this milestone removed.
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import { describe, expect, it } from 'vitest'

const FEATURE_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))

/**
 * Files the scan skips.
 *
 * Only this guard itself: it has to spell the forbidden patterns out to look for them. Nothing else
 * is exempt — not a test, not a fixture, not a contract.
 */
const EXEMPT_FILES: readonly string[] = [join('__tests__', 'no-text-inference.test.ts')]

const SCANNED_EXTENSIONS = ['.ts', '.tsx']

/** A rendered component: a `.tsx` file that is not a test, a fixture or a rendering harness. */
const TEST_FILE_PATTERN = /\.(test|spec|a11y\.test)\.tsx?$|__tests__[/\\]/

interface ForbiddenPattern {
  /** What a reader should do instead, printed with the failure. */
  readonly instead: string
  readonly name: string
  readonly pattern: RegExp
}

const FORBIDDEN_PATTERNS: readonly ForbiddenPattern[] = [
  {
    name: 'text inference',
    pattern: /startsWith\('|includes\('|=== '[A-Z]/,
    instead:
      'dispatch on a contract field — status, priority, label_keys, an error code, a backend boolean — never on a task title, a description or a visible label (6B, §25)',
  },
  {
    name: 'local formatting or local transport',
    pattern: /toLocale|new Intl\.|fetch\(/,
    instead:
      'format through @/i18n/formats and read through @/lib/api/tasks; features/tasks never formats or fetches itself (§25)',
  },
]

/**
 * The one construct the text-inference pattern cannot tell from the thing it forbids.
 *
 * `=== '[A-Z]` reads `mutationError.code === 'FEATURE_DISABLED'` the same way it reads
 * `task.title === 'Ready'`, and the first is *precisely* what the rule above prescribes — "an error
 * code" is named in its own `instead` text. `panes/detail/TaskBoardMembershipEditor.tsx` dispatches
 * on three of them behind an `isTaskBoardMembershipApiError` type predicate, which is contract
 * dispatch, not text inference. The guard's own doc says a legitimate need means the check moves
 * rather than the code; this is that move, kept as narrow as the discrimination allows.
 *
 * Narrow means: only a `.code` comparison, and only against an UPPER_SNAKE constant. A task title,
 * a description or a visible label is never written that way, and `error.code === 'Ready'` stays a
 * violation — a backend contract code is not spelled in prose case. `discriminates the two` below
 * runs both arms against known samples, so widening this by accident fails.
 */
const CONTRACT_ERROR_CODE_DISPATCH = /\.code === '[A-Z][A-Z0-9_]*'/gu

/** A line as the forbidden-pattern scan reads it: sanctioned contract dispatch removed. */
function scannableLine(line: string): string {
  return line.replace(CONTRACT_ERROR_CODE_DISPATCH, '')
}

function listSourceFiles(directory: string): string[] {
  const found: string[] = []

  for (const entry of readdirSync(directory)) {
    const absolute = join(directory, entry)

    if (statSync(absolute).isDirectory()) {
      found.push(...listSourceFiles(absolute))
      continue
    }

    if (SCANNED_EXTENSIONS.some((extension) => entry.endsWith(extension))) found.push(absolute)
  }

  return found
}

/** Every violation in one file, as `path:line: text`, so a failure names all of them at once. */
function violations(absolutePath: string, pattern: RegExp): string[] {
  const relativePath = relative(FEATURE_ROOT, absolutePath)
  if (EXEMPT_FILES.includes(relativePath)) return []

  return readFileSync(absolutePath, 'utf8')
    .split('\n')
    .flatMap((line, index) =>
      // Scanned with sanctioned dispatch removed, reported as the author wrote it.
      pattern.test(scannableLine(line)) ? [`${relativePath}:${index + 1}: ${line.trim()}`] : []
    )
}

/** Source with block and line comments removed, so prose about a rule is not read as the rule. */
function withoutComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '')
}

describe('features/tasks carries no text inference', () => {
  const files = listSourceFiles(FEATURE_ROOT)

  it('scans the whole feature', () => {
    // A scan that finds no files would pass every assertion below without reading anything.
    expect(files.length).toBeGreaterThan(40)
    expect(files.some((file) => file.endsWith(`${sep}TasksScreen.tsx`))).toBe(true)
    expect(files.some((file) => file.endsWith(join('model', 'history.ts')))).toBe(true)
    expect(
      files.some((file) => file.endsWith(join('panes', 'detail', 'TaskMobileDescription.tsx')))
    ).toBe(true)
  })

  it.each(FORBIDDEN_PATTERNS)('never $name', ({ instead, pattern }) => {
    const found = files.flatMap((file) => violations(file, pattern))

    expect(
      found,
      found.length > 0
        ? `features/tasks must not ${pattern.source} — ${instead}.\n${found.join('\n')}`
        : ''
    ).toEqual([])
  })

  /**
   * The control arm for the one exception above.
   *
   * A scan that never flags anything passes the assertion above without reading a thing, and an
   * exception written one character too wide reopens exactly what the milestone closed. Both arms
   * therefore run against samples with a known answer: text inference must still be caught, and
   * contract error-code dispatch must not be. Deleting `scannableLine` fails the second group;
   * widening it to any `=== '` fails the first.
   */
  describe('discriminates the two', () => {
    const textInference = FORBIDDEN_PATTERNS[0]!.pattern
    const flags = (line: string): boolean => textInference.test(scannableLine(line))

    it.each([
      "if (task.title === 'Ready') return",
      "if (membershipError.code === 'Ready') return",
      "if (board.label === 'PRIMARY') return",
      "if (entry.actor_label === 'Ada Lovelace') return",
      "title.startsWith('Re:')",
      "task.description.includes('urgent')",
    ])('still flags %s', (line) => {
      expect(flags(line)).toBe(true)
    })

    it.each([
      "membershipError.code === 'FEATURE_DISABLED'",
      "mutationError.code === 'PRIMARY_BOARD_PRECEDENCE'",
      "if (isTaskApiError(error) && error.code === 'NOT_FOUND') return null",
      'entry.changed_fields.includes(HISTORY_STATUS_FIELD)',
      'if (event.key === KEY_ESCAPE) return',
    ])('does not flag %s', (line) => {
      expect(flags(line)).toBe(false)
    })
  })

  describe('control_state', () => {
    const components = files.filter(
      (file) => file.endsWith('.tsx') && !TEST_FILE_PATTERN.test(file)
    )

    it('finds the components it is meant to guard', () => {
      expect(components.length).toBeGreaterThan(10)
      expect(components.some((file) => file.endsWith(`${sep}TaskCard.tsx`))).toBe(true)
    })

    it('never reaches a component', () => {
      const found = components.flatMap((file) => {
        const code = withoutComments(readFileSync(file, 'utf8'))
        return /\bcontrol_state\b/.test(code) ? [relative(FEATURE_ROOT, file)] : []
      })

      expect(
        found,
        `control_state describes an execution lifecycle this surface does not draw — paused and stopped arrive as label_keys, and model/read-model.ts is where the field stops: ${found.join(', ')}`
      ).toEqual([])
    })
  })
})
