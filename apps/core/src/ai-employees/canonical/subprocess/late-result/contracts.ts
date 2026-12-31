import { createHash } from 'node:crypto'

import { z } from 'zod'

import { assertBoundedCanonicalSubprocessJson } from '../boundedJson'
import { subprocessDelegationEnvelopeSchema } from '../contracts'
import { subprocessTerminalResultCandidateSchema } from '../result'

export const SUBPROCESS_LATE_RESULT_LEDGER_VERSION =
  'sara.subprocess-late-result-ledger.v1' as const
export const SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_UNAVAILABLE =
  'SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_UNAVAILABLE' as const
export const SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_FAILED =
  'SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_FAILED' as const
/** The additive Schema V1 relation is absent or weaker than reviewed; nothing was retained. */
export const SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE =
  'SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE' as const

const uuidSchema = z.string().uuid()
const sha256Schema = z.string().regex(/^[0-9a-f]{64}$/)

function exactBoundedString(maxLength: number) {
  return z
    .string()
    .min(1)
    .max(maxLength)
    .refine((value) => value === value.trim(), 'value must not have surrounding whitespace')
}

const exactKeySchema = exactBoundedString(256)
/** Mirrors the cancellation authority's journaled correlationId bound and the table CHECK. */
const cancellationCorrelationSchema = exactBoundedString(1024)

export const cancelledTerminalResultLinkSchema = z
  .object({
    tenant_id: uuidSchema,
    dispatch_id: uuidSchema,
    subprocess_id: uuidSchema,
    cancelled_result_id: uuidSchema,
    terminal_status: z.literal('cancelled'),
    cancellation_idempotency_key: exactKeySchema,
    cancellation_correlation_id: cancellationCorrelationSchema,
  })
  .strict()

export type CancelledTerminalResultLink = z.infer<typeof cancelledTerminalResultLinkSchema>

export const lateResultObservationMetadataSchema = z
  .object({
    observed_at: z.string().datetime({ offset: true }),
    source: z.literal('internal_subprocess_runtime'),
    runtime_run_id: uuidSchema,
    runtime_step_id: uuidSchema,
    producer_attempt: z.number().int().positive().max(1_000_000),
  })
  .strict()

export type LateResultObservationMetadata = z.infer<typeof lateResultObservationMetadataSchema>

const nonCancellationLateResultSchema = subprocessTerminalResultCandidateSchema.refine(
  (candidate) => candidate.terminal_status !== 'cancelled',
  'a second cancelled result is not late post-cancellation output'
)

export const recordLatePostCancellationResultInputSchema = z
  .object({
    dispatch: subprocessDelegationEnvelopeSchema,
    cancelledTerminal: cancelledTerminalResultLinkSchema,
    lateResult: nonCancellationLateResultSchema,
    metadata: lateResultObservationMetadataSchema,
  })
  .strict()

export type RecordLatePostCancellationResultInput = z.infer<
  typeof recordLatePostCancellationResultInputSchema
>

export const latePostCancellationLedgerEntrySchema = z
  .object({
    schema_version: z.literal(SUBPROCESS_LATE_RESULT_LEDGER_VERSION),
    tenant_id: uuidSchema,
    dispatch_id: uuidSchema,
    subprocess_id: uuidSchema,
    cancelled_result_ref: z
      .object({
        ref_type: z.literal('subprocess_result'),
        ref_id: uuidSchema,
      })
      .strict(),
    late_result_ref: z
      .object({
        ref_type: z.literal('subprocess_late_result'),
        ref_id: uuidSchema,
      })
      .strict(),
    cancellation_idempotency_key: exactKeySchema,
    cancellation_correlation_id: cancellationCorrelationSchema,
    dispatch_correlation_id: exactKeySchema,
    late_result: nonCancellationLateResultSchema,
    metadata: lateResultObservationMetadataSchema,
    late_result_identity_sha256: sha256Schema,
    content_sha256: sha256Schema,
    idempotency_key: exactKeySchema,
    authoritative_effects: z
      .object({
        terminal_status: z.literal('cancelled'),
        completion_transition: z.literal('none'),
        delivery_transition: z.literal('none'),
      })
      .strict(),
  })
  .strict()

export type LatePostCancellationLedgerEntry = z.infer<typeof latePostCancellationLedgerEntrySchema>

