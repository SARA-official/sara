import { describe, expect, it } from 'vitest'
import { sanitizeActivityMetadata, sanitizeActivityRoute } from './privacy'

describe('activity privacy', () => {
  it('keeps only semantic route parameters', () => {
    expect(
      sanitizeActivityRoute('/tasks?task=task-1&q=secret&sort=due&page=2&view=board&token=x')
    ).toBe('/tasks?task=task-1&view=board')
  })

  it('preserves authorized approval identifiers without exposing other query values', () => {
    expect(
      sanitizeActivityRoute(
        '/approvals?status=approved&approval=approval-1&token=secret&redirect=https://evil.test'
      )
    ).toBe('/approvals?approval=approval-1')
  })

  it('removes forbidden content keys recursively', () => {
    expect(
      sanitizeActivityMetadata({
        active_duration_ms: 12,
        nested: { content: 'private', status: 'done' },
        transcript: 'private',
      })
    ).toEqual({ active_duration_ms: 12, nested: { status: 'done' } })
  })
})
