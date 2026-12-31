-- Read-only metadata export for check-b57-model-db-names.ts, one psql session.
-- Use the governed Demo connection; never put credentials in an evidence file.
-- Run after ONLINE, not during the shared measurement/publish window.
BEGIN READ ONLY;
SET LOCAL statement_timeout = '5s';
SELECT json_agg(row_to_json(names) ORDER BY names.kind, names.name)
FROM (
  SELECT DISTINCT table_name AS name, 'table'::text AS kind
  FROM information_schema.tables
  WHERE table_schema = 'public'
  UNION
  SELECT DISTINCT column_name AS name, 'column'::text AS kind
  FROM information_schema.columns
  WHERE table_schema = 'public'
) AS names;
ROLLBACK;
