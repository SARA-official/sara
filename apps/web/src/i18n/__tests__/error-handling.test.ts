import { afterEach, describe, expect, it, vi } from 'vitest'
import { createIntlErrorHandlers } from '../error-handling'

const missingError = { code: 'MISSING_MESSAGE', message: 'Missing example.missing' }

describe('shared intl error handling', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('returns the full key and logs the full error in development', () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const handlers = createIntlErrorHandlers(
      { example: { missing: 'English fallback' } },
      'development'
    )

    handlers.onError(missingError)
    expect(
      handlers.getMessageFallback({ error: missingError, namespace: 'example', key: 'missing' })
    ).toBe('example.missing')
    expect(error).toHaveBeenCalledWith('[i18n]', missingError)
  })

  it('returns the English fallback in production', () => {
    const handlers = createIntlErrorHandlers(
      { example: { missing: 'English fallback' } },
      'production'
    )

    expect(
      handlers.getMessageFallback({ error: missingError, namespace: 'example', key: 'missing' })
    ).toBe('English fallback')
  })
})
