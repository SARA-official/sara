# Knowledge visibility migration probe

Use a disposable Schema V1 clone only. The setup commits synthetic rows in
that clone. It uses replication mode for records whose unrelated upstream
history is absent. Before reading, it checks that replication mode is back to
origin, triggers are enabled, composite unit references resolve, and both
candidate and projection predecessor joins are populated.

The upgrade probe requires the original development history, which the self-hosted repository does not include. For a current clone use `fresh.sql` as described below.

Run the upgrade probe from the S9 checkout (7a6432d2cd), with PROBE set to
the absolute path of this directory in the S74 checkout.

```sh
export PROBE
pnpm test-db run --mode schema-v1 --timeout 285 -- bash -c '
  psql -X -v ON_ERROR_STOP=1 -v scaled=1 -h "$SARA_TEST_HOST_ADDRESS" \
    -p "$SARA_TEST_HOST_PORT" -U supabase_admin -d "$SARA_TEST_DATABASE_NAME" \
    -f "$PROBE/upgrade.sql"'
```

The migration runs as sara_migration_admin. Baseline and candidate reads use
sara_app on the same connection. For each comparison, the last three numbers
are the candidate row count, baseline minus candidate, and candidate minus
baseline (EXCEPT ALL). The 90 full comparisons (fu) cover the parent and 14
dependent tables in bulk mode. The 288 targeted comparisons (fi) include the
resolver and repeat the six contexts in bulk, scalar and point modes. The
owner, unbound actor, foreign tenant, peer and owner of a newly private note
are followed by that peer after revocation.

Projection 5117 is a separate negative control. The expected count changes
from positive to zero. Six stale relationships are checked one by one under
the unique population key. A point write and rollback and adversarial page
hints follow the comparisons. The migration itself rolls back.

For a fresh clone already containing the migration use fresh.sql instead.
It compares the modes against bulk and checks revocation across transactions
on the same backend. Omit the scaled variable for the small fixture alone.
