import {
  SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_FAILED,
  SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_UNAVAILABLE,
  buildLatePostCancellationLedgerEntry,
  parseLatePostCancellationAppendOutcome,
  type LatePostCancellationLedgerPersistencePort,
  type RecordLatePostCancellationResultInput,
  type RecordLatePostCancellationResultOutcome,
} from './contracts'

export interface LatePostCancellationLedgerServiceOptions {
  persistenceReady: boolean
  persistence?: LatePostCancellationLedgerPersistencePort
}

/**
 * Foundation-only evidence retention. This service owns no terminal-state transition, delivery,
 * event, retry, or runtime mechanics. It can only request one append after strict correlation.
 */
export class LatePostCancellationLedgerService {
  readonly persistenceReady: boolean
  readonly #persistence?: LatePostCancellationLedgerPersistencePort

  constructor(options: Readonly<LatePostCancellationLedgerServiceOptions>) {
    this.persistenceReady = options.persistenceReady === true && options.persistence !== undefined
    this.#persistence = this.persistenceReady ? options.persistence : undefined
  }

  async record(
    input: Readonly<RecordLatePostCancellationResultInput>
  ): Promise<Readonly<RecordLatePostCancellationResultOutcome>> {
    const entry = buildLatePostCancellationLedgerEntry(input)
    if (!this.#persistence)
      return unavailable(SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_UNAVAILABLE)

    let rawOutcome: unknown
    try {
      rawOutcome = await this.#persistence.appendIfCancellationStillAuthoritative({
        expectedCancelledTerminal: Object.freeze({
          tenant_id: entry.tenant_id,
          dispatch_id: entry.dispatch_id,
          subprocess_id: entry.subprocess_id,
          cancelled_result_id: entry.cancelled_result_ref.ref_id,
          terminal_status: 'cancelled',
          cancellation_idempotency_key: entry.cancellation_idempotency_key,
          cancellation_correlation_id: entry.cancellation_correlation_id,
        }),
        entry,
        appendOnly: true,
      })
    } catch {
      return unavailable(SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_FAILED)
    }

    const outcome = parseLatePostCancellationAppendOutcome(rawOutcome, entry)
    if (outcome.outcome === 'conflict') {
      return Object.freeze({
        status: 'conflict',
        code: 'SUBPROCESS_LATE_RESULT_STATE_CONFLICT',
        reason: outcome.reason,
        ...noAuthoritativeEffect(),
      })
    }
    return Object.freeze({
      status: outcome.outcome === 'appended' ? 'recorded' : 'duplicate',
      idempotencyKey: outcome.idempotencyKey,
      lateResultIdentitySha256: outcome.lateResultIdentitySha256,
      contentSha256: outcome.contentSha256,
      ...noAuthoritativeEffect(),
    })
  }
}

/**
 * Process-wide default without a database handle; it stays fail-closed. The productive binding is
 * `recordLatePostCancellationResultInDatabase`, reached only through the canonical terminal-result
 * owner (`SubprocessResultPersistenceService`) after its schema census.
 */
export const productionLatePostCancellationLedger = new LatePostCancellationLedgerService({
  persistenceReady: false,
})

function unavailable(
  code:
    | typeof SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_UNAVAILABLE
    | typeof SUBPROCESS_LATE_RESULT_LEDGER_PERSISTENCE_FAILED
): Readonly<RecordLatePostCancellationResultOutcome> {
  return Object.freeze({ status: 'unavailable', code, ...noAuthoritativeEffect() })
}

function noAuthoritativeEffect() {
  return {
    authoritativeTerminalStatus: 'cancelled' as const,
    completionTransition: 'none' as const,
    deliveryTransition: 'none' as const,
  }
}
