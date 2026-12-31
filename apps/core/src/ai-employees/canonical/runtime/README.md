# apps/core/src/ai-employees/canonical/runtime

## Saved context window and compaction provenance

`loop.ts` supplies the effective `contextBudgetPolicy.contextWindowTokens` to `createRunRecord`
in `loopLifecycle.ts`. It is resolved from the model-rebound runtime profile's
`runtime_flags.context_budget` and capability by the existing budget resolver, then persisted as
`tool_scope_snapshot_json.context_budget.context_window_tokens`. Snapshot refreshes preserve it.
The read path must never substitute today's profile for an older run missing this field.
Exact input/cache usage remains owned by the existing provider-attempt outcome writer
(`ai-runtime/usage/providerAttempt.ts`); no second token ledger is added.

`loopPromptCompaction.ts` already writes the transcript checkpoint and
`harnessInterventions.ts` writes its `harness.intervention` in the same transaction. Checkpoint ID
binds time, before/after estimates and generation; original messages and archived wire are retained.
No additional compaction writer is introduced by the context display.

View: [conversation README](../../../../../web/src/features/chat/panes/conversation/README.md).
Mapper: [chat route README](../../../routes/chat/README.md).
Wer hier ändert, passt dort an, im selben Commit — Daten, Felder und Beschriftungen samt README.


The compaction view's existing writer contract is `persistCompactionBlock`: the generated block ID
is also the 5.58 event's checkpoint ID, `compacted_message_count` belongs to that checkpoint's
generation, and sizes are estimates. `frozenChatSegmentArchive` retains `closed_by_generation`,
thread and actor identity for the prior immutable segment. Run Details does not read this archive
or create an original link: an authorized pre-generation reader does not yet exist. Compaction
reasons remain metadata from the existing 5.58 writer, never a second event source.


The compaction view uses the existing `Accordion` in a collapsed “Fürs Debugging” group. Occurrence
summaries show generation and before/after numbers; time and original references are inside.
These labels map to the same 5.58 event/checkpoint fields; saved budget additions are mapped below.
The newer 4.63 package instruction retains the header percentage despite the older reference's
section 7 preference. Other unrelated Details sections are outside this change.

Provider input/cache counts are persisted in existing Postgres `bigint` outcome columns. The Run Details mapper accepts their decimal-string driver representation as well as numbers; no writer, snapshot or token accounting source changes.

## Saved compaction transparency

The view, mapper and writer above must change together in the same commit, including all three
linked READMEs. `CompactionDetails` stays exclusively under the existing debugging Accordion;
no chat marker, new control or style is added. Historical fields never use current settings.

| `compactions[]` field | Saved authority |
| --- | --- |
| `configured_threshold_tokens`, `effective_threshold_tokens` | Joined `agent_session_context_block.metadata.context_budget_report` fields of the same names |
| `trigger_count_source`, `trigger_input_tokens`, `trigger_cached_input_tokens`, `trigger_new_input_tokens` | Checkpoint `metadata.token_count_before_compaction` (legacy fallback: saved report `count_before`), source/inputTokens/cachedInputTokens/newInputTokens |
| `tokens_before`, `tokens_after`, `size_counting_source` | Recorded 5.58 event size_before/size_after, size_unit=estimated_tokens; source is always estimate, independently of trigger source |
| `replacement_kind` | Recorded read_reference_projection/read_notes_projection reason → pointers; saved report replacement_kind or outcome=full_compaction → full_compaction |
| `model_window_too_small` | Checkpoint metadata.context_budget_report.model_window_too_small; true displays “Modellfenster zu klein für diesen Mitarbeiter” |

Only allowlisted enums, booleans and safe nonnegative token integers are exposed; missing/invalid
values remain null (displayed as – or not reported). Trigger cache/new counts require recorded
provider usage and cannot exceed the recorded input total. Estimated before/after sizes never
claim provider measurement or cache. No event means no occurrence, even if a checkpoint exists.

## Detached MemoryPass delta

