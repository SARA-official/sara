\ir setup.sql
\set expect_leak false
\ir projection.sql
\set phase baseline
\ir rights.sql
\set phase fresh
\ir rights.sql
\ir writes.sql
\ir measure.sql
commit;
\ir pages.sql
