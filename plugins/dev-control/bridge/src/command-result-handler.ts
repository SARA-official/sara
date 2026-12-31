import {
  CommandResultError,
  CommandResultLedger,
  type CommandResultRecord,
  type CommandResultStore,
} from './command-results.js'
import { isRecord, validateAuthenticatedHostMessage } from './protocol-contract-adapter.js'
import {
  verifyAuthenticatedHostRequest,
  type HostReplayGuard,
  type TrustedSigningKey,
  type VerificationFailure,
} from './verification.js'

export type CommandResultIngressError =
  | VerificationFailure
  | 'COMMAND_NOT_FOUND'
  | 'HOST_MISMATCH'
  | 'IDEMPOTENCY_MISMATCH'
  | 'PAYLOAD_MISMATCH'
  | 'STATE_CONFLICT'

export type CommandResultIngressDisposition =
  | 'acknowledged'
  | 'applied'
  | 'failure_recorded'
  | 'duplicate'

export type CommandResultIngressResult =
  | {
      readonly ok: true
      readonly disposition: CommandResultIngressDisposition
      readonly record: CommandResultRecord
    }
  | {
      readonly ok: false
      readonly reason: CommandResultIngressError
      readonly stateError?: CommandResultError['code']
    }

export interface CommandResultIngressContext {
  readonly now: number
  readonly maximumClockSkewMs?: number
  readonly key: TrustedSigningKey
  readonly replay: HostReplayGuard
  readonly store: CommandResultStore
}

const duplicateTerminalResult = (
  status: unknown,
  message: Record<string, unknown>,
  record: CommandResultRecord
): boolean => {
  if (status === 'succeeded') return record.terminalOutcome === 'applied'
  if (!['failed', 'rejected', 'expired'].includes(String(status))) return false
  const error = message.error
  return (
    record.terminalOutcome === 'failed' &&
    isRecord(error) &&
    record.failureCode === String(error.code)
  )
}

/**
 * Authenticates and durably applies one host command-result message.
 *
 * Authentication happens before any durable lookup or mutation. The signed host, idempotency key,
 * and command payload digest must then match the command record established at delivery time.
 */
export async function handleCommandResult(
  message: unknown,
  context: CommandResultIngressContext
): Promise<CommandResultIngressResult> {
  const verified = await verifyAuthenticatedHostRequest(message, context)
  if (!verified.ok) return verified

  // Verification already performs this validation. Repeat the pure predicate to retain a
  // type-safe boundary without casting an untrusted transport value.
  if (!validateAuthenticatedHostMessage(message) || !isRecord(message.auth)) {
    return { ok: false, reason: 'INVALID_ENVELOPE' }
  }

  const commandId = String(message.command_id)
  const current = await context.store.get(commandId)
  if (current === null) return { ok: false, reason: 'COMMAND_NOT_FOUND' }
  if (current.hostId !== message.auth.host_id || current.hostId !== message.host_id) {
    return { ok: false, reason: 'HOST_MISMATCH' }
  }
  if (current.idempotencyKey !== message.idempotency_key) {
    return { ok: false, reason: 'IDEMPOTENCY_MISMATCH' }
  }
  if (current.payloadSha256 !== message.command_payload_sha256) {
    return { ok: false, reason: 'PAYLOAD_MISMATCH' }
  }

  if (duplicateTerminalResult(message.status, message, current)) {
    return { ok: true, disposition: 'duplicate', record: current }
  }

  const ledger = new CommandResultLedger(context.store)
  try {
    if (message.status === 'accepted' || message.status === 'running') {
      const record = await ledger.acknowledge(commandId, Date.parse(String(message.updated_at)))
      return { ok: true, disposition: 'acknowledged', record }
    }
    if (message.status === 'succeeded') {
      const record = await ledger.acknowledgeAndApply(commandId, {
        acknowledgedAtMs: Date.parse(String(message.updated_at)),
        appliedAtMs: Date.parse(String(message.completed_at)),
      })
      return { ok: true, disposition: 'applied', record }
    }

    const error = message.error
    if (!isRecord(error)) return { ok: false, reason: 'INVALID_ENVELOPE' }
    const record = await ledger.recordFailure(commandId, {
      failureCode: String(error.code),
      terminal: error.retryable !== true,
    })
    return { ok: true, disposition: 'failure_recorded', record }
  } catch (error) {
    if (error instanceof CommandResultError) {
      return { ok: false, reason: 'STATE_CONFLICT', stateError: error.code }
    }
    throw error
  }
}
