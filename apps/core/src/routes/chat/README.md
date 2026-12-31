# apps/core/src/routes/chat

Knowledge receipt fields in `run-details.ts` are displayed by web conversation
`KnowledgeReceipt.tsx` and `WorkTimeline.tsx`. When changing these fields, update the display and
`apps/web/src/features/chat/panes/conversation/KnowledgeReceipt.README.md` in the same commit.

## Context occupancy

`run-details.ts` projects `tokens.context_used_tokens` and `cached_input_tokens` from the last
`canonical_agent.chat` attempt belonging to the exact authorized run, ordered by start/id. Utility
calls and earlier successful retries cannot replace missing final usage. `context_window_tokens`
is the window saved with the run at chat admission (`ai-employees/canonical/session/admission.ts`,
computed like SARA's own budget). A run saved without one, or answered by another model after a
failover, reads the model catalogue for that attempt's exact provider and model. Percent is
X / Y × 100; anything unknown stays null. `tokens.prompt` remains the cumulative known-input sum and is labelled as a total.
The existing tenant plus owning-resource read gate executes before any ledger read.

View: [conversation README](../../../../web/src/features/chat/panes/conversation/README.md).
Writer: [runtime README](../../ai-employees/canonical/runtime/README.md).
Wer hier ändert, passt dort an, im selben Commit — Daten, Felder und Beschriftungen samt README.


`compactions[]` starts exclusively from this exact run's `harness.intervention kind=compaction`.
Its checkpoint join is tenant/session/ID/type-bound. Time and estimated sizes come from the event;
generation/count come from `transcript_summary`. The four known compaction reasons are allowlisted
from the event; missing/unknown reasons remain null. No existing authorized pre-generation original
reader is available: this package adds no archive query, original link, or read route.
No recorded event means no compaction display; missing checkpoint/archive never means no history.


The compaction view uses the existing `Accordion` in a collapsed “Fürs Debugging” group. Occurrence
summaries show generation and before/after numbers; time and original references are inside.
These labels map to the same 5.58 event/checkpoint fields; saved budget additions are mapped below.
The newer 4.63 package instruction retains the header percentage despite the older reference's
section 7 preference. Other unrelated Details sections are outside this change.

The provider outcome token columns are Postgres `bigint`: the driver may return decimal strings. Only the context input/cache mapper normalizes these to safe nonnegative integer JSON numbers; null, invalid and unsafe counts remain unknown. Zero cache is a known zero.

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

## One menu for the whole chat

`thread-menu.ts` serves `GET /threads/:id/overview`, `GET /threads/:id/transcript` and
`POST /threads/:id/duplicate`, all behind the thread's own read access (contract:
`packages/contracts/src/chat-contract.ts`). The overview takes its context numbers from
`runContextOccupancy` in `run-details.ts`, so menu and Details cannot differ. The transcript reads
the message pages of `ChatService.listMessagesPage` to the start and leaves out superseded rows and
technical keyed rows. Every card (file, capture, mail draft, result, artefact, research) is one line
from `thread-transcript-cards.ts`; a new card kind in the chat needs its line there. The duplicate is today's branch copy, up to the last message, always private. Branch, answer variant
and duplicate copy messages one way: all rows first, then the superseded links among the copied ones
(`ChatService.branch.integration.test.ts`, run through `pnpm test-db`).
