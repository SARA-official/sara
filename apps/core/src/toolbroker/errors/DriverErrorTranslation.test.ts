import { describe, expect, it } from 'vitest'
import {
  driverErrorSqlstate,
  isStatementTimeoutError,
  translateDriverError,
} from './DriverErrorTranslation'

function driverError(code: string, message = 'raw driver text'): Error & { code: string } {
  return Object.assign(new Error(message), { code })
}

/**
 * One case per SQLSTATE in the doc-53C inventory. The sentence is asserted verbatim because it is a
 * model-facing contract, not a log line: it is what SARA repeats to the human when a read fails.
 */
const CASES: ReadonlyArray<{
  sqlstate: string
  error_class: string
  message: string
  retryable: boolean
}> = [
  {
    sqlstate: '57014',
    error_class: 'READ_TIME_BUDGET_EXCEEDED',
    message:
      'The read exceeded its time budget before results were ready. This does not establish an empty result. Preserve the requested scope and ordering intent; a smaller result count may still require ranking the full population. Narrow only with a user-supplied selector or after clarifying the intended scope, and disclose any scope change. A narrower read is not guaranteed to succeed.',
    retryable: false,
  },
  {
    sqlstate: '22025',
    error_class: 'READ_QUERY_MALFORMED',
    message:
      'The search terms could not be turned into a valid query. Try the same request with plain words and no punctuation or wildcards.',
    retryable: false,
  },
  {
    sqlstate: '2201B',
    error_class: 'READ_QUERY_MALFORMED',
    message:
      'The search terms could not be turned into a valid query. Try the same request with plain words and no punctuation or wildcards.',
    retryable: false,
  },
  {
    sqlstate: '22P02',
    error_class: 'READ_QUERY_MALFORMED',
    message:
      'The search terms could not be turned into a valid query. Try the same request with plain words and no punctuation or wildcards.',
    retryable: false,
  },
  {
    sqlstate: '40001',
    error_class: 'READ_CONTENTION',
    message:
      'The read collided with concurrent writes and was rolled back. The same request should succeed on a second attempt.',
    retryable: true,
  },
  {
    sqlstate: '40P01',
    error_class: 'READ_CONTENTION',
    message:
      'The read collided with concurrent writes and was rolled back. The same request should succeed on a second attempt.',
    retryable: true,
  },
  {
    sqlstate: '53300',
    error_class: 'READ_CAPACITY_EXHAUSTED',
    message:
      'The data store was temporarily out of capacity for this read. The same request should succeed shortly.',
    retryable: true,
  },
  {
    sqlstate: '53200',
    error_class: 'READ_CAPACITY_EXHAUSTED',
    message:
      'The data store was temporarily out of capacity for this read. The same request should succeed shortly.',
    retryable: true,
  },
  {
    sqlstate: '53100',
    error_class: 'READ_CAPACITY_EXHAUSTED',
    message:
      'The data store was temporarily out of capacity for this read. The same request should succeed shortly.',
    retryable: true,
  },
  {
    sqlstate: '08006',
    error_class: 'READ_CONNECTION_LOST',
    message:
      'The connection to the data store dropped mid-read. The same request should succeed on a second attempt.',
    retryable: true,
  },
  {
    sqlstate: '08003',
    error_class: 'READ_CONNECTION_LOST',
    message:
      'The connection to the data store dropped mid-read. The same request should succeed on a second attempt.',
    retryable: true,
  },
  {
    sqlstate: '57P01',
    error_class: 'READ_CONNECTION_LOST',
    message:
      'The connection to the data store dropped mid-read. The same request should succeed on a second attempt.',
    retryable: true,
  },
  {
    sqlstate: '42501',
    error_class: 'READ_NOT_PERMITTED',
    message:
      'This read is not permitted for the current identity. Use a capability you hold, or tell the human what is missing.',
    retryable: false,
  },
  {
    sqlstate: '42703',
    error_class: 'READ_INTERNAL_DEFECT',
    message:
      'This read hit an internal defect and cannot be repaired by rephrasing. Report it to the human rather than retrying.',
    retryable: false,
  },
  {
    sqlstate: '42883',
    error_class: 'READ_INTERNAL_DEFECT',
    message:
      'This read hit an internal defect and cannot be repaired by rephrasing. Report it to the human rather than retrying.',
    retryable: false,
  },
  {
    sqlstate: '42P01',
    error_class: 'READ_INTERNAL_DEFECT',
    message:
      'This read hit an internal defect and cannot be repaired by rephrasing. Report it to the human rather than retrying.',
    retryable: false,
  },
]

describe('translateDriverError', () => {
  for (const expected of CASES) {
    it(`translates SQLSTATE ${expected.sqlstate} into ${expected.error_class}`, () => {
      const translated = translateDriverError(driverError(expected.sqlstate))
      expect(translated).not.toBeNull()
      expect(translated?.error_class).toBe(expected.error_class)
      expect(translated?.message).toBe(expected.message)
      expect(translated?.retryable).toBe(expected.retryable)
      expect(driverErrorSqlstate(driverError(expected.sqlstate))).toBe(expected.sqlstate)
    })

    it(`never quotes the driver text for SQLSTATE ${expected.sqlstate}`, () => {
      const translated = translateDriverError(
        driverError(expected.sqlstate, 'canceling statement due to statement timeout')
      )
      expect(translated?.message).not.toContain('canceling statement')
      expect(translated?.message).not.toContain(expected.sqlstate)
    })
  }

  it('never marks a 42-class defect retryable at any layer', () => {
    for (const sqlstate of ['42703', '42883', '42P01']) {
      expect(translateDriverError(driverError(sqlstate))?.retryable).toBe(false)
    }
  })

  it('separates a permission grant from a missing column despite the shared 42 class', () => {
    expect(translateDriverError(driverError('42501'))?.error_class).toBe('READ_NOT_PERMITTED')
    expect(translateDriverError(driverError('42703'))?.error_class).toBe('READ_INTERNAL_DEFECT')
  })

  it('falls back to the shared statement-timeout probe when the SQLSTATE was lost', () => {
    const withoutCode = new Error('canceling statement due to statement timeout')
    expect(isStatementTimeoutError(withoutCode)).toBe(true)
    expect(translateDriverError(withoutCode)?.error_class).toBe('READ_TIME_BUDGET_EXCEEDED')
    expect(driverErrorSqlstate(withoutCode)).toBeNull()
  })

  it('leaves an unrecognised failure to the caller rather than inventing a class', () => {
    expect(translateDriverError(new Error('socket hang up'))).toBeNull()
    expect(translateDriverError(driverError('PROVIDER_REQUEST_FAILED'))).toBeNull()
    expect(translateDriverError(null)).toBeNull()
  })
})
