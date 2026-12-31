import type {
  AtomicOutcomeInput,
  AtomicOutcomePort,
  AttemptCompletion,
  AttemptLogInput,
  AttemptLogPort,
  AuditPort,
  ConcurrencyPort,
  RunnerAuditEvent,
  RunnerConcurrencyLease,
  RunnerConcurrencyRequest,
} from './runner-ports'
import { announceStandIn } from './stub-announcement'

/**
 * Counts concurrent attempts inside this one process.
 *
 * The limit it enforces is real for a single Core process and meaningless across two: the platform
 * limit is per installation, and nothing here coordinates with another host. A second Core process
 * would grant its own lease for the same installation at the same moment.
 */
export class InProcessConcurrency implements ConcurrencyPort {
  private active = 0

  async acquire(request: RunnerConcurrencyRequest): Promise<RunnerConcurrencyLease | null> {
    if (this.active >= request.maximumConcurrent) {
      announceStandIn(
        'InProcessConcurrency refused a lease using a process-local counter',
        'installation-wide concurrency arbitration across hosts',
        { installation_id: request.installationId, active: this.active }
      )
      return null
    }
    this.active += 1
    announceStandIn(
      'InProcessConcurrency granted a lease that binds only this process',
      'installation-wide concurrency arbitration across hosts',
      {
        installation_id: request.installationId,
        handler: request.handlerKey,
        maximum_concurrent: request.maximumConcurrent,
        active: this.active,
      }
    )
    let released = false
    return {
      id: `in-process-lease-${request.installationId}`,
      renew: async () => true,
      release: async () => {
        if (released) return
        released = true
        this.active -= 1
      },
    }
  }
}

/** Writes runner audit events to the process log. Nothing is persisted or queryable. */
export class ProcessLogRunnerAudit implements AuditPort {
  async record(event: RunnerAuditEvent): Promise<void> {
    announceStandIn(
      'Runner audit event written to the process log instead of the audit store',
      'durable, queryable runner audit',
      {
        type: event.type,
        dispatch_id: event.dispatchId,
        attempt_id: event.attemptId,
        occurred_at: event.occurredAt.toISOString(),
        details: event.details,
      }
    )
  }
}

/** Writes the child's redacted log stream to the process log. Nothing is persisted. */
export class ProcessLogAttemptLog implements AttemptLogPort {
  async writeRedacted(input: AttemptLogInput): Promise<void> {
    announceStandIn(
      'Plugin attempt log written to the process log instead of an attempt log record',
      'durable per-attempt log storage, retention and truncation accounting',
      {
        dispatch_id: input.dispatchId,
        attempt_id: input.attemptId,
        truncated: input.truncated,
        utf8: input.utf8,
      }
    )
  }
}

/**
 * Accepts the proposed completion as final and keeps it in memory.
 *
 * The port it stands in for must atomically arbitrate a pending cancellation, persist the attempt
 * and dispatch state, persist or enqueue the result, and append the terminal audit event — one
 * transaction, so a crash between any two of those is impossible. This implementation has no
 * transaction because it has no storage: nothing is arbitrated, nothing survives the process, and
 * a claim can never be found to have been lost, because no other writer exists.
 */
export class InMemoryAtomicOutcome implements AtomicOutcomePort {
  private lastCompletion: AttemptCompletion | null = null

  completion(): AttemptCompletion | null {
    return this.lastCompletion
  }

  async commit(
    input: AtomicOutcomeInput
  ): Promise<
    | { readonly status: 'committed'; readonly completion: AttemptCompletion }
    | { readonly status: 'cancelled'; readonly completion: AttemptCompletion }
    | { readonly status: 'lost' }
  > {
    this.lastCompletion = input.proposedCompletion
    announceStandIn(
      'Attempt outcome committed to process memory with no transaction',
      'PLAT-101 atomic outcome commit (state, result and terminal audit in one transaction)',
      {
        dispatch_id: input.claim.dispatch.id,
        attempt_id: input.claim.attempt.id,
        attempt_state: input.proposedCompletion.attemptState,
        duration_ms: input.proposedCompletion.durationMs,
        required_audit: input.requiredAudit.type,
        result_persisted: false,
      }
    )
    return { status: 'committed', completion: input.proposedCompletion }
  }
}
