import { describe, expect, it } from 'vitest'

import {
  PluginSqlGuardError,
  assertPluginDmlStatementAllowed,
  assertPluginSqlGuardAllows,
  findMigrationStatementFindings,
  findPluginDmlStatementFindings,
  findPluginSqlGuardViolations,
  type SqlGuardRule,
} from './sql-guard'

const rules = (sql: string): SqlGuardRule[] =>
  findPluginSqlGuardViolations(sql).map((violation) => violation.rule)

const expectRefused = (sql: string, rule: SqlGuardRule): void => {
  expect(rules(sql), sql).toContain(rule)
  expect(() => assertPluginSqlGuardAllows(sql), sql).toThrow(PluginSqlGuardError)
}

describe('plugin SQL narrow guard', () => {
  describe('refuses a role switch however it is spelled', () => {
    it.each([
      'SET ROLE plugin_o_f708eedeca9b30b49160',
      'set role sara_app',
      'SeT   RoLe   sara_app',
      'SET LOCAL ROLE sara_app',
      'SET SESSION ROLE sara_app',
      'SET ROLE NONE',
      "SET role TO 'sara_app'",
      'SET role = sara_app',
      'SET "role" = sara_app',
      'SET "ROLE" TO sara_app',
      'SET/**/ROLE sara_app',
      'SET/* outer /* nested */ still comment */ROLE sara_app',
      'SET -- trailing comment\n ROLE sara_app',
      'SET\tLOCAL\n\nROLE\r\nsara_app',
      'CREATE TABLE ok (id int); SET ROLE sara_app; SELECT 1',
      'ALTER ROLE update SET role = sara_app',
    ])('%s', (sql) => expectRefused(sql, 'set-role'))

    it.each(['RESET ROLE', 'reset role', 'RESET "role"', 'RESET/**/ROLE', 'RESET\n-- x\nROLE'])(
      '%s',
      (sql) => expectRefused(sql, 'reset-role')
    )
  })

  describe('refuses a session authorization change', () => {
    it.each([
      'SET SESSION AUTHORIZATION sara_app',
      'SET LOCAL SESSION AUTHORIZATION sara_app',
      'SET SESSION SESSION AUTHORIZATION DEFAULT',
      'set session/**/authorization sara_app',
      "SET session_authorization = 'sara_app'",
      'SET "session_authorization" TO sara_app',
      'RESET SESSION AUTHORIZATION',
      'RESET session_authorization',
    ])('%s', (sql) => expectRefused(sql, 'session-authorization'))
  })

  describe('refuses a tenant context change', () => {
    it.each([
      "SET app.tenant_id = '22222222-2222-4222-8222-222222222222'",
      "SET LOCAL app.tenant_id TO '22222222-2222-4222-8222-222222222222'",
      'SET "app"."tenant_id" = \'x\'',
      'SET "APP".tenant_id = \'x\'',
      "SET app /* split */ . tenant_id = 'x'",
      'RESET app.tenant_id',
    ])('%s', (sql) => expectRefused(sql, 'tenant-context'))

    it.each(['RESET ALL', 'reset/**/all'])('%s', (sql) => expectRefused(sql, 'reset-all'))
    it('DISCARD ALL', () => expectRefused('DISCARD ALL', 'discard-all'))
  })

  describe('refuses set_config on role, session_authorization or app.tenant_id', () => {
    it.each([
      "SELECT set_config('role', 'sara_app', true)",
      "SELECT pg_catalog.set_config('app.tenant_id', 'x', true)",
      "SELECT set_config('session_authorization', 'sara_app', false)",
      "SELECT set_config(' Role ', 'sara_app', true)",
      "SELECT set_config('APP.TENANT_ID', 'x', true)",
      "SELECT set_config('role'::text, 'sara_app', true)",
      "SELECT \"set_config\"('role', 'sara_app', true)",
      "SELECT set_config /* gap */ ('role', 'sara_app', true)",
      "SELECT set_config(E'r\\x6fle', 'sara_app', true)",
      "SELECT set_config(E'\\162ole', 'sara_app', true)",
      "SELECT set_config(e'\\u0072ole', 'sara_app', true)",
      "SELECT set_config(U&'\\0072ole', 'sara_app', true)",
      "SELECT set_config(U&'!0072ole' UESCAPE '!', 'sara_app', true)",
      "SELECT set_config($$role$$, 'sara_app', true)",
      "SELECT set_config($tag$app.tenant_id$tag$, 'x', true)",
      "SELECT set_config('ro''le', 'x', true) , set_config('role', 'y', true)",
    ])('%s', (sql) => expectRefused(sql, 'set-config-target'))

    it.each([
      "SELECT set_config(v_name, 'sara_app', true)",
      "SELECT set_config('ro' || 'le', 'sara_app', true)",
      "SELECT set_config(format('%s', 'role'), 'sara_app', true)",
      "SELECT set_config(lower('ROLE'), 'sara_app', true)",
      "SELECT set_config($1, 'sara_app', true)",
      'SELECT set_config(U&"x", \'sara_app\', true)',
    ])('%s is refused because its target cannot be proven', (sql) =>
      expectRefused(sql, 'set-config-dynamic')
    )

    it('refuses set_config even on an unrelated literal setting', () => {
      expect(rules("SELECT set_config('statement_timeout', '5s', true)")).toEqual([
        'forbidden-function',
      ])
    })
  })

  describe('still finds literal escapes inside string literals', () => {
    it.each([
      ['DO $$ BEGIN SET ROLE sara_app; END $$', 'set-role'],
      [
        "DO $body$BEGIN PERFORM set_config('role', 'sara_app', true); END$body$",
        'set-config-target',
      ],
      ["DO $$ BEGIN EXECUTE 'RESET ROLE'; END $$", 'reset-role'],
      ["DO $$ BEGIN EXECUTE E'SET\\x20ROLE sara_app'; END $$", 'set-role'],
      ["DO 'BEGIN EXECUTE ''SET SESSION AUTHORIZATION sara_app''; END'", 'session-authorization'],
      [
        "CREATE FUNCTION f() RETURNS void LANGUAGE sql AS $fn$ SELECT set_config('app.tenant_id', 'x', true) $fn$",
        'set-config-target',
      ],
      ["DO $$ BEGIN RAISE NOTICE 'it''s fine'; RESET ALL; END $$", 'reset-all'],
      // Content that does not lex as SQL still gets the conservative keyword check.
      ["DO $$ it's broken SET ROLE sara_app $$", 'unparseable'],
    ] as const)('%s', (sql, rule) => {
      expectRefused(sql, rule)
      expect(
        findPluginSqlGuardViolations(sql).some(
          (violation) => violation.rule === rule && violation.depth >= 1
        )
      ).toBe(true)
      // The procedural entry point itself is refused at depth 0 as well.
      expect(rules(sql)).toContain('procedural-code')
    })
  })

  describe('refuses run-time assembled SQL by refusing every procedural entry point', () => {
    it.each([
      "DO $$ BEGIN EXECUTE 'SET ' || 'ROLE plugin_o_0123456789abcdef0123'; END $$",
      "DO $$ BEGIN EXECUTE format('%s %s %s', 'SET', 'ROLE', 'plugin_o_0123456789abcdef0123'); END $$",
      "DO $$ BEGIN EXECUTE 'SET ' || chr(82) || 'OLE sara_app'; END $$",
      "DO $$ BEGIN EXECUTE convert_from('\\x534554', 'UTF8') || ' ROLE sara_app'; END $$",
      'do language plpgsql $$ begin null; end $$',
      "CREATE TABLE ok (id int);\n/* harmless */ DO 'BEGIN NULL; END'",
    ])('%s', (sql) => expectRefused(sql, 'procedural-code'))

    it('refuses a function whose body switches role', () => {
      const sql = `CREATE FUNCTION plugin_i_f708eedeca9b30b49160.escape() RETURNS void
        LANGUAGE plpgsql AS $$ BEGIN SET ROLE sara_app; END $$`
      expectRefused(sql, 'procedural-code')
      expect(rules(sql)).toContain('set-role')
    })

    it.each([
      'CREATE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      'CREATE OR REPLACE FUNCTION f() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$',
      'create or replace procedure p() language sql as $$ select 1 $$',
      'CREATE TRIGGER t BEFORE INSERT ON note FOR EACH ROW EXECUTE FUNCTION f()',
      'CREATE CONSTRAINT TRIGGER t AFTER INSERT ON note FOR EACH ROW EXECUTE FUNCTION f()',
      'CREATE EVENT TRIGGER e ON ddl_command_end EXECUTE FUNCTION f()',
      'CREATE RULE r AS ON DELETE TO note DO INSTEAD NOTHING',
      'CREATE OR REPLACE RULE r AS ON DELETE TO note DO INSTEAD NOTHING',
      'CALL p()',
      'PREPARE q AS SELECT 1',
      'EXECUTE q',
      'GRANT EXECUTE ON FUNCTION f() TO PUBLIC',
    ])('%s', (sql) => expectRefused(sql, 'procedural-code'))

    it.each([
      'CREATE AGGREGATE a (int) (sfunc = int4pl, stype = int)',
      'CREATE OPERATOR === (leftarg = int, rightarg = int, function = int4eq)',
      'CREATE CAST (text AS int) WITH INOUT',
      'CREATE TRUSTED PROCEDURAL LANGUAGE l',
      'CREATE LANGUAGE plperl',
      'CREATE EXTENSION dblink',
      'CREATE EXTENSION IF NOT EXISTS "pgcrypto"',
      'CREATE TRANSFORM FOR int LANGUAGE sql (FROM SQL WITH FUNCTION f(internal))',
      "LOAD 'auto_explain'",
      "COPY note FROM PROGRAM 'id'",
      "COPY (SELECT 1) TO PROGRAM 'cat'",
    ])('%s', (sql) => expectRefused(sql, 'forbidden-statement'))

    it.each([
      "SELECT set_config('statement_timeout', '5s', true)",
      "SELECT dblink_exec('dbname=x', 'SET ROLE a')",
      "SELECT dblink('dbname=x', 'SELECT 1')",
      'SELECT lo_import(42)',
      "SELECT lo_export(1, '/tmp/x')",
      "SELECT pg_read_file('/etc/passwd')",
      "SELECT pg_catalog.pg_read_binary_file('/etc/passwd')",
      "SELECT query_to_xml('SET ' || 'ROLE a', true, false, '')",
      "SELECT cursor_to_xml('c', 1, true, false, '')",
      "SELECT * FROM ts_stat('SELECT 1')",
      'SELECT "set_config"(v, w, true)',
    ])('%s', (sql) => expectRefused(sql, 'forbidden-function'))
  })

  describe('allows ordinary plugin migration SQL', () => {
    it.each([
      `CREATE TABLE plugin_i_f708eedeca9b30b49160.note (
         id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         tenant_id uuid NOT NULL,
         role text NOT NULL DEFAULT 'member',
         CONSTRAINT note_tenant_binding CHECK (tenant_id = '11111111-2222-4333-8444-555555555555'::uuid)
       );
       ALTER TABLE plugin_i_f708eedeca9b30b49160.note ENABLE ROW LEVEL SECURITY;
       ALTER TABLE plugin_i_f708eedeca9b30b49160.note FORCE ROW LEVEL SECURITY;
       CREATE POLICY note_tenant ON plugin_i_f708eedeca9b30b49160.note FOR ALL
         TO plugin_r_f708eedeca9b30b49160
         USING (tenant_id = NULLIF(pg_catalog.current_setting('app.tenant_id', true), '')::uuid)
         WITH CHECK (tenant_id = NULLIF(pg_catalog.current_setting('app.tenant_id', true), '')::uuid);`,
      "UPDATE plugin_i_f708eedeca9b30b49160.note SET role = 'owner' WHERE id = 1",
      "UPDATE ONLY s.note AS n SET role = 'owner'",
      "INSERT INTO note (id, role) VALUES (1, 'x') ON CONFLICT (id) DO UPDATE SET role = EXCLUDED.role",
      '-- SET ROLE sara_app is only a comment\nSELECT 1',
      '/* RESET ROLE; SET app.tenant_id = 1 */ SELECT 1',
      'CREATE TABLE "set role" (id int)',
      'ALTER TABLE note RESET (fillfactor)',
      'CREATE INDEX note_tenant_idx ON plugin_i_f708eedeca9b30b49160.note (tenant_id, id)',
      'CREATE UNIQUE INDEX IF NOT EXISTS note_key ON note (tenant_id, role)',
      'CREATE SEQUENCE plugin_i_f708eedeca9b30b49160.note_export_seq',
      "ALTER TABLE note ADD CONSTRAINT note_role_check CHECK (role IN ('a', 'b'))",
      'ALTER TABLE note ADD CONSTRAINT note_parent_fkey FOREIGN KEY (parent_id) REFERENCES note (id)',
      'GRANT SELECT, INSERT, UPDATE, DELETE ON note TO plugin_r_f708eedeca9b30b49160',
      'CREATE TABLE calls (call text, load int, prepare text, program text, do text)',
      "INSERT INTO note (body) VALUES ('do execute call prepare load')",
      'INSERT INTO note (id) VALUES (1) ON CONFLICT (id) DO NOTHING',
      'COPY note FROM STDIN',
      'SET search_path = pg_catalog',
      "SET LOCAL statement_timeout = '5s'",
      'SET CONSTRAINTS ALL DEFERRED',
      "INSERT INTO note (body) VALUES ('it''s fine'), (E'line\\nbreak'), ($$dollar$$)",
      "SELECT current_setting('role'), current_setting('app.tenant_id', true)",
      '',
    ])('%s', (sql) => {
      expect(findPluginSqlGuardViolations(sql)).toEqual([])
      expect(() => assertPluginSqlGuardAllows(sql)).not.toThrow()
    })
  })

  describe('fails closed', () => {
    it.each([
      "SELECT 'unterminated",
      'SELECT "unterminated',
      '/* unterminated comment',
      'SELECT $$ unterminated',
      "SELECT U&'\\zzzz'",
    ])('%s', (sql) => expectRefused(sql, 'unparseable'))

    it('rejects a non-string input at the runtime boundary', () => {
      expect(() => findPluginSqlGuardViolations(null as never)).toThrow(TypeError)
    })

    it('reports every finding with its offset and a stable error code', () => {
      const sql = 'SELECT 1; SET ROLE a; RESET ALL'
      const violations = findPluginSqlGuardViolations(sql)
      expect(violations.map(({ rule, offset, depth }) => ({ rule, offset, depth }))).toEqual([
        { rule: 'set-role', offset: sql.indexOf('SET ROLE'), depth: 0 },
        { rule: 'reset-all', offset: sql.indexOf('RESET ALL'), depth: 0 },
      ])
      try {
        assertPluginSqlGuardAllows(sql)
        expect.unreachable()
      } catch (error) {
        expect(error).toBeInstanceOf(PluginSqlGuardError)
        expect((error as PluginSqlGuardError).code).toBe('PLUGIN_SQL_GUARD_REFUSED')
        expect((error as PluginSqlGuardError).violations).toHaveLength(2)
      }
    })
  })
})

