/**
 * The milestone's defining guard (6C:220-226), running in the normal suite.
 *
 * The chat rebuild's whole premise is that nothing on this surface is decided by looking at text.
 * A message is dispatched on `semantic_type`, a runtime event on `phase`/`status_key`, a retry on
 * the backend's `retryable` flag — never on what a string starts with, contains, or equals. The
 * same premise forbids this feature from formatting a date or a number itself (`@/i18n/formats`
 * owns that) and from fetching anything (`@/lib/chat-queries` owns the transport, D-5).
 *
 * Those are the kind of rules that hold for exactly as long as someone is watching, so they are
 * asserted here rather than in a reviewer's head. The two patterns are the ones the 6C build
 * contract names verbatim, and they run over the whole feature on every `vitest run`:
 *
 *   startsWith('  includes('  === '[A-Z]        — text inference
 *   toLocale     new Intl.    fetch(            — local formatting and local transport
 *
 * A legitimate need for any of them means the check moves, not the code: `includes(` on an array of
 * ids is not text inference, but allowing it by regex would allow it on a message body too. The
 * feature works without either today, and the exception list below is empty on purpose.
 *
 * The scan reads source text, so it also catches a violation inside a comment or a test — which is
 * intended: a commented-out `startsWith('` on a message body is a proposal to reintroduce the thing
 * this milestone removed.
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
 * is exempt — not a test, not a fixture, not a story.
 */
const EXEMPT_FILES: readonly string[] = [join('__tests__', 'no-text-inference.test.ts')]

const SCANNED_EXTENSIONS = ['.ts', '.tsx']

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
      'dispatch on a contract field — semantic_type, phase, status_key, a backend boolean — never on message text or a visible label (6C.1-6C.3)',
  },
  {
    name: 'local formatting or local transport',
    pattern: /toLocale|new Intl\.|\bfetch\(/,
    instead:
      'format through @/i18n/formats and read through @/lib/chat-queries; features/chat never formats or fetches itself (D-5)',
  },
]

/**
 * The one construct the text-inference pattern cannot tell from the thing it forbids.
 *
 * `=== '[A-Z]` reads `sendError.code === 'CHAT_RUNTIME_MODEL_NOT_CONFIGURED'` the same way it reads
 * `message.body === 'Ready'`, and the first is contract dispatch: `sendError.code` is the key
 * `CHAT_RUNTIME_SETTINGS_ROUTES` is indexed by two lines above the comparison in `ChatScreen.tsx`.
 * A backend error code is neither message text nor a visible label, which is what this rule names.
 * The guard's own doc says a legitimate need means the check moves, not the code; this is that
 * move, kept as narrow as the discrimination allows.
 *
 * Narrow means: only a `code` property or its local `code` alias, and only against an UPPER_SNAKE
 * constant. RunCard reads the nested API error's code into that alias; its control fixtures use
 * the same contract code. Neither dispatches on message text. Message text and a visible label
 * are never written that way, and `error.code === 'Ready'` stays a violation —
 * a backend contract code is not spelled in prose case. `discriminates the two` below runs both
 * arms against known samples, so widening this by accident fails.
 *
 * `features/tasks/__tests__/no-text-inference.test.ts` carries the same exception for the same
 * reason. The two guards are deliberately independent files — each exempts only itself, so a
 * shared helper would have to live in a file the scan then reads.
 */
const CONTRACT_ERROR_CODE_DISPATCH = /(?<![\w$])code === '[A-Z][A-Z0-9_]*'/gu

// Match the fetch identifier, not React Query's refetch method. A line containing both still
// fails, and no entire query callback or file is exempted from the transport/formatting scan.

