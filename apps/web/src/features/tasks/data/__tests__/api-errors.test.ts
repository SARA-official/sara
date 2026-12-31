/**
 * A denial has to survive the transport, or "forbidden is not empty" is unenforceable.
 */

import { describe, expect, it } from 'vitest'

import { TaskApiRequestError } from '@/lib/api/tasks'

import { errorMessagesEn as enErrors } from '@/i18n/error-catalogues'
import { FALLBACK_ERROR_MESSAGE_KEY, isForbiddenError, toTaskAppError } from '../api-errors'

describe('toTaskAppError', () => {
  it('reads the code the backend named', () => {
    const error = new TaskApiRequestError('Forbidden', 403, {
      error: { code: 'TASK_UNAUTHORIZED', message: 'Unauthorized', retryable: false },
    })

    expect(toTaskAppError(error).code).toBe('TASK_UNAUTHORIZED')
  })

  it('falls back to the status when the body named nothing', () => {
    const error = new TaskApiRequestError('Forbidden', 403, { message: 'nope' })

    expect(toTaskAppError(error).code).toBe('HTTP_403')
  })

  it('falls back to the status when there was no body at all', () => {
    expect(toTaskAppError(new TaskApiRequestError('Server error', 500, null)).code).toBe('HTTP_500')
  })

  it('normalises anything else', () => {
    expect(toTaskAppError(new Error('boom')).code).toBeTruthy()
  })
})

describe('isForbiddenError', () => {
  it('recognises a denial, however it was named', () => {
    expect(isForbiddenError(toTaskAppError(new TaskApiRequestError('', 403, null)))).toBe(true)
  })

  it('does not mistake a fault for a denial', () => {
    expect(isForbiddenError(toTaskAppError(new TaskApiRequestError('', 500, null)))).toBe(false)
    expect(isForbiddenError(null)).toBe(false)
  })
})

/**
 * A key with no sentence behind it is what next-intl prints verbatim.
 *
 * The catalogue is read here rather than listed, so these are assertions about the shipped file:
 * a code it carries keeps its own sentence, and a code it does not carry gets the generic one
 * instead of appearing on screen as `errors.HTTP_502`.
 */
describe('the message key a failure is rendered with', () => {
  it('keeps the code’s own key when the catalogue has a sentence for it', () => {
    const error = toTaskAppError(new TaskApiRequestError('Forbidden', 403, null))

    expect(error.messageKey).toBe('errors.HTTP_403')
    expect(Object.keys(enErrors)).toContain('HTTP_403')
  })

  it.each([401, 404, 409, 429, 502, 503])(
    'has a sentence for the %i the transport can hand it',
    (status) => {
      const error = toTaskAppError(new TaskApiRequestError('', status, null))

      expect(error.messageKey).toBe(`errors.HTTP_${status}`)
      const sentence = (enErrors as Record<string, string>)[`HTTP_${status}`]
      expect(sentence).toBeTruthy()
      // A sentence, not a key: it says something, and it is not the key spelled out.
      expect(sentence).not.toMatch(/^errors\./)
      expect(sentence!.length).toBeGreaterThan(20)
    }
  )

  it('falls back to the generic sentence for a code nobody wrote one for', () => {
    /* Fastify really sends this one, and the reader was shown it letter for letter. */
    const error = toTaskAppError(
      new TaskApiRequestError('Body cannot be empty', 400, {
        error: {
          code: 'FST_ERR_CTP_EMPTY_JSON_BODY',
          message: 'Body cannot be empty when content-type is set to application/json',
          retryable: false,
        },
      })
    )

    // The code is preserved for logs; only what is rendered falls back.
    expect(error.code).toBe('FST_ERR_CTP_EMPTY_JSON_BODY')
    expect(error.messageKey).toBe(FALLBACK_ERROR_MESSAGE_KEY)
    expect(Object.keys(enErrors)).toContain('UNKNOWN')
  })

  it('falls back for an HTTP status the catalogue does not cover either', () => {
    expect(toTaskAppError(new TaskApiRequestError('', 418, null)).messageKey).toBe(
      FALLBACK_ERROR_MESSAGE_KEY
    )
  })
})
