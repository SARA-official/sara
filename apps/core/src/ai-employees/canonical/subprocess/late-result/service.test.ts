import { describe, expect, it, vi } from 'vitest'

import { ids, subprocessEnvelope } from '../testFixtures'
import {
  LatePostCancellationLedgerContractError,
  type LatePostCancellationLedgerPersistencePort,
  type RecordLatePostCancellationResultInput,
} from './contracts'
import { LatePostCancellationLedgerService, productionLatePostCancellationLedger } from './service'

function input(): RecordLatePostCancellationResultInput {
  return {
    dispatch: subprocessEnvelope(),
    cancelledTerminal: {
      tenant_id: ids.tenant,
      dispatch_id: ids.subprocess,
      subprocess_id: ids.subprocess,
      cancelled_result_id: '10000000-0000-4000-8000-000000000009',
      terminal_status: 'cancelled',
      cancellation_idempotency_key: 'cancel:parent-run:tool-call-2',
      cancellation_correlation_id: 'parent-run:tool-call-2',
    },
    lateResult: {
      id: '10000000-0000-4000-8000-000000000010',
      tenant_id: ids.tenant,
      subprocess_id: ids.subprocess,
      terminal_status: 'completed',
      result_json: { answer_ref: 'object:answer:1' },
      evidence_refs: [],
      artifact_refs: [],
      created_refs: [],
      unresolved: [],
      next_actions: [],
    },
    metadata: {
      observed_at: '2026-08-15T00:00:00.000Z',
      source: 'internal_subprocess_runtime',
      runtime_run_id: '10000000-0000-4000-8000-000000000011',
      runtime_step_id: '10000000-0000-4000-8000-000000000012',
      producer_attempt: 1,
    },
  }
}

describe('late post-cancellation ledger service', () => {
  it('keeps the production instance explicitly off and returns typed unavailable', async () => {
    expect(productionLatePostCancellationLedger.persistenceReady).toBe(false)
    await expect(productionLatePostCancellationLedger.record(input())).resolves.toEqual({
      status: 'unavailable',
      code: 'SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_UNAVAILABLE',
      authoritativeTerminalStatus: 'cancelled',
      completionTransition: 'none',
      deliveryTransition: 'none',
    })
  })

  it('does not bind a supplied port unless readiness is explicitly true', async () => {
    const append = vi.fn()
    const service = new LatePostCancellationLedgerService({
      persistenceReady: false,
      persistence: { appendIfCancellationStillAuthoritative: append },
    })

    await expect(service.record(input())).resolves.toMatchObject({
      status: 'unavailable',
      authoritativeTerminalStatus: 'cancelled',
    })
    expect(append).not.toHaveBeenCalled()
  })

  it.each([
    ['appended', 'recorded'],
    ['duplicate', 'duplicate'],
  ] as const)('maps one exact %s receipt to evidence-only %s', async (outcome, status) => {
    const append = vi.fn(async ({ entry }) => ({
      outcome,
      idempotencyKey: entry.idempotency_key,
      lateResultIdentitySha256: entry.late_result_identity_sha256,
      contentSha256: entry.content_sha256,
    }))
    const service = new LatePostCancellationLedgerService({
      persistenceReady: true,
      persistence: { appendIfCancellationStillAuthoritative: append },
    })

    await expect(service.record(input())).resolves.toMatchObject({
      status,
      authoritativeTerminalStatus: 'cancelled',
      completionTransition: 'none',
      deliveryTransition: 'none',
    })
    expect(append).toHaveBeenCalledTimes(1)
    expect(append.mock.calls[0]?.[0]).toMatchObject({
      appendOnly: true,
      expectedCancelledTerminal: input().cancelledTerminal,
      entry: {
        cancelled_result_ref: {
          ref_type: 'subprocess_result',
          ref_id: input().cancelledTerminal.cancelled_result_id,
        },
      },
    })
  })

  it('returns a typed conflict without completion or delivery authority', async () => {
    const persistence: LatePostCancellationLedgerPersistencePort = {
      appendIfCancellationStillAuthoritative: async () => ({
        outcome: 'conflict',
        reason: 'late_result_identity_mismatch',
      }),
    }
    const service = new LatePostCancellationLedgerService({ persistenceReady: true, persistence })

    await expect(service.record(input())).resolves.toEqual({
      status: 'conflict',
      code: 'SUBPROCESS_LATE_RESULT_STATE_CONFLICT',
      reason: 'late_result_identity_mismatch',
      authoritativeTerminalStatus: 'cancelled',
      completionTransition: 'none',
      deliveryTransition: 'none',
    })
  })

  it('fails closed with typed unavailable when persistence throws', async () => {
    const persistence: LatePostCancellationLedgerPersistencePort = {
      appendIfCancellationStillAuthoritative: async () => {
        throw new Error('database unavailable')
      },
    }
    const service = new LatePostCancellationLedgerService({ persistenceReady: true, persistence })

    await expect(service.record(input())).resolves.toMatchObject({
      status: 'unavailable',
      code: 'SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_FAILED',
      authoritativeTerminalStatus: 'cancelled',
    })
  })

  it('rejects malformed or identity-divergent untrusted persistence receipts', async () => {
    const malformed = new LatePostCancellationLedgerService({
      persistenceReady: true,
      persistence: {
        appendIfCancellationStillAuthoritative: async () => ({
          outcome: 'appended',
          idempotencyKey: 'wrong',
          lateResultIdentitySha256: '0'.repeat(64),
          contentSha256: '0'.repeat(64),
        }),
      },
    })

    await expect(malformed.record(input())).rejects.toBeInstanceOf(
      LatePostCancellationLedgerContractError
    )
  })
})
