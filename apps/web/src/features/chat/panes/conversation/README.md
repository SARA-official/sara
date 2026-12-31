# Run details and context occupancy

`WorkTimeline.tsx` renders the saved run details inside the existing (i). `ContextUsage.tsx`
uses the same authenticated, workspace-scoped `useRunDetails` query in the chat header; the
last completed plain assistant answer chooses the run. No run or no saved percentage: no header
placeholder. In Details unknown historical numbers are `–`, never zero.

| Label | API field in `tokens` | Stored authority |
| --- | --- | --- |
| Kontext: X von Y Tokens (Z %) | `context_used_tokens`, `context_window_tokens`, `context_used_percent` | Last `canonical_agent.chat` attempt for this run: `ai_provider_attempt_outcome.input_tokens`; frozen `agent_session_run.tool_scope_snapshot_json.context_budget.context_window_tokens`; X / Y × 100 |
| Tokens aus dem Cache | `cached_input_tokens` | Same attempt's `ai_provider_attempt_outcome.cached_input_tokens`; null remains unknown |
| Tokens neu gelesen | X minus cache | Same two known counts, only when cache does not exceed X |
| Prompt-Tokens gesamt | `prompt` | Sum of known attempt input usage, legacy run sum only if no attempts |
| Antwort-/Thinking-Tokens | `completion`, `reasoning` | Existing sum of known outcome usage |
| Modell/konfiguriertes Modell, Prompt-Kennung | `model`, `answered_by`, `settings.prompt_id` | Existing saved run/dispatch/answer identity; no current settings lookup |

Cache stays secondary; newly read usage uses primary text and strong weight. Existing shell slots
own the header geometry; no extra chat band or inline status is introduced. The head rounds the
saved percentage for display, while API occupancy remains exact to one token.

Mapper: [Core route README](../../../../../../core/src/routes/chat/README.md).
Writer: [runtime README](../../../../../../core/src/ai-employees/canonical/runtime/README.md).
Wer hier ändert, passt dort an, im selben Commit — Daten, Felder und Beschriftungen samt README.

## Compaction in Details

`CompactionDetails` uses `compactions[]`, one occurrence per recorded 5.58 compaction event:
`occurred_at`, `tokens_before`/`tokens_after` are event metadata (explicit estimates);
`generation`/`message_count` come from the checkpoint bound by ID. A checkpoint without an event
never creates a display. Missing checkpoint or archive remains unknown. A collapsed shared
`Accordion` contains the occurrence; no transcript marker is added.
`reason` is the allowlisted 5.58 reason translated to readable text. A missing or unknown reason
stays explicitly unknown. There is no existing authorized read-only view of the original before a
generation; this package therefore renders no original link and adds no read route or archive query.
A link to the current chat would not prove access to that original.


The compaction view uses the existing `Accordion` in a collapsed “Fürs Debugging” group. Occurrence
summaries show generation and before/after numbers; time and original references are inside.
These labels map to the same 5.58 event/checkpoint fields; saved budget additions are mapped below.
The newer 4.63 package instruction retains the header percentage despite the older reference's
section 7 preference. Other unrelated Details sections are outside this change.

Input/cache fields remain JSON numbers even when the provider outcome driver returns Postgres `bigint` as decimal strings: the route normalizes safe counts. Null remains unknown and zero cache remains zero; the view performs no alternate source read or usage inference.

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