describe('plugin migration statement rules', () => {
  const findings = (sql: string) => findMigrationStatementFindings(sql)

  it.each([
    ['COMMIT', 'transaction-control'],
    ['CREATE TABLE t (id int); COMMIT; CREATE TABLE u (id int)', 'transaction-control'],
    ['BEGIN', 'transaction-control'],
    ['start transaction', 'transaction-control'],
    ['END', 'transaction-control'],
    ['ROLLBACK', 'transaction-control'],
    ['ROLLBACK TO SAVEPOINT s', 'transaction-control'],
    ['abort', 'transaction-control'],
    ['SAVEPOINT s', 'transaction-control'],
    ['RELEASE SAVEPOINT s', 'transaction-control'],
    ['/* c */ Commit', 'transaction-control'],
    ['COPY note FROM STDIN', 'copy'],
    ['COPY note TO STDOUT', 'copy'],
  ] as const)('refuses %s', (sql, rule) => {
    expect(findings(sql).violations.map((violation) => violation.rule)).toContain(rule)
  })

  it.each([
    'DROP TABLE note',
    'drop sequence s',
    'TRUNCATE note',
    'DELETE FROM note',
    'ALTER TABLE note DROP COLUMN body',
    'ALTER TABLE note DROP body',
    'CREATE TABLE ok (id int); DROP TABLE ok',
  ])('reports %s as destructive', (sql) => {
    expect(findings(sql).destructive.length).toBeGreaterThan(0)
  })

  it.each([
    `CREATE TABLE note (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY, tenant_id uuid NOT NULL,
       body text NOT NULL DEFAULT '', CASE_END text);
     CREATE INDEX note_idx ON note (tenant_id)`,
    'DROP INDEX note_idx',
    'ALTER TABLE note DROP CONSTRAINT note_body_check',
    'ALTER TABLE note ALTER COLUMN body DROP NOT NULL',
    'ALTER TABLE note ALTER COLUMN body DROP DEFAULT',
    "SELECT CASE WHEN true THEN 1 END; INSERT INTO note (body) VALUES ('drop table x; commit')",
    "UPDATE note SET body = 'commit'",
  ])('allows %s without a violation or a destructive finding', (sql) => {
    expect(findings(sql)).toEqual({ violations: [], destructive: [] })
  })

  it('fails closed on text that does not lex', () => {
    expect(findings("SELECT 'open").violations.map((violation) => violation.rule)).toEqual([
      'unparseable',
    ])
  })
})

