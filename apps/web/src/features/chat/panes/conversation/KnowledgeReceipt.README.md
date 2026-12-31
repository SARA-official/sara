# Knowledge receipts

`KnowledgeReceipt` displays the main run's persisted knowledge-tool receipts. The answer body is
never parsed. `MessageTurn` reserves one metadata hit-target row before receipts arrive, and uses
`useRunDetails` for the newest completed answer or a historical answer entering the viewport.
The disclosure uses the same authenticated user/workspace/run query cache. Sign-out and workspace
switches remove this cache through `QueryProvider`.

| Display                                            | Existing API field                                                                                   | Persisted origin                                                                                                                           |
| -------------------------------------------------- | ---------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| Non-zero stored/confirmed/updated/withdrawn counts | Main receipts + `memory_pass.entries[].action`, `unit_id`; stored/confirmed require `activated=true` | Persisted main/pass receipts and native automatic receipts                                                                                 |
| Verified no-effect confirmation                    | `action=confirmed`, `activated=true`                                                                 | Pass `unchanged` + `executed_no_effect` + explicit native `activated=true`; existing unit is confirmed, never counted as a new stored unit |
| Wording and kind                                   | `entries[].wording`, `kind` (older receipts: `value`)                                                | Knowledge executor's verified unit assertion                                                                                               |
| Speaker and validity                               | `entries[].said_by`, `saved_at`, `valid_from`, `valid_until`                                         | Verified evidence and saved assertion dates                                                                                                |
| Source quote                                       | `entries[].source.source_quote`                                                                      | Knowledge executor's recorded user-message binding                                                                                         |
| Withdrawn value                                    | `entries[action=withdrawn].value`                                                                    | Actual retraction target receipt                                                                                                           |
| Fixed rule on its confirming turn and in Info      | `memory_pass.entries[].fixed_rule`                                                                   | Exact committed wording, owner-specific rule number, saved validity start and optional end                                                 |
| Save in progress                                   | `memory_pass.saving`                                                                                 | Queued or running pass with real writes enabled, or saves of the answer that still wait                                                    |
| Saved sentence below the answer                    | `tools.executed[].after_answer`, `entries[].action`, `wording`                                       | Saves that ran after the reply commit; the answer text holds no receipt of them                                                            |
| Rejected write reason                              | `entries[].error_code`, `message`                                                                    | Recorded tool outcome; rejection is not proof of rollback                                                                                  |

The existing `/api/chat/runs/:runId/details` route projects only these receipt fields after its
run visibility check, and only to the turn requester. It never exposes raw tool results. Update
this table and the display together if that projection changes. Multiple save receipts for one unit count once; preparation and exact retries emit no new entry in the executor.

The shared receipt path includes the memory pass and native automatic extraction. No-effect
confirmations retain activation only when the native receipt explicitly proves it; missing or false
proof and other no-effect actions are not promoted to active storage. A partial failure keeps verified
entries and its explanation inside the information disclosure. The existing display counts each
confirmed unit once, including DE/EN partial-failure receipts, without adding a remembered count.
The open receipt query follows queued or running work to its recorded terminal result. A numbered
rule can also be read in the current authorized Chat memory block. The number is tied to the saved
unit and survives a repeated confirmation of that unit.
