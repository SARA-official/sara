\ir setup.sql
\set expect_leak true
\ir projection.sql
\set phase baseline
\ir rights.sql
set constraints all immediate;
set local role sara_migration_admin;
\ir ../../../database/migrations/V20261216100000__canonical_knowledge_visibility.sql
reset role;
\set expect_leak false
\ir projection.sql
\set phase candidate
\ir rights.sql
\ir writes.sql
\ir measure.sql
rollback;