/**
 * The second construct the text-inference pattern cannot tell from the thing it forbids.
 *
 * A fetch mock routes on the request's HTTP verb: `if (method === 'POST' && …)`. `=== '[A-Z]` reads
 * that the same way it reads `message.body === 'Ready'`, and an HTTP method is neither message text
 * nor a visible label — it is the transport's own contract, chosen from a closed set defined
 * outside this codebase. The guard's doc says a legitimate need means the check moves, not the
 * code; this is that move, kept as narrow as the discrimination allows.
 *
 * Narrow means: only a `method` comparison, and only against one of the seven HTTP verbs. A
 * one-file exemption was the alternative and was rejected for the reason the sibling `start` guard
 * already records — it would switch *both* patterns off for a whole file to permit five lines, and
 * the first thing through that hole would be a `toLocale` in a fixture. `method === 'Ready'` stays
 * a violation, and so does `body === 'POST'`: the verb alone does not sanction the line, the field
 * has to be the method. `discriminates the two` below runs both arms, so widening this by accident
 * fails.
 */
const HTTP_METHOD_DISPATCH = /\bmethod === '(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)'/gu

/** A line as the forbidden-pattern scan reads it: sanctioned contract dispatch removed. */
function scannableLine(line: string): string {
  return line.replace(CONTRACT_ERROR_CODE_DISPATCH, '').replace(HTTP_METHOD_DISPATCH, '')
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

describe('features/chat carries no text inference', () => {
  const files = listSourceFiles(FEATURE_ROOT)

  it('scans the whole feature', () => {
    // A scan that finds no files would pass every assertion below without reading anything.
    expect(files.length).toBeGreaterThan(50)
    expect(files.some((file) => file.endsWith(`${sep}ChatScreen.tsx`))).toBe(true)
  })

  it.each(FORBIDDEN_PATTERNS)('never $name', ({ instead, pattern }) => {
    const found = files.flatMap((file) => violations(file, pattern))

    expect(
      found,
      found.length > 0
        ? `features/chat must not ${pattern.source} — ${instead}.\n${found.join('\n')}`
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
      "if (message.body === 'Ready') return",
      "if (sendError.code === 'Ready') return",
      "if (code === 'Ready') return",
      "if (message.body === 'CONTROL_VERSION_CONFLICT') return",
      "if (errorCode === 'CONTROL_VERSION_CONFLICT') return",
      "if ($code === 'CONTROL_VERSION_CONFLICT') return",
      "if (event.label === 'PRIMARY') return",
      "body.startsWith('Re:')",
      "message.text.includes('urgent')",
      "if (method === 'Ready') return",
      "if (body === 'POST') return",
      "if (request.verb === 'POST') return",
    ])('still flags %s', (line) => {
      expect(flags(line)).toBe(true)
    })

    it.each([
      "sendError.code === 'CHAT_RUNTIME_MODEL_NOT_CONFIGURED'",
      "sendError.code === 'CHAT_RUNTIME_PROVIDER_CREDENTIALS_MISSING'",
      "if (isChatApiError(error) && error.code === 'NOT_FOUND') return null",
      "if (code === 'CONTROL_VERSION_CONFLICT') return",
      "if (code === 'INPUT_REQUEST_STALE') return",
      "if (method === 'POST' && /\\/api\\/chat\\/threads$/.test(url))",
      "expect(events.some((e) => e.method === 'POST'))",
      "if (method === 'DELETE') return",
    ])('does not flag %s', (line) => {
      expect(flags(line)).toBe(false)
    })
  })

  describe('distinguishes query refresh from raw transport', () => {
    const localTransportOrFormatting = FORBIDDEN_PATTERNS[1]!.pattern

    it.each([
      "fetch('/api/chat')",
      "window.fetch('/api/chat')",
      "globalThis.fetch('/api/chat')",
      "void enginePresetsQuery.refetch(); fetch('/api/chat')",
      'void enginePresetsQuery.refetch(); new Intl.NumberFormat()',
      'void enginePresetsQuery.refetch(); value.toLocaleString()',
    ])('still flags %s', (line) => {
      expect(localTransportOrFormatting.test(scannableLine(line))).toBe(true)
    })

    it.each(['void enginePresetsQuery.refetch()', 'await messagesQuery.refetch()'])(
      'does not flag %s',
      (line) => {
        expect(localTransportOrFormatting.test(scannableLine(line))).toBe(false)
      }
    )
  })
})
