# B-57 S0: shared model vocabulary

Contract: `SPEC-B57-Werkzeugvertrag.md`, R-11–R-17, §3 and E-3/E-4.
This module is deliberately **not wired into runtime requests** except the 10.55 planner-report
capability. `contract.ts` is read by S1-S3 only.
It does not change prompts, persistence, source bodies, permission checks or writes.

`registry.ts` is the single semantic registry: English definitions, German/English
display labels and exact historical aliases. The existing
`tools/rendering/glossary.ts` only renders tool names/descriptions; it is not a
second semantic registry. Later catalogue and UI consumers use this same registry.

`projectModelMetadata` accepts explicitly selected machine metadata. It translates
names and values at this one boundary. It never recursively rewrites arbitrary
tool results, user text, quotes or file content. Unknown metadata, conflicting
aliases and impossible absence claims fail with controlled codes. Callers keep
source content unchanged and handle those failures through the existing result
contract. No values such as counts, completeness or dates are inferred.

`projectModelReference` accepts a canonical type or exact historical type alias,
then returns the canonical type with the original identity unchanged. Retired
knowledge-store aliases are rejected under E-3; this module neither deletes data
nor adds a legacy reader. Times are four separate fields, one key per meaning across all entities (R-11): `created_at` (entered
SARA; replaces `learned_at`, which stays an exact alias; label per entity, for example knowledge
"aufgenommen am", task "angelegt am"), `changed_at` (last changed), `source_time` (the source arose),
`content_date` (the date the content is about). There is no default time field or natural-language
date classifier.
The ambiguous historical subject `tenant` is not automatically mapped: the caller
must know whether its subject is `workspace` or `user_profile`. Neither `available`
nor an operation's `completed` is treated as a lifecycle state. Draft-only `rule`
is not introduced before its source contract is decided.

## Rail contract (`contract.ts`, S0-M)

Glossary keys of the **rail** parameters (SPEC-B57 §5.2 S0, corrected 12:20): one form for every
domain, namely a thing (`entity`), filters as field - comparison - value, a `handle`, and a `page`,
plus the two doors `search` and `execute`. They sit on the existing small form (`get_my_capabilities`
= "Fähigkeiten nachladen" = search, `capability_use` = "Fähigkeit nutzen" = execute); there is no
second path.

Only S1-S3 read this file. Nobody imports it yet (the audit script reads its keys), so there is no
behaviour change. The 23 legacy tools are **not** renamed or translated: they stay raw (R-30) until
S4 replaces them with the rails, with a way back. `document.v1` goes away with the rail contract,
not by renaming. Whoever builds S1-S3 first reads `code-mode-plan-20261028/BESTAND.md` and
`KURZFASSUNG.md`.

Comparisons are the released, closed set `eq ne gt gte lt lte in text`; `participant` is a field, not a
comparison.

## Audit (`scripts/validation/check-b57-model-db-names.ts`)

Measure fixed by the planner on 31.10. before the first acceptance:

- A DB name is every table name and every column name containing an underscore.
- A single-word table (agent, event, tag, tenant ...) counts only as an identifier (JSON field name,
  tool parameter/enum identifier, `<name>:<uuid>` prefix), never as a word in prose.
- Gated regions (system-owned text): `system_prompt`, `tool_description`, `result_field_name`,
  `result_reference_prefix`. Reported only: `tool_identifier`, `message_text`. Excluded: user and
  assistant text and result values.
- Classes: `glossary_key` (approved key of the registry or of the rail contract), `vertragssymbol`
  (legacy call symbol: a tool name, parameter or enum identifier offered by the request's own legacy
  tools; reported, not gated, disappears with S4), `unexplained`. Exit 1 only on unexplained hits in
  gated regions. No hidden allowlist: every class is counted and its distinct names listed.
- Direction metric `metrics.form_error_rounds_per_run` ("Formfehler-Runden je Lauf", extra model rounds
  caused by wrong syntax): reported, not gated. One provider request cannot measure it, so the field
  is documented with `measured: false`; it is measured with the 5.43 measures. Baseline: form errors
  5.6 % over 7 days; direction target 0.

Steps (after publish and integration, through the normal model-input capture):

1. Export the database-name inventory with `scripts/validation/b57-db-name-inventory.sql` in one
   authorised read-only session.
2. Capture the **entire** provider request (`messages` and `tools`); do not feed a hand-picked
   projection or just the registry.
3. `nice -n 10 ionice -c3 pnpm exec tsx scripts/validation/check-b57-model-db-names.ts --db-names <inventory.json> --input <request.json> --output <private-report.json>`.
   Exit 0 passed, 1 unexplained matches, 2 invalid input. No input excerpts are printed. Empty
   inventory or input cannot produce a false PASS.

Target: end of B-57 = 0 everywhere (R-12 unchanged); `vertragssymbol` hits disappear with S4.
