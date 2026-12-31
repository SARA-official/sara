import { describe, expect, it } from 'vitest'
import {
  redactSensitiveErrorMessage,
  redactSensitiveForLog,
  redactSensitiveForPersistence,
  redactSensitiveText,
} from './SensitiveLogRedaction'

describe('SensitiveLogRedaction', () => {
  it('redacts OAuth token fields from text', () => {
    const text =
      'Token refresh failed: {"access_token":"ya29.secret","refresh_token":"1//refresh","client_secret":"client-secret"}'

    const redacted = redactSensitiveText(text)

    expect(redacted).toContain('"access_token":"[redacted]"')
    expect(redacted).toContain('"refresh_token":"[redacted]"')
    expect(redacted).toContain('"client_secret":"[redacted]"')
    expect(redacted).not.toContain('ya29.secret')
    expect(redacted).not.toContain('1//refresh')
    expect(redacted).not.toContain('client-secret')
  })

  it('redacts bearer tokens and JWT-shaped values', () => {
    const redacted = redactSensitiveText(
      'Authorization: Bearer abcdefghijklmnopqrstuvwxyz eyJabc1234567890.eyJdef1234567890.sig1234567890'
    )

    expect(redacted).toContain('Bearer [redacted]')
    expect(redacted).not.toContain('abcdefghijklmnopqrstuvwxyz')
    expect(redacted).not.toContain('eyJabc1234567890')
  })

  it('redacts connector API credential keys in objects and text', () => {
    const value = {
      api_key: 'generic-api-secret',
      'x-api-key': 'header-api-secret',
      DOLAPIKEY: 'dolibarr-api-secret',
      api_token: 'query-api-secret',
      nested: 'DOLAPIKEY=dolibarr-text-secret',
    }

    const serialized = JSON.stringify(redactSensitiveForLog(value))
    const text = redactSensitiveText(
      '{"api_key":"generic-text-secret","x-api-key":"header-text-secret","DOLAPIKEY":"dolibarr-json-secret"}'
    )

    for (const secret of [
      'generic-api-secret',
      'header-api-secret',
      'dolibarr-api-secret',
      'query-api-secret',
      'dolibarr-text-secret',
      'generic-text-secret',
      'header-text-secret',
      'dolibarr-json-secret',
    ]) {
      expect(serialized).not.toContain(secret)
      expect(text).not.toContain(secret)
    }
  })

  it('redacts sensitive object keys and error messages', () => {
    const error = new Error('invalid_grant refresh_token=refresh-secret')
    ;(error as Error & { response?: unknown }).response = {
      data: {
        access_token: 'access-secret',
        nested: { client_secret: 'client-secret' },
      },
    }

    const redacted = redactSensitiveForLog(error) as Record<string, unknown>
    const serialized = JSON.stringify(redacted)

    expect(redacted.message).toBe('invalid_grant refresh_token=[redacted]')
    expect(serialized).not.toContain('access-secret')
    expect(serialized).not.toContain('client-secret')
    expect(serialized).not.toContain('refresh-secret')
  })

  it('returns a redacted plain error message for UI-facing diagnostics', () => {
    const message = redactSensitiveErrorMessage(
      new Error('failed with {"refresh_token":"refresh-secret"}')
    )

    expect(message).toBe('failed with {"refresh_token":"[redacted]"}')
  })

  it('preserves deep persistence content while diagnostic logs retain their depth limit', () => {
    let value: unknown = {
      fact: 'The spare key is in the blue drawer.',
      api_key: 'deep-api-secret',
      note: 'Authorization: Bearer abcdefghijklmnopqrstuvwxyz',
    }
    let expected: unknown = {
      fact: 'The spare key is in the blue drawer.',
      api_key: '[redacted]',
      note: 'Authorization: Bearer [redacted]',
    }
    for (let depth = 0; depth < 64; depth += 1) {
      value = { nested: [value] }
      expected = { nested: [expected] }
    }

    expect(redactSensitiveForPersistence(value)).toEqual(expected)
    expect(JSON.stringify(redactSensitiveForPersistence(value))).not.toContain('[max-depth]')
    expect(redactSensitiveForLog(value)).toEqual({
      nested: [{ nested: [{ nested: [{ nested: '[max-depth]' }] }] }],
    })
  })

  it('preserves JSON wire semantics, repeated references and the existing bigint encoding', () => {
    const shared = { fact: 'Bring the notebook.', optional: undefined }
    const value = {
      first: shared,
      second: shared,
      optional: undefined,
      values: [undefined, Number.NaN, Infinity, 42n],
      at: new Date('2026-09-10T10:00:00.000Z'),
    }
    const wireValue = JSON.parse(
      JSON.stringify(value, (_key, nested: unknown) =>
        typeof nested === 'bigint' ? nested.toString() : nested
      )
    )

    expect(redactSensitiveForPersistence(value)).toEqual(wireValue)
    expect(redactSensitiveForPersistence(undefined)).toBeNull()
    expect(redactSensitiveForPersistence(null)).toBeNull()
  })

  it('preserves own JSON prototype-named keys and redacts their descendants', () => {
    const value: unknown = JSON.parse(
      '{"__proto__":{"fact":"Keep this fact","password":"hidden"},"constructor":"ordinary"}'
    )
    const output = redactSensitiveForPersistence(value)

    expect(JSON.stringify(output)).toBe(
      '{"__proto__":{"fact":"Keep this fact","password":"[redacted]"},"constructor":"ordinary"}'
    )
    expect(Object.getPrototypeOf(output)).toBe(Object.prototype)
  })

  it('retains and redacts Error diagnostics and nested details without persistence truncation', () => {
    const error = Object.assign(new Error('refresh_token=refresh-secret'), {
      detail: { a: { b: { c: { d: { e: { fact: 'Still present', secret: 'hidden' } } } } } },
    })
    const output = redactSensitiveForPersistence(error)
    const serialized = JSON.stringify(output)

    expect(output).toMatchObject({ name: 'Error', message: 'refresh_token=[redacted]' })
    expect(serialized).toContain('Still present')
    expect(serialized).not.toContain('refresh-secret')
    expect(serialized).not.toContain('hidden')
    expect(serialized).not.toContain('[max-depth]')
  })

  it('fails explicitly without leaking content for cycles and failed serialization', () => {
    const cycle: Record<string, unknown> = { fact: 'source text must not enter the error' }
    cycle.self = cycle
    const error = Object.assign(new Error('secret source text'), { detail: cycle })
    const selfError = new Error('secret source text') as Error & { self?: Error }
    selfError.self = selfError
    const throwing = {
      toJSON() {
        throw new Error('authorization=secret source text')
      },
    }

    for (const value of [cycle, error, selfError, throwing]) {
      expect(() => redactSensitiveForPersistence(value)).toThrow(
        new TypeError('Sensitive persistence payload cannot be represented as JSON.')
      )
    }
  })
})
