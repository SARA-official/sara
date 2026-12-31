import {
  ERROR_CODE_PATTERN,
  RUNTIME_EVENT_PHASES,
  STATUS_KEYS,
  STATUS_TONE,
  UNKNOWN_ERROR_CODE,
  errorMessageKey,
  isApiErrorEnvelope,
  isErrorCode,
  isRuntimeEvent,
  isRuntimeEventPhase,
  isUiLocale,
  isValidTimeZone,
  normalizeBrowserLocale,
} from '@sara/contracts'
import { describe, expect, it } from 'vitest'

import { normalizeApiError } from '../api-error'

describe('normalizeApiError', () => {
  it('maps every canonical envelope field', () => {
    const result = normalizeApiError({
      error: {
        code: 'TASK_NOT_FOUND',
        message: 'Task 42 was not found',
        field: 'task_id',
        params: { taskId: 42, selected: false, optional: null },
        retryable: true,
      },
      trace_id: 'trace-123',
    })

    expect(result).toEqual({
      code: 'TASK_NOT_FOUND',
      messageKey: 'errors.TASK_NOT_FOUND',
      params: { taskId: 42, selected: false, optional: null },
      field: 'task_id',
      retryable: true,
      traceId: 'trace-123',
      diagnosticMessage: 'Task 42 was not found',
    })
  })

  it('preserves the code from a legacy nested-partial error', () => {
    expect(
      normalizeApiError({ error: { message: 'Invalid task', code: 'TASK_INVALID' } })
    ).toMatchObject({
      code: 'TASK_INVALID',
      messageKey: 'errors.TASK_INVALID',
      retryable: false,
      diagnosticMessage: 'Invalid task',
    })
  })

  it('uses UNKNOWN_ERROR for a legacy nested-partial error without a code', () => {
    expect(normalizeApiError({ error: { message: 'Nested failure' } })).toMatchObject({
      code: UNKNOWN_ERROR_CODE,
      messageKey: 'errors.UNKNOWN_ERROR',
      retryable: false,
      diagnosticMessage: 'Nested failure',
    })
  })

  it('normalizes a legacy flat string error', () => {
    expect(
      normalizeApiError({ error: 'Flat failure', details: { reason: 'legacy' } })
    ).toMatchObject({
      code: UNKNOWN_ERROR_CODE,
      diagnosticMessage: 'Flat failure',
      retryable: false,
    })
  })

  it('preserves a stable sibling code from a legacy flat string error', () => {
    expect(normalizeApiError({ error: 'Flat failure', code: 'CONTACT_NOT_FOUND' })).toMatchObject({
      code: 'CONTACT_NOT_FOUND',
      messageKey: 'errors.CONTACT_NOT_FOUND',
      diagnosticMessage: 'Flat failure',
      retryable: false,
    })
  })

  it('normalizes a legacy message-only error', () => {
    expect(normalizeApiError({ message: 'Message-only failure' })).toMatchObject({
      code: UNKNOWN_ERROR_CODE,
      diagnosticMessage: 'Message-only failure',
      retryable: false,
    })
  })

  it('derives a retryable HTTP_500 fallback', () => {
    expect(normalizeApiError(null, 500)).toMatchObject({
      code: 'HTTP_500',
      messageKey: 'errors.HTTP_500',
      retryable: true,
    })
  })

  it('derives a non-retryable HTTP_404 fallback', () => {
    expect(normalizeApiError(null, 404)).toMatchObject({
      code: 'HTTP_404',
      messageKey: 'errors.HTTP_404',
      retryable: false,
    })
  })

  it.each([
    null,
    undefined,
    '',
    0,
    [],
    {},
    { error: null },
    { error: {} },
    { error: { code: 123 } },
    { error: { code: 'BAD_PARAMS', message: 'Bad params', params: 'invalid', retryable: false } },
    { error: { code: 'BAD_TRACE', message: 'Bad trace', retryable: false }, trace_id: 123 },
  ])('returns a valid AppError without throwing for malformed input %#', (payload) => {
    expect(() => normalizeApiError(payload)).not.toThrow()
    expect(normalizeApiError(payload)).toMatchObject({
      code: expect.any(String),
      messageKey: expect.stringMatching(/^errors\./u),
      params: expect.any(Object),
      retryable: expect.any(Boolean),
      diagnosticMessage: expect.any(String),
    })
  })

  it('uses canonical precedence when legacy top-level fields also exist', () => {
    expect(
      normalizeApiError({
        error: {
          code: 'CANONICAL',
          message: 'Canonical diagnostic',
          retryable: true,
        },
        message: 'Legacy message-only diagnostic',
        details: 'legacy flat detail',
      })
    ).toMatchObject({
      code: 'CANONICAL',
      diagnosticMessage: 'Canonical diagnostic',
      retryable: true,
    })
  })
})

