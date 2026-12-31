import type { FastifyRequest } from 'fastify'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import {
  CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS,
  CHAT_TEST_TIMEOUT_OVERRIDE_HEADER,
  readChatTestForegroundTimeoutOverrideMs,
} from './stream'

/**
 * Unit coverage for the forced-handoff test seam (plan item 3.7 — the background-handoff /
 * re-attach acceptance test). `waitForCanonicalAgentChatReply`'s `params.timeoutMs` was already a
 * caller-supplied override that nothing in the ordinary request path used;
 * `readChatTestForegroundTimeoutOverrideMs` is the one caller that supplies it, reading an optional
 * `x-sara-chat-test-timeout-ms` request header, gated behind
 * `SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED=1` on the server process.
 *
 * This does not exercise the live end-to-end path — that requires a fully-provisioned deployment
 * with a working canonical agent runtime and background worker (see
 * `apps/web/tests/chat-handoff-nightly/handoff-reattach.spec.ts` and the nightly workflow that runs
 * it against dev-preview). What matters here, deterministically and fast: the gate is closed by
 * default, only a well-formed positive integer is honored, and the override can never exceed the
 * real 180s default — so it can only ever shorten an ordinary request's budget, never lengthen it.
 */
function fakeRequest(headers: Record<string, string | undefined>): FastifyRequest {
  return { headers } as unknown as FastifyRequest
}

describe('readChatTestForegroundTimeoutOverrideMs', () => {
  const originalEnv = process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED

  beforeEach(() => {
    delete process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED
  })

  afterEach(() => {
    if (originalEnv === undefined) {
      delete process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED
    } else {
      process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED = originalEnv
    }
  })

  it('is inert when the process-level gate is unset, even with a valid header', () => {
    const request = fakeRequest({ [CHAT_TEST_TIMEOUT_OVERRIDE_HEADER]: '3000' })
    expect(readChatTestForegroundTimeoutOverrideMs(request)).toBeUndefined()
  })

  it('is inert when the process-level gate is set to anything other than the literal "1"', () => {
    process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED = 'true'
    const request = fakeRequest({ [CHAT_TEST_TIMEOUT_OVERRIDE_HEADER]: '3000' })
    expect(readChatTestForegroundTimeoutOverrideMs(request)).toBeUndefined()
  })

  it('returns the header value in milliseconds when the gate is on and the header is a positive integer', () => {
    process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED = '1'
    const request = fakeRequest({ [CHAT_TEST_TIMEOUT_OVERRIDE_HEADER]: '3000' })
    expect(readChatTestForegroundTimeoutOverrideMs(request)).toBe(3000)
  })

  it('is undefined when the gate is on but no header is present — the ordinary request path', () => {
    process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED = '1'
    const request = fakeRequest({})
    expect(readChatTestForegroundTimeoutOverrideMs(request)).toBeUndefined()
  })

  it.each(['0', '-100', 'abc', '3000ms', '3.5', ''])(
    'rejects a malformed or non-positive header value %j',
    (value) => {
      process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED = '1'
      const request = fakeRequest({ [CHAT_TEST_TIMEOUT_OVERRIDE_HEADER]: value })
      expect(readChatTestForegroundTimeoutOverrideMs(request)).toBeUndefined()
    }
  )

  it('can only ever shorten the budget: a header above the real default is clamped down to it, never extended', () => {
    process.env.SARA_CHAT_TEST_TIMEOUT_OVERRIDE_ENABLED = '1'
    const request = fakeRequest({
      [CHAT_TEST_TIMEOUT_OVERRIDE_HEADER]: String(
        CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS + 1_000_000
      ),
    })
    expect(readChatTestForegroundTimeoutOverrideMs(request)).toBe(
      CHAT_TEST_TIMEOUT_OVERRIDE_DEFAULT_MS
    )
  })
})