`chatMemoryPassWire.readChatMemoryPassDelta` reads completed, delivered source turns after the
last successfully committed ordinary pass for the same tenant, owner, thread and session. The
baseline requires both the completed prepared job and its persisted successful `memory_commit`
receipt; failed, dry-run and pre-compaction passes do not advance it. Coverage follows source MAIN
start order, so a later-finishing earlier pass cannot regress it and queued future turns cannot
enter an earlier pass. Concurrent passes may overlap safely. Undelivered MAIN runs remain outside
this delivered-turn pass and are explicitly identified as outside its scope.

The immutable `chat_sent_transcript` rows already hold logical messages and parallel server-owned
source metadata. Each range member reads its exact source-message/actor/run checkpoint from before
its delivered reply. The projector selects that run/turn's carriers, including exact upload text,
runtime context, image references and newly bound PDF/photo readings; it appends the delivered
reply and applies the same shared wire cuts. Plain Lean turns do not load full context or write
these checkpoints: only a source-bound, structurally proven text-only/tool-free Lean capture may
instead supply the exact freshly scoped plain user and already bound delivered reply. Its source
inventory references the existing immutable source-run wire block; native history prose is never
used to infer message identity or copied into the delta. Future pure Lean captures record
`source_kind=plain_lean`; legacy captures must have the same exact minimal shape without full
context metadata. Other missing checkpoints still fail explicitly through the existing MemoryPass
failure/fallback path. No new store or watermark is introduced, and the canonical source wire and
checkpoints remain unchanged.

`ChatMemoryPassModel` still validates the source MAIN wire/model/protocol and uses its fixed policy
and tool catalogue. Its private request replaces the historical conversation with adapter-rendered
delta data and previous-pass/run pointers. Only selected image versions are freshly authorized;
old historical image bytes are not sent. The existing run/step receipt records delta source runs,
counts and a digest. The pre-compaction note-only pass, source quote validation, executor phases,
retry ownership and atomic knowledge writer remain unchanged. Trigger/cache usage remains measured
by the physical provider request; an estimate is never presented as a cache measurement.

Before request construction and each physical provider attempt, detached historical carriers pass
fresh disclosure checks: Chat gateway AI/hash eligibility, canonical read and memory proofs, exact
own-run generated-step receipts, and fresh asset-version admission. A changed/disabled current
source turn fails; unavailable historical carriers become explicit source pointers with reported
counts, so an old failure cannot permanently prevent subsequent valid notes. Composite discovery
and notebook controls remain pointers; current source-bound upload text is loaded through the
existing canonical `loadChatUploads` owner. B wake controls use the canonical short historical
reference. Existing logical checkpoints, source metadata and provider wire are never rewritten.
Delta preparation and its source proof reads run under the executor's existing lease keeper.

The active Chat source carrier (`chat_source_message_id`) is always retained verbatim during
full compaction, including its enclosing native protocol pair. A small recent-message setting
may still compact older history and intermediate controls; it cannot replace the active owner
request with a later runtime control. The same carrier remains in `preserved_tail` for replay.

The persisted provider baseline is the latest MAIN attempt, excluding the detached
`chat.memory_pass` workload even though that workload shares `canonical_agent.chat` as its
runtime key. Missing usage or a model change on that latest MAIN still falls back to estimation;
an older matching receipt is never revived.

## Required verbatim user-turn floor (10.57 MUSTFIX)

Compaction counts the latest twelve distinct persisted real user turns using server-owned
source identity and turn metadata. Runtime controls, B wakes and role-user tool results do not
count as user turns. Those turns' original carriers and the active source through its following
control tail are protected before both legacy and Atomic target-tightening. Native call/result
pairs remain whole. The configurable message count cannot lower this floor. Revalidation still
runs first; no original message, archived wire or loop driver is changed. If the protected floor
prevents sufficient gain, the existing no-history/insufficient-gain report applies.

A forced-compaction blind lookup of turn 5 now requires at least 18 genuine user turns before
compaction; the former five-fill-turn fixture is wholly inside the twelve-turn protected floor.
Live acceptance requires this fix ONLINE.