describe('shared error and locale contracts', () => {
  it('validates stable language-neutral ErrorCode values', () => {
    expect(ERROR_CODE_PATTERN.test('CONTACT_NOT_FOUND')).toBe(true)
    expect(isErrorCode('CONTACT_NOT_FOUND')).toBe(true)
    expect(isErrorCode('UNKNOWN_ERROR')).toBe(true)

    for (const value of [null, 42, '', 'contact_not_found', 'CONTACT', '_CONTACT_NOT_FOUND']) {
      expect(isErrorCode(value)).toBe(false)
    }
  })

  it('defines every runtime event phase and rejects invalid event shapes', () => {
    expect(RUNTIME_EVENT_PHASES).toEqual(['started', 'running', 'completed', 'errored'])
    for (const phase of RUNTIME_EVENT_PHASES) {
      expect(isRuntimeEventPhase(phase)).toBe(true)
      expect(isRuntimeEvent({ status_key: 'running', phase, state: 'active' })).toBe(true)
    }

    for (const value of [
      null,
      [],
      { status_key: 1, phase: 'running', state: 'active' },
      { status_key: 'running', phase: 'unknown', state: 'active' },
      { status_key: 'running', phase: 'running', state: null },
    ]) {
      expect(isRuntimeEvent(value)).toBe(false)
    }
    expect(isRuntimeEventPhase('unknown')).toBe(false)
  })

  it('never assigns the destructive danger tone to a status', () => {
    for (const status of STATUS_KEYS) {
      expect(STATUS_TONE[status]).not.toBe('danger')
    }
    expect(STATUS_TONE.blocked).toBe('attention')
    expect(STATUS_TONE.failed).toBe('attention')
  })

  it('builds error translation keys and recognises canonical envelopes safely', () => {
    expect(errorMessageKey('TASK_NOT_FOUND')).toBe('errors.TASK_NOT_FOUND')
    expect(
      isApiErrorEnvelope({ error: { code: 'VALID', message: 'Diagnostic', retryable: false } })
    ).toBe(true)

    for (const value of [null, undefined, [], 0, 'error', { error: 'some string' }]) {
      expect(isApiErrorEnvelope(value)).toBe(false)
    }
  })

  it('normalizes supported browser locales by quality and case', () => {
    expect(normalizeBrowserLocale('de-AT,de;q=0.9,en;q=0.8')).toBe('de')
    expect(normalizeBrowserLocale('en-US,en;q=0.9')).toBe('en')
    expect(normalizeBrowserLocale('FR-fr;q=1, DE-at;q=0.8')).toBe('de')
    expect(normalizeBrowserLocale('de;q=0.4,en;q=0.9')).toBe('en')
    expect(normalizeBrowserLocale('de;q=malformed,en;q=0.8')).toBe('en')
    expect(normalizeBrowserLocale('fr-FR')).toBeNull()
    expect(normalizeBrowserLocale(null)).toBeNull()
    expect(isUiLocale('en')).toBe(true)
    expect(isUiLocale('fr')).toBe(false)
  })

  it('validates IANA time zones without throwing', () => {
    expect(isValidTimeZone('Europe/Vienna')).toBe(true)
    expect(isValidTimeZone('Not/AZone')).toBe(false)
    expect(() => isValidTimeZone(null)).not.toThrow()
  })
})