export type LatePostCancellationAppendOutcome =
  | {
      outcome: 'appended' | 'duplicate'
      idempotencyKey: string
      lateResultIdentitySha256: string
      contentSha256: string
    }
  | {
      outcome: 'conflict'
      reason:
        | 'cancelled_terminal_mismatch'
        | 'late_result_identity_mismatch'
        | 'idempotency_collision'
    }

const latePostCancellationAppendOutcomeSchema = z.discriminatedUnion('outcome', [
  z
    .object({
      outcome: z.enum(['appended', 'duplicate']),
      idempotencyKey: exactKeySchema,
      lateResultIdentitySha256: sha256Schema,
      contentSha256: sha256Schema,
    })
    .strict(),
  z
    .object({
      outcome: z.literal('conflict'),
      reason: z.enum([
        'cancelled_terminal_mismatch',
        'late_result_identity_mismatch',
        'idempotency_collision',
      ]),
    })
    .strict(),
])

/**
 * One atomic append boundary. An adapter must re-read the exact tenant/dispatch/subprocess result,
 * prove that the unique terminal winner is still the referenced immutable cancellation, and then
 * insert without updating either terminal row or a previous ledger entry. The late-result identity
 * is unique; an exact payload replay is `duplicate`, while the same identity with different content
 * is a conflict. A preceding application read is never authorization for the append.
 */
export interface LatePostCancellationLedgerPersistencePort {
  appendIfCancellationStillAuthoritative(input: {
    expectedCancelledTerminal: Readonly<CancelledTerminalResultLink>
    entry: Readonly<LatePostCancellationLedgerEntry>
    appendOnly: true
  }): Promise<unknown>
}

export type RecordLatePostCancellationResultOutcome =
  | {
      status: 'recorded' | 'duplicate'
      idempotencyKey: string
      lateResultIdentitySha256: string
      contentSha256: string
      authoritativeTerminalStatus: 'cancelled'
      completionTransition: 'none'
      deliveryTransition: 'none'
    }
  | {
      status: 'conflict'
      code: 'SUBPROCESS_LATE_RESULT_STATE_CONFLICT'
      reason:
        | 'cancelled_terminal_mismatch'
        | 'late_result_identity_mismatch'
        | 'idempotency_collision'
      authoritativeTerminalStatus: 'cancelled'
      completionTransition: 'none'
      deliveryTransition: 'none'
    }
  | {
      status: 'unavailable'
      code:
        | typeof SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_UNAVAILABLE
        | typeof SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_FAILED
      authoritativeTerminalStatus: 'cancelled'
      completionTransition: 'none'
      deliveryTransition: 'none'
    }
  | {
      status: 'unavailable'
      code: typeof SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE
      /** Sorted, bounded census findings; names schema objects only, never row content. */
      missingRequirements: readonly string[]
      authoritativeTerminalStatus: 'cancelled'
      completionTransition: 'none'
      deliveryTransition: 'none'
    }

export class LatePostCancellationLedgerContractError extends Error {
  readonly code:
    | 'SUBPROCESS_LATE_RESULT_CONTRACT_INVALID'
    | 'SUBPROCESS_LATE_RESULT_PRINCIPAL_MISMATCH'
    | 'SUBPROCESS_LATE_RESULT_CORRELATION_MISMATCH'
    | 'SUBPROCESS_LATE_RESULT_PERSISTENCE_PROTOCOL_INVALID'

  constructor(code: LatePostCancellationLedgerContractError['code'], message: string) {
    super(`${code}: ${message}`)
    this.name = 'LatePostCancellationLedgerContractError'
    this.code = code
  }
}

