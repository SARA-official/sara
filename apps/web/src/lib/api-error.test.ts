import { describe, expect, it } from 'vitest'

import { extractApiErrorMessage } from './api-error'

describe('extractApiErrorMessage', () => {
  it('reads the standard nested Core error envelope', () => {
    expect(
      extractApiErrorMessage({
        error: {
          code: 'FST_ERR_VALIDATION',
          message: 'body/upload_draft_ids must NOT have more than 50 items',
        },
      })
    ).toBe('body/upload_draft_ids must NOT have more than 50 items')
  })

  it('keeps compatibility with top-level and string errors', () => {
    expect(extractApiErrorMessage({ message: 'Top-level failure' })).toBe('Top-level failure')
    expect(extractApiErrorMessage({ error: 'String failure' })).toBe('String failure')
    expect(extractApiErrorMessage(null, 'Fallback failure')).toBe('Fallback failure')
  })
})
