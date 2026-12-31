# Loop L0 characterization fixtures — captured real turn shapes

Each `*.json` file here is a **structural** (no free-text message content, no user/task titles)
capture of one real `agent_session_run` produced by `executeCanonicalAgentLoop` on the shared dev
database, read read-only via:

```
docker exec supabase_db_web psql -U postgres -d postgres -tAc "select ... from agent_session_step/agent_session_event/agent_session_run where run_id = '<id>' ..."
```

Captured 2026-08-19 against `dev@bd1cc0f2b`, tenant `00000000-0000-4000-8000-000000000001`
(non-production test tenant per `docs/agent/` conventions). No writes were issued.

These are reference fixtures for `turnShapes.characterization.test.ts` — they document what the
loop's DB/event footprint actually looks like today for four turn shapes named in the task brief:
an ordinary reply, a tool-using turn, a turn that goes to background handoff, and a failing turn.
They are not a replacement for the functional tests in `replyFinalization.characterization.test.ts`,
`occInjection.characterization.test.ts`, and `toolCallPipelineDuplication.characterization.test.ts`,
which invoke real loop.ts code and are the tests proven to discriminate by mutation (see the PR
description). The captured `run.completed` / `run.failed` event payload's nested `state` field
(`completed` / `yielded` / `failed`) is the one place these fixtures pin something a reviewer could
otherwise miss: `status_key` reads `completed` for both an ordinary finish and a background-handoff
yield — only the nested `state` field tells them apart.

**As of plan item 7.4 that is true of these captured rows only, not of new ones.** A run that
yields to the background now emits its own top-level event type, `run.yielded`, so no reader has to
open the payload to avoid counting a handoff as a finished answer. These fixtures are deliberately
**not** rewritten: they are rows that were really written this way, and every historical
`run.completed` row in the database (measured: 184 of 184, none missing the field) still carries
`state`, so the nested field remains the correct discriminator for anything written before the
change. See the PR for plan item 7.4.
