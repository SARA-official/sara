import * as crypto from 'crypto'

import { runtimeEventDedupId } from '../emitRuntimeEvent'
import type { AnyRuntimeEventDraft, ContentRef } from '../runtimeEvents'

/**
 * The run's terminal runtime-event sequence: emitted **once**, with exactly one retry, and marked
 * emitted only after the write actually committed.
 *
 * ## Why this is its own module (L1, plan item 4.4)
 *
 * Extracted from `executeCanonicalAgentLoop`, where it lived as two closures over the loop's
 * mutable state (`persistCommittedTerminalEvents`, `emitRunTerminal`) plus a loose
 * `runTerminalEmitted` boolean. The three pieces are one rule -- "a terminal event set is written
 * at most once per run, and 'once' means *committed* once" -- and the boolean is the whole reason
 * the rule holds, so keeping them apart in a 6,000-line function is what let the invariant read as
 * three unrelated statements. Nothing else in the loop needs to know how many times the write was
 * attempted.
 *
 * The unit is source-agnostic on purpose: chat, task and chore runs all terminalize through it.
 * The only source-specific decision it makes is the one it already made inline -- a non-chat run
 * whose session has gone terminal also gets a `session.completed` event, appended *after* the
 * run-terminal event so a reconnecting client never waits for another run event.
 *
 * ## `yielded` is its own event type, not a flag inside `run.completed` (TD-066, plan item 7.4)
 *
 * A run that hands its turn to the background via `chat_background_handoff` used to terminalize as
 * `run.completed` carrying `payload_json.state = 'yielded'` -- top-level-identical to a run that
 * genuinely finished answering, `status_key` included. Every query that grouped by event type, and
 * every reader who did not know to open the payload, counted a handoff as a finished answer; that
 * produced several wrong diagnoses, which is what TD-066 records. It now emits `run.yielded`.
 *
 * `type` is the discriminator because it is the only *top-level* field on `agent_session_event`
 * that could carry this: the column is `event_type text not null` with no CHECK constraint, so the
 * new member costs no migration, and the closed union in `runtimeEvents.ts` makes it a reviewable
 * diff. `state` is still written, unchanged, so one predicate still spans rows from before and
 * after the change. `status_key` is deliberately untouched -- see the comment on the branch.
 *
 * `run.yielded` is terminal for *this run only*. The background work continues and reports through
 * its own events, so anything tracking run lifecycle must treat it as terminal alongside
 * `run.completed` / `run.failed` / `run.cancelled`.
 *
 * ## Behaviour, pinned
 *
 * `replyFinalization.characterization.test.ts` group B drives this through the real loop:
 * B1 (exactly one event set for a completed run), B2 (one failing write is retried and the run
 * still completes), B3 (a write that never succeeds raises
 * `CommittedTerminalRuntimeEventPersistenceError` and the already-committed business outcome is
 * not rewritten to failed). Groups A, C and D assert the emitted event type for every other
 * terminal path, and group E pins the yield/complete split described above.
 */

export class CommittedTerminalRuntimeEventPersistenceError extends Error {
  constructor(
    readonly terminalStatus: string,
    cause: unknown
  ) {
    super(`Terminal runtime events could not be persisted for status ${terminalStatus}.`, {
      cause,
    })
    this.name = 'CommittedTerminalRuntimeEventPersistenceError'
  }
}

export type RunTerminalStatus = 'completed' | 'failed' | 'escalated' | 'yielded'

export interface RunTerminalEventEmitterParams {
  /** Reads `agent_session.status` to decide whether a session-terminal event is also due. */
  readSessionStatus: () => Promise<string | null | undefined>
  writeTerminalRuntimeEvents: (drafts: readonly AnyRuntimeEventDraft[]) => Promise<void>
  /**
   * Ids of what this run produced, for the `produced` field the payload contract has always
   * declared and this emitter has always shipped empty. Ids only, never bodies -- the client
   * fetches content through the normal read paths (`runtimeEvents.ts`, RunCompletedPayload).
   *
   * Optional so a caller that has nothing to report stays honest by omitting it rather than
   * inventing refs; the field then carries `[]`, which is what it always carried.
   */
  readProducedRefs?: () => Promise<readonly ContentRef[]>
  tenantId: string
  sessionId: string
  runId: string
  sourceType: string
}

export interface RunTerminalEventEmitter {
  /**
   * Emits the run's terminal event set. A second call after a committed emission is a no-op --
   * that is the guard the outer failure handler relies on when it corrects a run it did not close.
   */
  emitRunTerminal: (status: RunTerminalStatus, errorCode?: string | null) => Promise<void>
  /** Writes a caller-built terminal draft set with the same commit-or-raise contract. */
  persistCommittedTerminalEvents: (
    status: string,
    drafts: readonly AnyRuntimeEventDraft[]
  ) => Promise<void>
  /** Marks the sequence emitted without writing -- for a caller that already committed its own. */
  markTerminalEmitted: () => void
  hasEmittedTerminal: () => boolean
}

function hashText(value: string): string {
  return crypto.createHash('sha256').update(value).digest('hex')
}

