# Reviewed reversals for `database/forward/migrations`

Each file here is the reversal of the forward migration with the same id. It exists
because the BRD3 contract requires every one of its three migrations to be
**reversible** — "a `rollbackSql` that drops what it added, and that **refuses**
rather than destroys when the data is not representable by the prior state" — while
the forward mechanism itself is forward-only: `database/forward/manifest.json` has
no `rollback` field, `scripts/db-forward-shared/lib.mjs` reads none, and none of the
23 committed forward migrations ships one.

BRD1 and BRD2 landed their reversals as the `rollbackSql` export of a Kysely module
in `apps/core/src/migrations/`. That directory is immutable provenance — the runners
do not scan or replay it (`docs/agent/database.md`) — so BRD3 does not add to it, and
its reversals have to live somewhere that is neither a second migration nor a
comment. A sibling `*.sql` inside `database/forward/migrations/` is not available:
`scripts/db-forward-shared/v2-manifest-lineage.test.mjs` asserts that the set of
`.sql` filenames in that directory equals the set of manifest ids exactly, so any
extra file there is a lineage failure.

## What these are, and what they are not

- They are **reviewed source**: the exact statements an approver executes to undo a
  BRD3 migration, held to the same standard as the forward file and diffable against
  it.
- They are **the rehearsal's input**: the `BRD3.schema-integrity` rehearsal must
  cover "a guarded rollback that succeeds on clean data and refuses on
  representative data", and this is the artefact it runs.
- They are **not** wired into any runner. Nothing executes a file in this directory
  automatically, and nothing in `scripts/` reads this directory today. Executing one
  is an operator act against a database, which is an owner decision through an
  approver.
- They are **not** an operational data rollback. They restore schema, not data. A
  release-level revert additionally requires a fresh backup and the release
  procedure in `docs/plans/boards/BRD1-test-and-rollback-plan.md#rollback-contract`.

## The refusal shape

Each reversal opens with a guard that takes a `SHARE` lock on every relation it will
inspect and holds it through the drops — closing the guard/drop TOCTOU window — and
then **refuses** if the data it would destroy is not representable by the prior
state. That is the shape BRD2 already uses
(`apps/core/src/migrations/20260713_brd2_02_board_membership_v1.ts`, the
`brd2_membership_down_guard` block). A refusal is a `55000` with a sentence naming
what exists, never a silent drop.

Reverse order, always: `03` before `02` before `01`.