export function buildLatePostCancellationLedgerEntry(
  input: Readonly<RecordLatePostCancellationResultInput>
): Readonly<LatePostCancellationLedgerEntry> {
  const parsedInput = parseStrict(
    recordLatePostCancellationResultInputSchema,
    input,
    'late post-cancellation result input'
  )
  const { dispatch, cancelledTerminal, lateResult, metadata } = parsedInput

  if (
    cancelledTerminal.tenant_id !== dispatch.tenant_id ||
    cancelledTerminal.dispatch_id !== dispatch.lineage.dispatch_id ||
    cancelledTerminal.subprocess_id !== dispatch.lineage.subprocess_id ||
    lateResult.tenant_id !== dispatch.tenant_id ||
    lateResult.subprocess_id !== dispatch.lineage.subprocess_id
  ) {
    throw new LatePostCancellationLedgerContractError(
      'SUBPROCESS_LATE_RESULT_PRINCIPAL_MISMATCH',
      'tenant, dispatch, subprocess, cancellation, and late result must bind exactly'
    )
  }
  if (dispatch.lineage.dispatch_id !== dispatch.lineage.subprocess_id) {
    throw new LatePostCancellationLedgerContractError(
      'SUBPROCESS_LATE_RESULT_CORRELATION_MISMATCH',
      'dispatch and subprocess identity must be the same v1 correlation'
    )
  }

  const canonicalLateResult = canonicalJson(lateResult, 'late_result')
  const contentSha256 = sha256(canonicalLateResult)
  const lateResultIdentitySha256 = sha256(
    canonicalJson(
      {
        schema_version: SUBPROCESS_LATE_RESULT_LEDGER_VERSION,
        tenant_id: dispatch.tenant_id,
        dispatch_id: dispatch.lineage.dispatch_id,
        subprocess_id: dispatch.lineage.subprocess_id,
        cancelled_result_id: cancelledTerminal.cancelled_result_id,
        late_result_id: lateResult.id,
      },
      'late_result_identity'
    )
  )
  const entryIdentitySha256 = sha256(
    canonicalJson(
      {
        late_result_identity_sha256: lateResultIdentitySha256,
        content_sha256: contentSha256,
        cancellation_idempotency_key: cancelledTerminal.cancellation_idempotency_key,
        cancellation_correlation_id: cancelledTerminal.cancellation_correlation_id,
        dispatch_correlation_id: dispatch.correlation_id,
      },
      'late_result_ledger_entry'
    )
  )

  return deepFreeze(
    latePostCancellationLedgerEntrySchema.parse({
      schema_version: SUBPROCESS_LATE_RESULT_LEDGER_VERSION,
      tenant_id: dispatch.tenant_id,
      dispatch_id: dispatch.lineage.dispatch_id,
      subprocess_id: dispatch.lineage.subprocess_id,
      cancelled_result_ref: {
        ref_type: 'subprocess_result',
        ref_id: cancelledTerminal.cancelled_result_id,
      },
      late_result_ref: {
        ref_type: 'subprocess_late_result',
        ref_id: lateResult.id,
      },
      cancellation_idempotency_key: cancelledTerminal.cancellation_idempotency_key,
      cancellation_correlation_id: cancelledTerminal.cancellation_correlation_id,
      dispatch_correlation_id: dispatch.correlation_id,
      late_result: lateResult,
      metadata,
      late_result_identity_sha256: lateResultIdentitySha256,
      content_sha256: contentSha256,
      idempotency_key: `late-result:v1:${entryIdentitySha256}`,
      authoritative_effects: {
        terminal_status: 'cancelled',
        completion_transition: 'none',
        delivery_transition: 'none',
      },
    })
  )
}

export function parseLatePostCancellationAppendOutcome(
  value: unknown,
  expected: Readonly<LatePostCancellationLedgerEntry>
): Readonly<LatePostCancellationAppendOutcome> {
  const parsed = latePostCancellationAppendOutcomeSchema.safeParse(value)
  if (!parsed.success) {
    throw new LatePostCancellationLedgerContractError(
      'SUBPROCESS_LATE_RESULT_PERSISTENCE_PROTOCOL_INVALID',
      'persistence returned a malformed append receipt'
    )
  }
  if (
    parsed.data.outcome !== 'conflict' &&
    (parsed.data.idempotencyKey !== expected.idempotency_key ||
      parsed.data.lateResultIdentitySha256 !== expected.late_result_identity_sha256 ||
      parsed.data.contentSha256 !== expected.content_sha256)
  ) {
    throw new LatePostCancellationLedgerContractError(
      'SUBPROCESS_LATE_RESULT_PERSISTENCE_PROTOCOL_INVALID',
      'persistence receipt does not match the exact append request'
    )
  }
  return Object.freeze(parsed.data)
}

function parseStrict<T>(schema: z.ZodType<T>, value: unknown, label: string): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new LatePostCancellationLedgerContractError(
      'SUBPROCESS_LATE_RESULT_CONTRACT_INVALID',
      `${label} failed strict validation`
    )
  }
  return parsed.data
}

function canonicalJson(value: unknown, label: string): string {
  return assertBoundedCanonicalSubprocessJson(value, {
    label,
    maxBytes: 256 * 1024,
  })
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function deepFreeze<T>(value: T): Readonly<T> {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const nested of Object.values(value)) deepFreeze(nested)
    Object.freeze(value)
  }
  return value
}