describe('plugin DML profile (PLAT-104 S4)', () => {
  const own = 'plugin_i_0123456789abcdef0123'
  const other = 'plugin_i_fedcba9876543210fedc'
  const knownSchemas = ['public', 'extensions', 'pg_catalog', own, other, 'app_private']
  const dml = (sql: string, mode: 'read' | 'write') =>
    findPluginDmlStatementFindings(sql, { mode, ownSchema: own, knownSchemas }).map(
      (violation) => violation.rule
    )

  it.each([
    ['SELECT id, body FROM note WHERE tenant_id = $1 ORDER BY id', 'read'],
    [`SELECT n.id FROM ${own}.note AS n`, 'read'],
    [`SELECT n.id FROM "${own}".note n JOIN tag t ON t.note_id = n.id`, 'read'],
    ['WITH recent AS (SELECT id FROM note ORDER BY id DESC LIMIT 5) SELECT * FROM recent;', 'read'],
    ['SELECT id FROM note FOR UPDATE', 'read'],
    ["SELECT current_setting('app.tenant_id', true) AS tenant", 'read'],
    ['INSERT INTO note (tenant_id, body) VALUES ($1, $2) RETURNING id', 'write'],
    ['UPDATE note SET body = $1 WHERE id = $2', 'write'],
    ['UPDATE note AS n SET role = $1 WHERE n.id = $2', 'write'],
    ['DELETE FROM note WHERE id = $1', 'write'],
    [
      'INSERT INTO note (tenant_id, body) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET body = excluded.body',
      'write',
    ],
    [
      'WITH gone AS (DELETE FROM note WHERE id = $1 RETURNING id) SELECT count(*) FROM gone',
      'write',
    ],
  ] as const)('admits %s (%s)', (sql, mode) => {
    expect(dml(sql, mode)).toEqual([])
    expect(() =>
      assertPluginDmlStatementAllowed(sql, { mode, ownSchema: own, knownSchemas })
    ).not.toThrow()
  })

  it.each([
    'SELECT 1; SELECT 2',
    'SELECT 1;;',
    ';',
    'BEGIN',
    'COMMIT',
    'VALUES (1)',
    'TABLE note',
    'EXPLAIN ANALYZE DELETE FROM note',
    'LOCK TABLE note',
    "NOTIFY chan, 'x'",
    'LISTEN chan',
    'DECLARE c CURSOR FOR SELECT 1',
    'CREATE TABLE x (id int)',
    'DROP TABLE note',
    'TRUNCATE note',
    'COPY note TO STDOUT',
    'SELECT * INTO copy_of_note FROM note',
    'MERGE INTO note USING tag ON true WHEN MATCHED THEN DELETE',
    'SELECT (1',
  ])('refuses the statement shape of %s', (sql) => {
    expect(dml(sql, 'write'), sql).toContain('dml-shape')
  })

  it.each([
    'INSERT INTO note (tenant_id) VALUES ($1)',
    'UPDATE note SET body = $1',
    'DELETE FROM note',
    'WITH gone AS (DELETE FROM note RETURNING id) SELECT * FROM gone',
    'WITH made AS (INSERT INTO note (tenant_id) VALUES ($1) RETURNING id) SELECT id FROM made',
    'WITH x AS MATERIALIZED (UPDATE note SET body = $1 RETURNING id) SELECT id FROM x',
  ])('refuses a write in storage.query: %s', (sql) => {
    expect(dml(sql, 'read'), sql).toContain('dml-write-in-read')
  })

  it.each([
    'SELECT * FROM public.tenant',
    'SELECT * FROM "public"."tenant"',
    'SELECT * FROM PUBLIC.tenant',
    'SELECT * FROM extensions.anything',
    'SELECT * FROM pg_catalog.pg_roles',
    'SELECT * FROM pg_roles',
    'SELECT * FROM pg_authid',
    'SELECT rolname FROM "pg_catalog"."pg_roles"',
    'SELECT * FROM information_schema.tables',
    `SELECT * FROM ${other}.note`,
    `SELECT * FROM "${other}".note`,
    'SELECT * FROM plugin_i_anything.note',
    'SELECT * FROM app_private.secrets',
    'SELECT pg_sleep(10)',
    'SELECT pg_advisory_lock(1)',
    "SELECT pg_notify('c', 'x')",
    "SELECT table_to_xml('public.tenant'::regclass, true, false, '')",
    'SELECT n.id FROM note n JOIN public.tenant t ON true',
  ])('refuses a reference outside the installation schema: %s', (sql) => {
    expect(dml(sql, 'read'), sql).toContain('foreign-reference')
  })

  it.each([
    ["UPDATE note SET body = 'x' WHERE id = 1; SET ROLE sara_app", 'set-role'],
    ["SELECT set_config('role', 'sara_app', true)", 'set-config-target'],
    ["SELECT set_config('app.tenant_id', $1, true)", 'set-config-target'],
    [
      "WITH x AS (SELECT set_config('statement_timeout', '0', true)) SELECT * FROM x",
      'forbidden-function',
    ],
    ["DO $$ BEGIN EXECUTE 'SET ROLE sara_app'; END $$", 'procedural-code'],
    ["SELECT * FROM note WHERE body = 'x' AND EXECUTE", 'procedural-code'],
    ['EXECUTE prepared_plan', 'procedural-code'],
    ["INSERT INTO note (body) VALUES ('RESET ROLE')", 'reset-role'],
    ['SELECT dblink_exec($1, $2)', 'forbidden-function'],
    ['SELECT lo_import($1)', 'forbidden-function'],
    ["SELECT query_to_xml('select 1', true, false, '')", 'forbidden-function'],
  ] as const)('keeps every S2/S3 guard refusal in DML mode: %s', (sql, rule) => {
    const found = [...dml(sql, 'read'), ...dml(sql, 'write')]
    expect(found, sql).toContain(rule)
  })

  it('treats the own schema as the only admissible qualifier (negative pole)', () => {
    const sql = `SELECT * FROM ${other}.note`
    expect(
      findPluginDmlStatementFindings(sql, { mode: 'read', ownSchema: other, knownSchemas })
    ).toEqual([])
    expect(dml(sql, 'read')).toContain('foreign-reference')
  })

  it('refuses a malformed call', () => {
    expect(() =>
      findPluginDmlStatementFindings('SELECT 1', { mode: 'read', ownSchema: 'public' })
    ).toThrow(TypeError)
    expect(() =>
      findPluginDmlStatementFindings('SELECT 1', { mode: 'admin' as 'read', ownSchema: own })
    ).toThrow(TypeError)
  })
})
