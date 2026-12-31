# Schema V1 migrations folded into the baseline (prepared 2026-10-05)

These 61 Flyway migrations, `V20260916000000` through `V20261005020000`, were applied after the
original Schema V1 cutover and are now part of the baseline package in `database/schema-v1/`.
A fresh database is built from that package alone; Flyway never reads this directory.

They are kept, unchanged, as evidence of how the schema got here. Do not edit them and do not apply
them anywhere: every object they create already exists in `database/schema-v1/schema.sql`, and the
15 global rows they insert are in the `folded-rows` section of `reference-seeds.sql`.

`database/schema-v1/rebaseline.generated.json` binds this set to the new package: the prior package
digest, the prior Flyway history digest (62 rows), the migration-set digest of exactly these files,
the schema dump the new `schema.sql` was cut from, and the new package digest.

Already-migrated clusters were not rebuilt. `scripts/db-v1/rebaseline-registration.sql` re-registered
each in place: it copied its 62 history rows into `sara_migrations.flyway_schema_history_folded`,
left only the version-1 BASELINE row, and rebound the epoch to the new package digest.
`scripts/db-v1/rebaseline-rollback.sql` reverses that without a restore.

This is still Schema V1. The label of this baseline is its date, not a number.
