/**
 * The transport now preserves the HTTP status and the error envelope, and this is what that buys:
 * a denial that reads as a denial. Before the change every failed read arrived as a bare `Error`
 * and the screen could only ever say "something went wrong".
 */

import { describe, expect, it } from 'vitest'

import { ChatApiRequestError } from '@/lib/chat-queries'

import { isForbiddenError, isUnansweredRead, toChatAppError } from '../api-errors'

describe('naming a transport failure', () => {
  it('reads a denial off the status when the body named nothing', () => {
    const error = toChatAppError(new ChatApiRequestError('Forbidden', 403, null))

    expect(error.code).toBe('HTTP_403')
    expect(isForbiddenError(error)).toBe(true)
  })

  it('reads a server fault off the status, and does not call it a denial', () => {
    const error = toChatAppError(new ChatApiRequestError('Boom', 500, null))

    expect(error.code).toBe('HTTP_500')
    expect(isForbiddenError(error)).toBe(false)
    /* A 5xx is the one class the transport marks retryable on its own. */
    expect(error.retryable).toBe(true)
  })

  it('prefers the code the backend named over the status it arrived with', () => {
    const error = toChatAppError(
      new ChatApiRequestError('Denied', 400, {
        error: { code: 'CHAT_THREAD_ACCESS_DENIED', message: 'Denied', retryable: false },
      })
    )

    expect(error.code).toBe('CHAT_THREAD_ACCESS_DENIED')
    expect(isForbiddenError(error)).toBe(true)
  })

  it('falls back to the status when the body carried a message but no code', () => {
    const error = toChatAppError(new ChatApiRequestError('Nope', 403, { message: 'Nope' }))

    expect(error.code).toBe('HTTP_403')
    expect(isForbiddenError(error)).toBe(true)
  })

  it('still normalises something that never went through the transport', () => {
    expect(toChatAppError(new Error('offline')).code).toBe('UNKNOWN_ERROR')
    expect(isForbiddenError(null)).toBe(false)
  })

  it('addresses the catalogue by code', () => {
    expect(toChatAppError(new ChatApiRequestError('Forbidden', 403, null)).messageKey).toBe(
      'errors.HTTP_403'
    )
  })
})

describe('a read nobody answered', () => {
  const workspace = (cause: unknown) => new Error('Tenant context missing for authenticated user.', { cause })

  it('is an outage or a fault, also behind the workspace read', () => {
    for (const error of [new TypeError('Load failed'), Object.assign(new Error(), { name: 'RequestTimeoutError' }),
      new ChatApiRequestError('Unavailable', 503, null), new ChatApiRequestError('Boom', 500, null),
      workspace(new TypeError('Load failed')), workspace({ status: 502 })]) {
      expect(isUnansweredRead(error)).toBe(true)
    }
  })

  it('is never an answer about access, nor anything unknown', () => {
    for (const error of [401, 403, 404].flatMap(status =>
      [new ChatApiRequestError('No', status, null), workspace({ status })]).concat([
      new ChatApiRequestError('Denied', 400, { error: { code: 'CHAT_THREAD_ACCESS_DENIED', message: 'Denied' } }),
      workspace(undefined), new Error('Not signed in')])) {
      expect(isUnansweredRead(error)).toBe(false)
    }
    expect(isUnansweredRead(null)).toBe(false)
  })
})
