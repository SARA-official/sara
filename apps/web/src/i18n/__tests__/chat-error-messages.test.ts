import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'

import deMessages from '../../../messages/de/errors.json'
import enMessages from '../../../messages/en/errors.json'

/**
 * Chat renders a failed step as `t(\`errors.${code}\`)` — one catalogue message, never a sentence
 * assembled from the backend's English prose. A code the backend can emit but the catalogue does not
 * carry therefore reaches the reader as the literal string `errors.CHAT_SOMETHING`.
 *
 * The codes are read out of the chat routes rather than restated here, because a list maintained by
 * hand would go stale in exactly the situation this test exists to catch.
 */
const CHAT_ROUTES = join(__dirname, '../../../../core/src/routes/chat')
const CHAT_ROUTE_FILES = ['stream.ts', 'threadSchemas.ts']

function emittedChatErrorCodes(): string[] {
  const codes = new Set<string>()
  for (const file of CHAT_ROUTE_FILES) {
    const source = readFileSync(join(CHAT_ROUTES, file), 'utf8')
    /* Both shapes the routes use: the `error_code:` field of an SSE payload, and the
       `SOMETHING_CODE: ErrorCode = '…'` constants the stream forwards. */
    const emitted = /(?:error_code|_CODE)(?:\s*:\s*ErrorCode)?\s*[:=]\s*'([A-Z][A-Z0-9_]+)'/gu
    for (const match of source.matchAll(emitted)) {
      codes.add(match[1])
    }
  }
  return [...codes].sort()
}

describe('chat runtime error messages', () => {
  it('carries a message in both locales for every code the chat routes emit', () => {
    const codes = emittedChatErrorCodes()

    /* A scan that found nothing would pass every assertion below without testing anything. */
    expect(codes.length).toBeGreaterThan(0)
    expect(codes).toContain('CHAT_STREAM_INTERRUPTED')
    expect(codes).toContain('CHAT_STEP_UPSTREAM_UNAVAILABLE')

    const missingEnglish = codes.filter((code) => !(code in enMessages))
    const missingGerman = codes.filter((code) => !(code in deMessages))

    expect(missingEnglish).toEqual([])
    expect(missingGerman).toEqual([])
  })

  it('distinguishes a failed step from a reply that was cut off', () => {
    /* The step codes exist because they say something the interruption message does not: the reply
       itself survived. If they ever collapse back onto the same sentence the distinction is gone. */
    for (const messages of [enMessages, deMessages]) {
      const catalogue = messages as Record<string, string>
      for (const code of [
        'CHAT_STEP_FAILED',
        'CHAT_STEP_TIMED_OUT',
        'CHAT_STEP_UPSTREAM_UNAVAILABLE',
      ]) {
        expect(catalogue[code]?.length ?? 0, code).toBeGreaterThan(0)
        expect(catalogue[code], code).not.toBe(catalogue.CHAT_STREAM_INTERRUPTED)
      }
    }
  })

  it('keeps the two locales on the same key set', () => {
    expect(Object.keys(enMessages).sort()).toEqual(Object.keys(deMessages).sort())
  })
})
