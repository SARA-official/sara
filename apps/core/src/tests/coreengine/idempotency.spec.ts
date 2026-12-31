import { expect, test } from 'vitest'
import {
  buildInProgressIdempotencyResult,
  isIdempotencyRequired,
} from '../../coreengine/idempotency/idempotencyStore'

test('idempotency requirement matrix is enforced by source', () => {
  expect(isIdempotencyRequired('chat')).toBe(true)
  expect(isIdempotencyRequired('automation')).toBe(true)
  expect(isIdempotencyRequired('agent')).toBe(true)
  expect(isIdempotencyRequired('ui')).toBe(false)
})

test('in-progress idempotency result returns deterministic guard payload', () => {
  const result = buildInProgressIdempotencyResult('trace-123', 'confirm')

  expect(result.gate).toBe('confirm')
  expect(result.execution.status).toBe('queued')
  expect(result.execution.mutation_count).toBe(0)
  expect(result.trace_id).toBe('trace-123')
  expect(result.errors.length).toBe(1)
  expect(result.errors[0]?.code).toBe('IDEMPOTENCY_IN_PROGRESS')
})
