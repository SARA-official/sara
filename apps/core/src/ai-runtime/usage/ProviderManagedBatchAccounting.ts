import { conservativeTextTokenReservation } from './budget'
import {
  AccountedProviderCallError,
  ProviderAttemptAccounting,
  ProviderRequestNotSentError,
  type AccountedDeferredProviderAttemptHandle,
} from './ProviderAttemptAccounting'

export interface ProviderManagedBatchContext {
  tenantId: string
  actorUserId?: string | null
  servicePrincipal: string
  logicalRequestId: string
  jobId?: string | null
  workload: string
  runtimeKey: string
  lane: string
  provider: string
  model: string
  credentialId?: string | null
  protocol: string
  endpoint: string
  timeoutMs: number
}

export interface ProviderManagedBatchItem {
  id: string
  startedAt: Date
  serializedProviderRequest: string
}

export interface ProviderManagedBatchSuccessEvidence {
  providerRequestId?: string | null
  httpStatus?: number | null
  reportedModel?: string | null
  usagePayload?: unknown
}

export interface ProviderManagedBatchFailureEvidence {
  providerRequestId?: string | null
  httpStatus?: number | null
  providerErrorType?: string | null
  providerErrorCode?: string | null
}

type DurableAccountingBoundary = Pick<
  ProviderAttemptAccounting,
  'openDeferred' | 'completeDeferred' | 'failDeferred'
>

/**
 * Reserves asynchronous provider batch items before batch acceptance and later
 * finalizes those same durable attempts from provider output-file evidence.
 * Serialized requests are used only to calculate a conservative reservation;
 * prompt/input content is never forwarded to the attempt ledger.
 */
export class ProviderManagedBatchAccounting {
  constructor(private readonly accounting: DurableAccountingBoundary) {}

  async reserveItems(
    context: ProviderManagedBatchContext,
    items: readonly ProviderManagedBatchItem[]
  ): Promise<AccountedDeferredProviderAttemptHandle[]> {
    const handles: AccountedDeferredProviderAttemptHandle[] = []
    try {
      for (const item of items) {
        const estimate = conservativeTextTokenReservation(item.serializedProviderRequest, 0)
        handles.push(
          await this.accounting.openDeferred({
            ...context,
            attemptId: item.id,
            startedAt: item.startedAt,
            idempotencyKey: `provider-batch-item:${item.id}`,
            batchItemId: item.id,
            itemCount: 1,
            reservationEstimate: {
              sku: 'input_tokens',
              unit: 'token',
              quantity: estimate.quantity,
              complete: estimate.complete,
            },
          })
        )
      }
      return handles
    } catch (error) {
      const compensation = await Promise.allSettled(
        handles.map((handle) =>
          this.accounting.failDeferred(
            handle,
            ProviderRequestNotSentError.cancelledBeforeTransport(
              'Provider batch was not accepted after item reservation failed.'
            )
          )
        )
      )
      const failures = compensation.flatMap((result) =>
        result.status === 'rejected' ? [result.reason] : []
      )
      if (failures.length > 0) {
        throw new AggregateError(
          [error, ...failures],
          'Provider batch reservation failed and no-delivery compensation was incomplete'
        )
      }
      throw error
    }
  }

  handleForItem(
    context: Pick<ProviderManagedBatchContext, 'tenantId'>,
    item: Pick<ProviderManagedBatchItem, 'id' | 'startedAt'>
  ): AccountedDeferredProviderAttemptHandle {
    return {
      attemptId: item.id,
      tenantId: context.tenantId,
      startedAt: item.startedAt,
      itemCount: 1n,
      requestCount: null,
      streamRequested: false,
    }
  }

  async completeItem(
    handle: AccountedDeferredProviderAttemptHandle,
    evidence: ProviderManagedBatchSuccessEvidence
  ): Promise<void> {
    await this.accounting.completeDeferred(handle, evidence)
  }

  async failItem(
    handle: AccountedDeferredProviderAttemptHandle,
    evidence: ProviderManagedBatchFailureEvidence
  ): Promise<void> {
    await this.accounting.failDeferred(
      handle,
      new AccountedProviderCallError(
        'PROVIDER_BATCH_ITEM_FAILED',
        'Provider-managed batch item failed.',
        evidence.httpStatus ?? undefined
      ),
      evidence
    )
  }

  async failAcceptedStateUnknown(
    handles: readonly AccountedDeferredProviderAttemptHandle[],
    error: unknown
  ): Promise<void> {
    const results = await Promise.allSettled(
      handles.map((handle) => this.accounting.failDeferred(handle, error))
    )
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(
        [error, ...failures],
        'Provider batch acceptance was unknown and terminal accounting was incomplete'
      )
    }
  }

  async releaseBeforeTransport(
    handles: readonly AccountedDeferredProviderAttemptHandle[],
    message: string
  ): Promise<void> {
    const proof = ProviderRequestNotSentError.transportNotStarted(message)
    const results = await Promise.allSettled(
      handles.map((handle) => this.accounting.failDeferred(handle, proof))
    )
    const failures = results.flatMap((result) =>
      result.status === 'rejected' ? [result.reason] : []
    )
    if (failures.length > 0) {
      throw new AggregateError(failures, 'Provider batch no-delivery release was incomplete')
    }
  }
}
