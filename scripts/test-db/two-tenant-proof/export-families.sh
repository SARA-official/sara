#!/bin/bash
# Exports the most frequent statement families of the runtime role from pg_stat_statements as JSON
# (normalised text with $n placeholders, never data). READ-ONLY: runs one SELECT on the source database.
#   export-families.sh <postgres-url> [limit=30] > families.json
# The source is typically the Demo DB (read access is open) -- pg_stat_statements has no row values.
# Excluded: transaction control, set_config / advisory locks, SET/SHOW/RESET, the proof's own bookkeeping.
set -euo pipefail
URL=${1:?postgres url}; LIMIT=${2:-30}
psql "$URL" -qtAX -v ON_ERROR_STOP=1 -v limit="$LIMIT" <<'SQL'
set default_transaction_read_only = on;
select jsonb_pretty(coalesce(jsonb_agg(f order by f.calls desc), '[]'::jsonb))
from (
  select s.queryid::text as queryid, s.calls, btrim(s.query) as query
  from extensions.pg_stat_statements s
  join pg_roles r on r.oid = s.userid
  where r.rolname = 'sara_app'
    and s.dbid = (select oid from pg_database where datname = current_database())
    and s.query !~* '^\s*(begin|commit|rollback|savepoint|release|set |show |reset |deallocate|prepare |start transaction)'
    and s.query !~* 'set_config\(|pg_advisory|pg_stat_statements'
    and s.query ~* '^\s*(/\*.*?\*/\s*)?(select|with|insert|update|delete)\M'
  order by s.calls desc
  limit :limit
) f;
SQL
