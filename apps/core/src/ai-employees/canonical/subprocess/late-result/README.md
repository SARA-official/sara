# Late post-cancellation result ledger foundation

This directory owns append-only evidence for output observed after an internal subprocess already
has one immutable `cancelled` terminal result. It does not own cancellation, completion, result
delivery, runtime events, retries, or subprocess execution.

The contract records only the bounded structured terminal candidate, explicit result references,
fixed observation metadata, and deterministic SHA-256 identities. It has no transcript field and no
open metadata bag. The persistence adapter must atomically re-prove the exact tenant, dispatch,
subprocess, and immutable cancelled-result winner before inserting. Exact replay is a duplicate; a
changed payload under the same late-result identity is a conflict. Neither path may update a
terminal result or a previous ledger entry.

The idempotency key covers the immutable cancellation/result bindings and canonical result content,
not observation-attempt metadata. Re-observing the same late output therefore remains one duplicate
even when the observing process has restarted; the first appended metadata stays immutable.

The unbound `productionLatePostCancellationLedger` default remains fail-closed; it has no database
handle. The productive binding is `recordLatePostCancellationResultInDatabase`, reached only through
the canonical terminal-result owner `SubprocessResultPersistenceService`:

- `commitTerminalResult` routes a non-cancelled candidate that loses to an already committed
  cancellation here instead of throwing it away. It returns `late_after_cancellation` with no
  delivery and schedules nothing; the dispatch envelope and the cancellation idempotency/correlation
  keys are derived server-side from the dispatch row and the cancellation `action_log` journal, and
  the producer must supply its observation (run, step, attempt, time).
- `recordLatePostCancellationResult` accepts the full contract input; every binding is re-proven.

A read-only census (`inspectLatePostCancellationLedgerSchema`) checks the additive Schema V1 relation
first: typed columns, the cancelled-winner and dispatch foreign keys, the unique keys, forced RLS,
both tenant policies, and the immutability trigger. It is separate from the agent-runtime durability
census so a missing ledger stops only late-result retention. Missing or partial schema returns a
typed `SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE` outcome with the missing requirements and
logs `SUBPROCESS_LATE_RESULT_LEDGER_REFUSED`; it never falls back to memory or another relation.
The adapter re-proves the dispatch, the journaled cancellation binding, and (last, unlocked) the
exact cancelled winner in the append transaction; the table's winner foreign key makes the winner
proof atomic at insert time. Its KEY SHARE lock on the cancelled row lasts only for the append: a
concurrent delivery lease skips the row and a fenced acknowledgement waits, without deadlock. The
public `recordLatePostCancellationResult` rebuilds the dispatch envelope from the dispatch row, so
the dispatch correlation is never caller-supplied. A candidate or observation the ledger contract
cannot hold is returned from `commitTerminalResult` as `SUBPROCESS_LATE_RESULT_CONTRACT_INVALID`,
never as a rejected commit. Runtime producers must not treat ledger evidence as completion or
deliver it to the parent session.
