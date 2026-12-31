import { describe, expect, it } from 'vitest'
import { DatabaseError } from 'pg'
import { ToolBrokerError } from '../../../../toolbroker/errors/ToolBrokerError'
import {
  parseCanonicalAgentToolError,
  toCanonicalAgentToolErrorEnvelope,
} from '../contracts/errors'
import {
  normalizeExecutorError,
  formatStructuredError,
  formatStructuredErrorWithDerivedRecovery,
  executionError,
  workGateRequiredCorrectionError,
} from './errors'

describe('formatStructuredErrorWithDerivedRecovery', () => {
  it('accepts a closed recovery code and emits only its derived token', () => {
    expect(
      JSON.parse(
        formatStructuredErrorWithDerivedRecovery({
          error_code: 'NOT_FOUND',
          message: 'Read a record before expanding it.',
          recovery_code: 'record_read_required',
          runtime_retryable: false,
          planner_retryable: true,
        })
      )
    ).toMatchObject({
      recovery: {
        schema: 'sara.canonical-agent-tool-recovery.v1',
        code: 'record_read_required',
        strategy: 'read_a_record_before_expanding_it',
        automatic: false,
      },
    })
  })
})

describe('workGateRequiredCorrectionError', () => {
  it('preserves exact authorized WorkGate refs through the canonical model error projection', () => {
    const safeDetails = {
      status: 'available' as const,
      taskRef: 'task:11111111-1111-4111-8111-111111111111',
      delegationRef: 'delegation:22222222-2222-4222-8222-222222222222',
      taskStatus: 'in_progress',
      expectedTaskUpdatedAtExact: '2026-10-08T09:00:00.123456Z',
      authorizedRoles: ['responsible'],
      definitionOfDoneCriterionRefs: ['delegation_dod:22222222-2222-4222-8222-222222222222:0'],
      evidenceRefs: ['result:33333333-3333-4333-8333-333333333333'],
      currentResult: {
        ref: 'result:33333333-3333-4333-8333-333333333333',
        contentHash: 'a'.repeat(64),
      },
      subprocessResultBindings: { status: 'none' },
      review: { status: 'none' },
    }

    const raw = workGateRequiredCorrectionError(safeDetails)
    const parsed = parseCanonicalAgentToolError(raw)
    if (!parsed) throw new Error('structured WorkGate correction did not parse')
    const modelError = toCanonicalAgentToolErrorEnvelope(parsed)

    expect(modelError).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: true,
      retryable_by_agent: true,
      corrective_action: expect.stringContaining('current Task revision'),
      detected: { safe_details: { work_gate_context: safeDetails } },
      recovery: { tool_name: 'task_status_move' },
    })
    expect(modelError.detected).not.toHaveProperty(
      'safe_details.work_gate_context.definitionOfDone'
    )
  })

  it('does not include refs or invite a retry when the authorized projection is unavailable', () => {
    const raw = workGateRequiredCorrectionError({ status: 'unavailable' })
    const parsed = parseCanonicalAgentToolError(raw)
    if (!parsed) throw new Error('structured WorkGate correction did not parse')
    const modelError = toCanonicalAgentToolErrorEnvelope(parsed)

    expect(modelError).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: false,
      retryable_by_agent: false,
      corrective_action: expect.stringContaining('Do not retry'),
      detected: { safe_details: { work_gate_context: { status: 'unavailable' } } },
    })
    expect(JSON.stringify(modelError)).not.toContain('task:')
    expect(JSON.stringify(modelError)).not.toContain('delegation:')
  })
})

/**
 * `normalizeExecutorError` is the shared catch-all at the executors' top-level
 * `catch` (executor/index.ts:119). Its most consequential branch decides whether
 * an unrecognized `Error` gets stamped as a genuine Postgres failure
 * (`UPSTREAM_ERROR`, with a fixed recovery instruction claiming "the database
 * query failed" and telling the model it is safe/expected to keep going with a
 * different tool). That branch used to trigger on ANY `Error` carrying a string
 * `code` (or `severity`/`detail`/`routine`), which is also true of a large
 * family of non-database error classes in this codebase, e.g. `ToolBrokerError`.
 *
 * The narrowing under test additionally requires `error instanceof DatabaseError`
 * (the class `pg`/`pg-protocol` actually construct for wire-level Postgres
 * errors), so the field-shape check can no longer fire on lookalikes.
 *
 * The two directions below are not symmetric in importance: a real Postgres
 * error silently falling out of `UPSTREAM_ERROR` would be a regression that
 * is *worse* than the bug this fix closes (a planner told nothing happened,
 * instead of a planner told a fixable-sounding lie). That is why case 1 exists
 * and must never be weakened.
 */
