# Schema V1 Flyway migrations

This directory is the only active continuation path after the immutable Schema V1 baseline in
`database/schema-v1/`.

The baseline was re-cut on 2026-10-05: the 61 migrations applied before it are folded into
`database/schema-v1/` and archived, unchanged, in `database/archive/schema-v1-folded-2026-10-05/`.
New migrations start after `V20261005020000` and are applied on top of that baseline.

Migration files must be immutable versioned SQL named
`V<14-digit UTC timestamp>__<lowercase_snake_case_description>.sql`. Once a migration has been
released or applied, never edit, replace, reorder, or reuse its version. Add a later migration
instead.

The directory contains the immutable post-baseline product migrations for Schema V1. The Schema V1
runner deliberately excludes only this README when deriving the migration set and expected Flyway
history.

## Adding or changing a migration invalidates four things, in this order

Learned the hard way on 2026-09-17, twice in one night: the first item aborts the rest, and the
error it raises names neither the file to regenerate nor the command that does it.

1.  **`scripts/db-v1/expected-history.generated.json`** — regenerate with
    `node scripts/db-v1/generate-expected-history.mjs --write`. Until this is current, a fresh build
    stops at `EXPECTED_HISTORY_ARTIFACT_DRIFT: generated history data differs from migrations` and
    nothing after it runs. Expect three digests to move and nothing structural.
2.  **The pinned literal in `scripts/db-v1/lib.test.mjs`** (`flywayHistorySha256`). It is pinned on
    purpose so a changed migration cannot drift in as an incidental artifact update — copy the new
    value from the file regenerated in step 1.
3.  **`database/schema-v1/semantic-inventory.generated.json`** — this one needs a real database.
    `capture` recomputes both digests itself, so never hand-edit it. The gate that fails without it
    says `Schema V1 Fresh and Upgrade differ in schema, owners, ACLs, roles, memberships, or
extensions` — "Upgrade" there is the live build and "Fresh" is this committed file, which is why
    the message does not point at the migration. The command is below the list.

4.  **The host's governed test-db template** rebuilds itself; `schema_hash()` covers
    `database/migrations/*.sql`, so the next run from a tree whose migrations differ detects the
    mismatch and rebuilds. Nothing to do.

Step 3's regeneration command, kept at top level because a fenced block nested inside an ordered
list item is ambiguous enough that the prose gate cannot settle on one form for it:

```bash
pnpm test-db run --mode schema-v1 --timeout 1800 -- bash -lc \
  'pnpm exec tsx scripts/test-db/schema-v1-semantic-inventory.mjs capture \
     --output database/schema-v1/semantic-inventory.generated.json'
```

Both regenerated files are written unformatted, and the prose gate covers `.json`, so run
`prettier --write` on them before committing.

**Prove the inventory delta rather than asserting it.** Diff the old and new `schema_dump` line by
line: every added line must be attributable to an object the migration creates, and no line may
disappear or change shape. A character count is not a proof — a golden that quietly loses a line is
worse than a red gate.

## A merged migration is not an applied migration

Migrations do not run as part of CD. Merging one to `dev` deploys code that expects it while the
database still lacks it, and the deploy can fail its readiness check — which is what happened on
2026-09-17 with the first real migration. CD restores the prior release, so there is no outage, but
`dev-preview` stays behind until someone applies the migration through the `scripts/db-v1/` runner.
Plan the apply together with the merge rather than after it.
