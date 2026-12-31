import { describe, expect, it } from 'vitest'

import {
  emailProcessingOutcomeFingerprint,
  normalizeEmailSettlement,
} from './PreparedAtomicUnitEmailExecutionMapping'
import type { PreparedAtomicUnitEmailOutcomeCompletionInput } from './PreparedAtomicUnitEmailMaterializationPipelineService'

const BASE_COMPLETION = {
  tenantId: '11111111-1111-4111-8111-111111111111',
  preparedJobId: '22222222-2222-4222-8222-222222222222',
  workerId: 'email-atomic-unit-worker',
  leaseGeneration: 4,
  processedUnitCount: 0,
  metrics: {},
} as const

function completion(
  input: Pick<PreparedAtomicUnitEmailOutcomeCompletionInput, 'outcome' | 'failure'>
): PreparedAtomicUnitEmailOutcomeCompletionInput {
  return { ...BASE_COMPLETION, ...input }
}

describe('Prepared Atomic Unit email execution mapping', () => {
  it('holds an unreleased materializer even at the retry limit without consuming an attempt', () => {
    expect(normalizeEmailSettlement({
      ...BASE_COMPLETION, outcome: 'failed_retryable',
      failure: { code: 'EMAIL_MATERIALIZATION_NOT_RELEASED', class: 'execution' },
      budgetHold: { reason: 'EMAIL_MATERIALIZATION_NOT_RELEASED', resumeAt: null },
    }, 3, 3)).toEqual({
      outcome: 'failed_retryable',
      failure: { code: 'EMAIL_MATERIALIZATION_NOT_RELEASED', class: 'execution' },
      jobStatus: 'retry_scheduled', retryScheduled: true, budgetHold: true,
    })
  })

  it.each([['failed_retryable', 'EMAIL_EXECUTION_RETRY_EXHAUSTED']] as const)(
    'normalizes exhausted %s work to an explicit terminal settlement',
    (outcome, code) => {
      expect(normalizeEmailSettlement(completion({ outcome, failure: undefined }), 3, 3)).toEqual({
        outcome: 'failed_terminal',
        failure: { code, class: 'execution' },
        jobStatus: 'permanent_error',
        retryScheduled: false,
      })
    }
  )

  it('yields completed source work without consuming the remaining failure budget', () => {
    expect(normalizeEmailSettlement(completion({ outcome: 'partial' }), 3, 3)).toEqual({
      outcome: 'partial',
      failure: undefined,
      jobStatus: 'pending',
      retryScheduled: false,
    })
  })

  it('settles an obsolete exact source claim terminally so it cannot orphan a retry lease', () => {
    expect(
      normalizeEmailSettlement(
        completion({ outcome: 'stale_reprocess_required', failure: undefined }),
        1,
        3
      )
    ).toEqual({
      outcome: 'stale_reprocess_required',
      failure: undefined,
      jobStatus: 'skipped',
      retryScheduled: false,
    })
  })

  it('retains an explicit failure while making an exhausted retry terminal', () => {
    expect(
      normalizeEmailSettlement(
        completion({
          outcome: 'failed_retryable',
          failure: { code: 'EMAIL_SOURCE_TEMPORARILY_UNAVAILABLE', class: 'provider' },
        }),
        2,
        2
      )
    ).toEqual({
      outcome: 'failed_terminal',
      failure: { code: 'EMAIL_SOURCE_TEMPORARILY_UNAVAILABLE', class: 'provider' },
      jobStatus: 'permanent_error',
      retryScheduled: false,
    })
  })

  it('keeps a retry scheduled while attempts remain', () => {
    expect(
      normalizeEmailSettlement(
        completion({
          outcome: 'failed_retryable',
          failure: { code: 'EMAIL_SOURCE_TEMPORARILY_UNAVAILABLE', class: 'provider' },
        }),
        1,
        2
      )
    ).toMatchObject({
      outcome: 'failed_retryable',
      jobStatus: 'retry_scheduled',
      retryScheduled: true,
    })
  })

  it('fingerprints the canonical processing payload deterministically and distinctly', () => {
    const input = {
      preparedJobId: BASE_COMPLETION.preparedJobId,
      outcome: 'processed_with_units' as const,
      processedUnitCount: 1,
    }
    const first = emailProcessingOutcomeFingerprint(input)
    const second = emailProcessingOutcomeFingerprint({ ...input })
    const zeroUnits = emailProcessingOutcomeFingerprint({
      ...input,
      outcome: 'processed_zero_units',
      processedUnitCount: 0,
    })

    expect(first).toMatch(/^[a-f0-9]{64}$/)
    expect(second).toBe(first)
    expect(zeroUnits).not.toBe(first)
  })
})
