import { createHash } from 'node:crypto'

import type { Kysely, Transaction } from 'kysely'

import type { Database } from '../../config/database'
import type { EmailThreadGeneration } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { KyselyEmailThreadSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailThreadSemanticSourceRepository'
import type { PreparedAtomicUnitEmailOutcomeCompletionInput } from './PreparedAtomicUnitEmailMaterializationPipelineService'
import {
  PREPARED_WORK_BUDGET_WAITING_REASON,
  PREPARED_WORK_PROVIDER_KEY_WAITING_REASON,
  PREPARED_WORK_SOURCE_WAITING_REASON,
  PREPARED_WORK_ROLLOUT_WAITING_REASON,
  PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON,
} from './PreparedWorkBudgetHold'

export interface NormalizedEmailSettlement {
  readonly outcome: PreparedAtomicUnitEmailOutcomeCompletionInput['outcome']
  readonly failure: PreparedAtomicUnitEmailOutcomeCompletionInput['failure']
  readonly jobStatus: 'pending' | 'completed' | 'retry_scheduled' | 'permanent_error' | 'skipped'
  readonly retryScheduled: boolean
  /** The budget refused: wait for the next period, attempt not counted. */
  readonly budgetHold?: boolean
}

export function normalizeEmailSettlement(
  input: PreparedAtomicUnitEmailOutcomeCompletionInput,
  attempt: number,
  maxAttempts: number
): NormalizedEmailSettlement {
  if (input.outcome === 'stale_reprocess_required') {
    return {
      outcome: input.outcome,
      failure: undefined,
      jobStatus: 'skipped',
      retryScheduled: false,
    }
  }
  if (input.outcome === 'partial') {
    return { outcome: 'partial', failure: undefined, jobStatus: 'pending', retryScheduled: false }
  }
  const retryRequested = input.outcome === 'failed_retryable'
  if (retryRequested && input.budgetHold) {
    // Deliberately before the exhaustion check: a refusal by the budget is not an attempt, so it
    // can never be the one that exhausts the ladder (finding F38).
    return {
      outcome: input.outcome,
      failure:
        input.budgetHold.reason === PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON
          ? { code: PREPARED_WORK_INFRASTRUCTURE_WAITING_REASON, class: 'execution' }
          : input.budgetHold.reason === PREPARED_WORK_ROLLOUT_WAITING_REASON
          ? { code: PREPARED_WORK_ROLLOUT_WAITING_REASON, class: 'execution' }
          : input.budgetHold.reason === PREPARED_WORK_SOURCE_WAITING_REASON
          ? { code: PREPARED_WORK_SOURCE_WAITING_REASON, class: 'execution' }
          : input.budgetHold.reason === PREPARED_WORK_PROVIDER_KEY_WAITING_REASON
            ? { code: PREPARED_WORK_PROVIDER_KEY_WAITING_REASON, class: 'provider' }
            : { code: PREPARED_WORK_BUDGET_WAITING_REASON, class: 'rate_limit' },
      jobStatus: 'retry_scheduled',
      retryScheduled: true,
      budgetHold: true,
    }
  }
  if (retryRequested && attempt >= maxAttempts) {
    return {
      outcome: 'failed_terminal',
      failure: input.failure ?? {
        code: 'EMAIL_EXECUTION_RETRY_EXHAUSTED',
        class: 'execution',
      },
      jobStatus: 'permanent_error',
      retryScheduled: false,
    }
  }
  if (retryRequested) {
    return {
      outcome: input.outcome,
      failure: input.failure,
      jobStatus: 'retry_scheduled',
      retryScheduled: true,
    }
  }
  if (input.outcome === 'blocked_policy') {
    return {
      outcome: input.outcome,
      failure: undefined,
      jobStatus: 'skipped',
      retryScheduled: false,
    }
  }
  if (input.outcome === 'failed_terminal') {
    return {
      outcome: input.outcome,
      failure: input.failure,
      jobStatus: 'permanent_error',
      retryScheduled: false,
    }
  }
  return {
    outcome: input.outcome,
    failure: input.failure,
    jobStatus: 'completed',
    retryScheduled: false,
  }
}

export function emailProcessingOutcomeFingerprint(input: {
  preparedJobId: string
  outcome: 'processed_zero_units' | 'processed_with_units'
  processedUnitCount: number
}): string {
  return createHash('sha256')
    .update(
      JSON.stringify({
        schema: 'sara.prepared-semantic-processing-outcome.v1',
        prepared_job_id: input.preparedJobId,
        processing_outcome: input.outcome,
        processed_unit_count: input.processedUnitCount,
      })
    )
    .digest('hex')
}

export async function readExactEmailThreadGeneration(
  db: Kysely<Database> | Transaction<Database>,
  input: {
    tenantId: string
    threadObjectId: string
    threadObjectRefId: string
    expectedSourceHash: string
    expectedSourceVersion: string
  }
): Promise<EmailThreadGeneration | null> {
  const repository = new KyselyEmailThreadSemanticSourceRepository(
    db as unknown as Kysely<Database>
  )
  const current = await repository.readExactCurrentGeneration({
    tenantId: input.tenantId,
    threadObjectId: input.threadObjectId,
  })
  if (
    !current ||
    current.sourceHash !== input.expectedSourceHash ||
    current.sourceVersion !== input.expectedSourceVersion ||
    current.generation.threadObjectRefId !== input.threadObjectRefId
  ) {
    return null
  }
  return current.generation
}
