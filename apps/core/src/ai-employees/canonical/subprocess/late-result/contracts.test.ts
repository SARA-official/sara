import { describe, expect, it } from 'vitest'

import { ids, subprocessEnvelope } from '../testFixtures'
import {
  LatePostCancellationLedgerContractError,
  buildLatePostCancellationLedgerEntry,
  parseLatePostCancellationAppendOutcome,
  type RecordLatePostCancellationResultInput,
} from './contracts'

const cancelledResultId = '10000000-0000-4000-8000-000000000009'
const lateResultId = '10000000-0000-4000-8000-000000000010'

function input(
  overrides: Partial<RecordLatePostCancellationResultInput> = {}
): RecordLatePostCancellationResultInput {
  return {
    dispatch: subprocessEnvelope(),
    cancelledTerminal: {
      tenant_id: ids.tenant,
      dispatch_id: ids.subprocess,
      subprocess_id: ids.subprocess,
      cancelled_result_id: cancelledResultId,
      terminal_status: 'cancelled',
      cancellation_idempotency_key: 'cancel:parent-run:tool-call-2',
      cancellation_correlation_id: 'parent-run:tool-call-2',
    },
    lateResult: {
      id: lateResultId,
      tenant_id: ids.tenant,
      subprocess_id: ids.subprocess,
      terminal_status: 'completed',
      result_json: { answer_ref: 'object:answer:1', score: 1 },
      evidence_refs: [{ evidence_ref: 'evidence:1', version_ref: 'v1' }],
      artifact_refs: [{ artifact_ref: 'artifact:1' }],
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
    ...overrides,
  }
}

describe('late post-cancellation ledger contract', () => {
  it('links bounded structured evidence to one exact immutable cancelled result', () => {
    const entry = buildLatePostCancellationLedgerEntry(input())

    expect(entry).toMatchObject({
      schema_version: 'sara.subprocess-late-result-ledger.v1',
      tenant_id: ids.tenant,
      dispatch_id: ids.subprocess,
      subprocess_id: ids.subprocess,
      cancelled_result_ref: { ref_type: 'subprocess_result', ref_id: cancelledResultId },
      late_result_ref: { ref_type: 'subprocess_late_result', ref_id: lateResultId },
      authoritative_effects: {
        terminal_status: 'cancelled',
        completion_transition: 'none',
        delivery_transition: 'none',
      },
    })
    expect(entry.content_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(entry.late_result_identity_sha256).toMatch(/^[0-9a-f]{64}$/)
    expect(entry.idempotency_key).toMatch(/^late-result:v1:[0-9a-f]{64}$/)
    expect(Object.hasOwn(entry, 'transcript')).toBe(false)
    expect(Object.isFrozen(entry.late_result)).toBe(true)
    expect(Object.isFrozen(entry.metadata)).toBe(true)
  })

  it('derives deterministic identities independent of JSON object insertion order', () => {
    const first = buildLatePostCancellationLedgerEntry(input())
    const second = buildLatePostCancellationLedgerEntry(
      input({
        lateResult: {
          ...input().lateResult,
          result_json: { score: 1, answer_ref: 'object:answer:1' },
        },
      })
    )

    expect(second.content_sha256).toBe(first.content_sha256)
    expect(second.late_result_identity_sha256).toBe(first.late_result_identity_sha256)
    expect(second.idempotency_key).toBe(first.idempotency_key)
  })

  it('deduplicates the same result identity and content across observation retries', () => {
    const first = buildLatePostCancellationLedgerEntry(input())
    const retry = buildLatePostCancellationLedgerEntry(
      input({
        metadata: {
          ...input().metadata,
          observed_at: '2026-08-15T00:00:01.000Z',
          producer_attempt: 2,
        },
      })
    )

    expect(retry.late_result_identity_sha256).toBe(first.late_result_identity_sha256)
    expect(retry.content_sha256).toBe(first.content_sha256)
    expect(retry.idempotency_key).toBe(first.idempotency_key)
  })

  it('keeps identity stable but changes content and idempotency hashes for divergent payloads', () => {
    const first = buildLatePostCancellationLedgerEntry(input())
    const divergent = buildLatePostCancellationLedgerEntry(
      input({
        lateResult: {
          ...input().lateResult,
          result_json: { answer_ref: 'object:answer:2', score: 1 },
        },
      })
    )

    expect(divergent.late_result_identity_sha256).toBe(first.late_result_identity_sha256)
    expect(divergent.content_sha256).not.toBe(first.content_sha256)
    expect(divergent.idempotency_key).not.toBe(first.idempotency_key)
  })

  it.each([
    [
      'cancelled terminal tenant',
      () =>
        input({
          cancelledTerminal: {
            ...input().cancelledTerminal,
            tenant_id: '20000000-0000-4000-8000-000000000001',
          },
        }),
    ],
    [
      'cancelled terminal dispatch',
      () =>
        input({
          cancelledTerminal: {
            ...input().cancelledTerminal,
            dispatch_id: '20000000-0000-4000-8000-000000000002',
          },
        }),
    ],
    [
      'cancelled terminal subprocess',
      () =>
        input({
          cancelledTerminal: {
            ...input().cancelledTerminal,
            subprocess_id: '20000000-0000-4000-8000-000000000003',
          },
        }),
    ],
    [
      'late-result tenant',
      () =>
        input({
          lateResult: {
            ...input().lateResult,
            tenant_id: '20000000-0000-4000-8000-000000000004',
          },
        }),
    ],
    [
      'late-result subprocess',
      () =>
        input({
          lateResult: {
            ...input().lateResult,
            subprocess_id: '20000000-0000-4000-8000-000000000005',
          },
        }),
    ],
  ])('rejects a cross-principal %s', (_label, buildInput) => {
    expect(() => buildLatePostCancellationLedgerEntry(buildInput())).toThrow(
      'SUBPROCESS_LATE_RESULT_PRINCIPAL_MISMATCH'
    )
  })

  it('strictly rejects padded identities, extra metadata, and a redundant cancelled result', () => {
    expect(() =>
      buildLatePostCancellationLedgerEntry(
        input({
          cancelledTerminal: {
            ...input().cancelledTerminal,
            cancellation_correlation_id: ' parent-run:tool-call-2',
          },
        })
      )
    ).toThrow('SUBPROCESS_LATE_RESULT_CONTRACT_INVALID')

    expect(() =>
      buildLatePostCancellationLedgerEntry({ ...input(), transcript: 'not allowed' } as never)
    ).toThrow('SUBPROCESS_LATE_RESULT_CONTRACT_INVALID')

    expect(() =>
      buildLatePostCancellationLedgerEntry(
        input({
          metadata: { ...input().metadata, transcript: 'not allowed' } as never,
        })
      )
    ).toThrow('SUBPROCESS_LATE_RESULT_CONTRACT_INVALID')

    expect(() =>
      buildLatePostCancellationLedgerEntry(
        input({
          lateResult: { ...input().lateResult, terminal_status: 'cancelled' },
        })
      )
    ).toThrow('SUBPROCESS_LATE_RESULT_CONTRACT_INVALID')
  })

  it('treats persisted append receipts as untrusted exact replays', () => {
    const entry = buildLatePostCancellationLedgerEntry(input())
    const receipt = {
      outcome: 'appended' as const,
      idempotencyKey: entry.idempotency_key,
      lateResultIdentitySha256: entry.late_result_identity_sha256,
      contentSha256: entry.content_sha256,
    }
    expect(parseLatePostCancellationAppendOutcome(receipt, entry)).toEqual(receipt)

    expect(() =>
      parseLatePostCancellationAppendOutcome({ ...receipt, contentSha256: '0'.repeat(64) }, entry)
    ).toThrow('SUBPROCESS_LATE_RESULT_PERSISTENCE_PROTOCOL_INVALID')
    expect(() =>
      parseLatePostCancellationAppendOutcome({ ...receipt, extra: 'untrusted' }, entry)
    ).toThrow('SUBPROCESS_LATE_RESULT_PERSISTENCE_PROTOCOL_INVALID')
    expect(() => parseLatePostCancellationAppendOutcome(null, entry)).toThrow(
      LatePostCancellationLedgerContractError
    )
  })
})