describe('normalizeExecutorError', () => {
  it('still maps a genuine Postgres-shaped error to UPSTREAM_ERROR (regression guard)', () => {
    // Constructed the same way pg-protocol's parseErrorMessage builds a real
    // wire-level error: a `DatabaseError` instance with the SQLSTATE fields
    // assigned after construction (see pg-protocol/dist/parser.js).
    const pgError = new DatabaseError('duplicate key value violates unique constraint', 0, 'error')
    Object.assign(pgError, {
      code: '23505',
      severity: 'ERROR',
      detail: 'Key (id)=(1) already exists.',
      schema: 'public',
      table: 'action_log',
      constraint: 'action_log_pkey',
      routine: '_bt_check_unique',
    })

    const result = normalizeExecutorError(pgError)
    const parsed = JSON.parse(result)

    expect(parsed.error_code).toBe('UPSTREAM_ERROR')
    expect(parsed.detected).toEqual({
      code: '23505',
      severity: 'ERROR',
      detail: 'Key (id)=(1) already exists.',
      schema: 'public',
      table: 'action_log',
      constraint: 'action_log_pkey',
      routine: '_bt_check_unique',
    })
    expect(parsed.runtime_retryable).toBe(false)
    expect(parsed.planner_retryable).toBe(true)
    // This is the sentence from errors.ts:149. It is correct here — this really
    // is a database failure — and must keep firing for real Postgres errors.
    expect(parsed.recovery.example.instruction).toBe(
      'The database query failed. Try a different tool or use your human-facing communication tool to explain the failure. Do not stay silent.'
    )
  })

  it('leaves a DatabaseError instance with no populated fields out of UPSTREAM_ERROR', () => {
    // Not every real DatabaseError carries every field (e.g. the pg-protocol
    // "received invalid response" decode failure only sets `message`). The
    // instanceof check is additive (AND), not a replacement for the field
    // check, so a bare DatabaseError with no code/severity/detail/routine
    // still falls through — pinning that the change never loosens the gate.
    const pgError = new DatabaseError('received invalid response: 5a', 0, 'error')
    Object.assign(pgError, { code: undefined, severity: undefined })

    const result = normalizeExecutorError(pgError)
    const parsed = JSON.parse(result)

    // With no code/severity/detail/routine set, the existing field check
    // correctly still falls through to the generic execution-error taxonomy —
    // this pins that the instanceof change is additive (AND), never a
    // replacement that would by itself start matching bare DatabaseError
    // instances with no field evidence.
    expect(parsed.error_code).toBe('EXECUTION_ERROR')
  })

  it('does NOT map a ToolBrokerError to UPSTREAM_ERROR', () => {
    // ToolBrokerError carries a string `code` (e.g. 'TOOL_DISABLED') and its
    // own `retryable` flag. Before the fix, the field-shape check alone was
    // enough to route this into upstreamError(), which discards `retryable`
    // and hardcodes the false "the database query failed" narrative for what
    // is frequently a permanent, non-retryable policy/capability denial.
    const brokerError = new ToolBrokerError({
      code: 'TOOL_DISABLED',
      message: 'This tool is disabled for the current tenant.',
      retryable: false,
    })

    const result = normalizeExecutorError(brokerError)
    const parsed = JSON.parse(result)

    expect(parsed.error_code).not.toBe('UPSTREAM_ERROR')
    // normalizeExecutorError has no ToolBrokerError-aware branch of its own —
    // that taxonomy mapping (executorErrorCode) lives only at the two call
    // sites that already catch ToolBrokerError locally before it would ever
    // reach this shared function. Reaching normalizeExecutorError directly
    // (as happens at the seven observed-exposed and structurally-exposed call
    // sites), a ToolBrokerError now falls through to the generic
    // execution-error fallback instead of being mislabelled as a database
    // failure.
    expect(parsed.error_code).toBe('EXECUTION_ERROR')
    expect(parsed.message).toBe('This tool is disabled for the current tenant.')
    // Critically, the false claim is gone.
    expect(result).not.toContain('The database query failed')
    expect(JSON.stringify(parsed)).toEqual(
      JSON.stringify(JSON.parse(executionError(brokerError.message)))
    )
  })

  it('routes a plain Error with a string code, but that is not a DatabaseError instance, away from UPSTREAM_ERROR', () => {
    // Simulates any of the ~90 other custom Error subclasses in apps/core/src
    // that happen to carry a string `code` field without being a Postgres
    // error. Covered generically (not tied to any one named class) because a
    // blacklist of those ~90 classes was rejected as unbounded; the fix
    // inverts the test to a positive identity check instead.
    const lookalike = Object.assign(new Error('permission denied for capability'), {
      code: 'PERMISSION_DENIED',
      severity: 'fatal',
    })

    const result = normalizeExecutorError(lookalike)
    const parsed = JSON.parse(result)

    expect(parsed.error_code).toBe('EXECUTION_ERROR')
  })

  it('dispatches the {-prefixed structured-error passthrough before the DatabaseError check', () => {
    const structured = formatStructuredError({
      error_code: 'POLICY_DENIED',
      message: 'blocked',
      runtime_retryable: false,
      planner_retryable: false,
    })
    const error = Object.assign(new Error(structured), { code: '23505' })

    const result = normalizeExecutorError(error)

    expect(result).toBe(structured)
  })

  it.each([
    ['VALIDATION_ERROR:', 'SCHEMA_VALIDATION_FAILED'],
    ['NOT_FOUND:', 'NOT_FOUND'],
    ['POLICY_BLOCKED:', 'POLICY_DENIED'],
    ['CONFIRMATION_REQUIRED:', 'CONFIRMATION_REQUIRED'],
    ['STALE_SOURCE:', 'STALE_SOURCE'],
    ['OCC_ERROR:', 'OCC_ERROR'],
  ])('dispatches %s prefixed messages to %s', (prefix, errorCode) => {
    const error = new Error(`${prefix} something went wrong`)
    const result = normalizeExecutorError(error)
    const parsed = JSON.parse(result)

    expect(parsed.error_code).toBe(errorCode)
  })

  it('falls back to EXECUTION_ERROR for a plain Error with no code-shaped fields', () => {
    const result = normalizeExecutorError(new Error('boom'))
    const parsed = JSON.parse(result)

    expect(parsed.error_code).toBe('EXECUTION_ERROR')
    expect(parsed.message).toBe('boom')
  })

  it('stringifies non-Error thrown values through the generic fallback', () => {
    const result = normalizeExecutorError('a raw string throw')
    const parsed = JSON.parse(result)

    expect(parsed.error_code).toBe('EXECUTION_ERROR')
    expect(parsed.message).toBe('a raw string throw')
  })
})