export function createRunTerminalEventEmitter(
  params: RunTerminalEventEmitterParams
): RunTerminalEventEmitter {
  let runTerminalEmitted = false

  const persistCommittedTerminalEvents = async (
    status: string,
    drafts: readonly AnyRuntimeEventDraft[]
  ): Promise<void> => {
    try {
      await params.writeTerminalRuntimeEvents(drafts)
    } catch (firstError) {
      console.warn('[Canonical agent runtime] Retrying terminal event persistence', {
        event: 'canonical_agent_terminal_event_persist_retry',
        run_ref_hash: hashText(params.runId),
        terminal_status: status,
        error_name: firstError instanceof Error ? firstError.name.slice(0, 120) : 'UnknownError',
      })
      try {
        // Successful event ids from the first attempt stay marked; only the failed draft is
        // retried. The database event_id fence covers an uncertain commit acknowledgement.
        await params.writeTerminalRuntimeEvents(drafts)
      } catch (error) {
        throw new CommittedTerminalRuntimeEventPersistenceError(status, error)
      }
    }
  }

  const runTerminalDraft = (
    status: RunTerminalStatus,
    produced: readonly ContentRef[],
    errorCode?: string | null
  ): AnyRuntimeEventDraft => {
    if (status === 'failed' || status === 'escalated') {
      const safeErrorCode =
        errorCode && /^[A-Z][A-Z0-9_]{0,79}$/.test(errorCode) ? errorCode : null
      return {
        event_id: runtimeEventDedupId('run', params.runId, 'failed'),
        tenant_id: params.tenantId,
        session_id: params.sessionId,
        run_id: params.runId,
        type: 'run.failed',
        payload_json: {
          status_key: 'failed',
          state: status,
          retryable: false,
          error_code:
            status === 'escalated'
              ? 'AGENT_RUN_ESCALATED'
              : safeErrorCode ?? 'AGENT_RUN_FAILED',
        },
      }
    }
    if (status === 'yielded') {
      // The run handed its turn to the background and did *not* finish answering. This is its own
      // event type on purpose -- see the module note above.
      return {
        // The dedup seed stays `completed`: it fences "the terminal event set for this run", and
        // a run reaches this emitter exactly once, so re-seeding it would only weaken the
        // at-least-once dedup fence against a retried write.
        event_id: runtimeEventDedupId('run', params.runId, 'completed'),
        tenant_id: params.tenantId,
        session_id: params.sessionId,
        run_id: params.runId,
        type: 'run.yielded',
        // `status_key` deliberately stays `completed`, unchanged from before this fix. It is the
        // field the design system renders into a badge, and re-toning every background handoff is
        // a UI decision with its own blast radius, not part of making the event readable. The
        // top-level `type` is the discriminator; this keeps the rendered result byte-identical to
        // today for every client that has not yet learned the new type.
        payload_json: { status_key: 'completed', state: status, produced: [...produced] },
      }
    }
    return {
      event_id: runtimeEventDedupId('run', params.runId, 'completed'),
      tenant_id: params.tenantId,
      session_id: params.sessionId,
      run_id: params.runId,
      type: 'run.completed',
      payload_json: { status_key: 'completed', state: status, produced: [...produced] },
    }
  }

  const emitRunTerminal = async (
    status: RunTerminalStatus,
    errorCode?: string | null
  ): Promise<void> => {
    if (runTerminalEmitted) return
    /*
     * Read once, used by every draft below. A failure to enumerate what the run produced must not
     * cost the terminal event itself: a run that ended and cannot say so leaves the reader waiting
     * forever, which is strictly worse than a terminal event with an empty `produced` -- the state
     * this field was in for its whole life until now.
     */
    const produced = params.readProducedRefs
      ? await params.readProducedRefs().catch((error) => {
          console.warn('[Canonical agent runtime] Produced-ref enumeration failed', {
            event: 'canonical_agent_produced_refs_failed',
            run_ref_hash: hashText(params.runId),
            error_name: error instanceof Error ? error.name.slice(0, 120) : 'UnknownError',
          })
          return [] as readonly ContentRef[]
        })
      : []
    const terminalDrafts: AnyRuntimeEventDraft[] = [runTerminalDraft(status, produced, errorCode)]

    const sessionStatus = await params.readSessionStatus()
    if (
      params.sourceType !== 'chat' &&
      (sessionStatus === 'completed' || sessionStatus === 'done')
    ) {
      // This is intentionally after the run-terminal event -- whichever of `run.completed`,
      // `run.failed` or `run.yielded` it turned out to be. A terminal session event is always the
      // final lifecycle event, so reconnecting clients never wait for another run event.
      terminalDrafts.push({
        event_id: runtimeEventDedupId('session', params.sessionId, 'completed', params.runId),
        tenant_id: params.tenantId,
        session_id: params.sessionId,
        run_id: params.runId,
        type: 'session.completed',
        payload_json: { status_key: 'completed', produced: [...produced] },
      })
    }
    await persistCommittedTerminalEvents(status, terminalDrafts)
    // Only a fully persisted terminal sequence suppresses later corrective attempts.
    runTerminalEmitted = true
  }

  return {
    emitRunTerminal,
    persistCommittedTerminalEvents,
    markTerminalEmitted: () => {
      runTerminalEmitted = true
    },
    hasEmittedTerminal: () => runTerminalEmitted,
  }
}
