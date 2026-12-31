import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

import {
  buildForcedTimeline,
  collectMigrationRolePolicies,
  describeFinding,
  scanMigration,
} from './migration-rls-write-scope.mjs'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const read = (path) => readFileSync(resolve(repositoryRoot, path), 'utf8')
const baseline = read('database/schema-v1/schema.sql')
const migrationFiles = readdirSync(resolve(repositoryRoot, 'database/migrations'))
  .filter((name) => name.endsWith('.sql'))
  .sort()
const migrations = migrationFiles.map((name) => ({
  name,
  sql: read(`database/migrations/${name}`),
}))
const corpus = [baseline, ...migrations.map((m) => m.sql)]
const policied = collectMigrationRolePolicies(corpus)
const { timeline, final: forcedAtEnd } = buildForcedTimeline({
  baselineSql: baseline,
  migrationSqls: migrations.map((m) => m.sql),
})

// ---------------------------------------------------------------------------------------------
// The corpus gate. This is the one that runs against what actually ships.
// ---------------------------------------------------------------------------------------------

test('no migration writes to a forced table without a bracket or a migration-role policy', () => {
  const findings = migrations.flatMap(({ name, sql }, index) =>
    scanMigration(sql, { file: name, forcedAtStart: timeline[index], policied })
  )
  assert.deepEqual(
    findings.map(describeFinding),
    [],
    `\n${findings.map(describeFinding).join('\n')}\n`
  )
})

test('the baseline really does ship the tables this gate was written for', () => {
  // Since the 2026-10-05 baseline the BRD3 slices are folded into schema.sql, so the forced set a
  // NEW migration starts from is the baseline's own. entity_type_definition and tenant are forced
  // without a migration-role policy -- a write to them needs the bracket, which is the case this
  // gate exists to defend. If either stops being forced, fail loudly rather than quietly.
  const forcedAtStart = timeline[0] ?? forcedAtEnd
  assert.ok(forcedAtStart.has('entity_type_definition'))
  assert.ok(forcedAtStart.has('tenant'))
  assert.equal(policied.has('entity_type_definition'), false)
  assert.ok(forcedAtStart.has('entity_field_definition'))
  // The counter-case: the projection tables are forced AND policied, so the scanner must not flag
  // a write to them.
  assert.ok(forcedAtStart.has('object_projection_head'))
  assert.ok(policied.has('object_projection_head'))
  assert.ok(policied.has('object_projection_transition'))
})

// ---------------------------------------------------------------------------------------------
// Both poles, on synthetic input, so the detector is proven able to say "no" as well as "yes".
// ---------------------------------------------------------------------------------------------

const F = new Set(['t'])
const none = new Set()

test('an unbracketed write to a forced table is caught', () => {
  const findings = scanMigration('INSERT INTO public.t (a) VALUES (1);', {
    forcedAtStart: F,
    policied: none,
  })
  assert.equal(findings.length, 1)
  assert.equal(findings[0].table, 't')
  assert.equal(findings[0].line, 1)
  assert.match(describeFinding(findings[0]), /matches zero rows/u)
})

test('UPDATE and DELETE are caught too, not only INSERT', () => {
  for (const statement of ['UPDATE public.t SET a = 1;', 'DELETE FROM public.t WHERE a = 1;']) {
    assert.equal(
      scanMigration(statement, { forcedAtStart: F, policied: none }).length,
      1,
      statement
    )
  }
})

test('a write inside an open NO FORCE bracket is accepted', () => {
  const sql = [
    'ALTER TABLE public.t NO FORCE ROW LEVEL SECURITY;',
    'INSERT INTO public.t (a) VALUES (1);',
    'ALTER TABLE public.t FORCE ROW LEVEL SECURITY;',
  ].join('\n')
  assert.deepEqual(scanMigration(sql, { forcedAtStart: F, policied: none }), [])
})

test('a write AFTER the bracket closes is caught again', () => {
  const sql = [
    'ALTER TABLE public.t NO FORCE ROW LEVEL SECURITY;',
    'ALTER TABLE public.t FORCE ROW LEVEL SECURITY;',
    'INSERT INTO public.t (a) VALUES (1);',
  ].join('\n')
  assert.equal(scanMigration(sql, { forcedAtStart: F, policied: none }).length, 1)
})

test("another table's bracket does not cover this one", () => {
  const sql = [
    'ALTER TABLE public.other NO FORCE ROW LEVEL SECURITY;',
    'INSERT INTO public.t (a) VALUES (1);',
  ].join('\n')
  assert.equal(scanMigration(sql, { forcedAtStart: F, policied: none }).length, 1)
})

test('a migration-role policy is the other accepted remedy', () => {
  const findings = scanMigration('INSERT INTO public.t (a) VALUES (1);', {
    forcedAtStart: F,
    policied: new Set(['t']),
  })
  assert.deepEqual(findings, [])
})

test('a write to an unforced table is not this gate’s business', () => {
  assert.deepEqual(
    scanMigration('INSERT INTO public.u (a) VALUES (1);', {
      forced: F,
      policied: none,
    }),
    []
  )
})

test('a write inside a function body is deferred, not migration-time, and is not flagged', () => {
  const sql = [
    'CREATE OR REPLACE FUNCTION public.f() RETURNS TRIGGER',
    'LANGUAGE plpgsql',
    'AS $body$',
    'BEGIN',
    '  INSERT INTO public.t (a) VALUES (1);',
    '  RETURN NEW;',
    'END',
    '$body$;',
  ].join('\n')
  assert.deepEqual(scanMigration(sql, { forcedAtStart: F, policied: none }), [])
})

test('a write inside a DO block IS migration-time and is flagged', () => {
  const sql = ['DO $x$', 'BEGIN', '  INSERT INTO public.t (a) VALUES (1);', 'END', '$x$;'].join(
    '\n'
  )
  assert.equal(scanMigration(sql, { forcedAtStart: F, policied: none }).length, 1)
})

test('a write after a function body closes is flagged again', () => {
  const sql = [
    'CREATE FUNCTION public.f() RETURNS void AS $b$',
    '  INSERT INTO public.t (a) VALUES (1);',
    '$b$;',
    'INSERT INTO public.t (a) VALUES (2);',
  ].join('\n')
  const findings = scanMigration(sql, { forcedAtStart: F, policied: none })
  assert.equal(findings.length, 1)
  assert.equal(findings[0].line, 4)
})

test('a commented-out write is not a write', () => {
  assert.deepEqual(
    scanMigration('-- INSERT INTO public.t (a) VALUES (1);', {
      forced: F,
      policied: none,
    }),
    []
  )
})

test('the timeline carries forced state forward between migrations, in order', () => {
  const { timeline: tl, final } = buildForcedTimeline({
    baselineSql: 'ALTER TABLE public.a FORCE ROW LEVEL SECURITY;',
    migrationSqls: [
      'ALTER TABLE public.b FORCE ROW LEVEL SECURITY;',
      'INSERT INTO public.b (x) VALUES (1);',
    ],
  })
  assert.deepEqual([...tl[0]], ['a'])
  assert.deepEqual([...tl[1]].sort(), ['a', 'b'])
  assert.deepEqual([...final].sort(), ['a', 'b'])
  // The second migration writes to a table the FIRST one forced: the cross-file case.
  assert.equal(
    scanMigration('INSERT INTO public.b (x) VALUES (1);', {
      forcedAtStart: tl[1],
      policied: none,
    }).length,
    1
  )
})

test('a table this migration creates and forces later is not forced at its seed', () => {
  const sql = [
    'CREATE TABLE IF NOT EXISTS public.t (a int);',
    'INSERT INTO public.t (a) VALUES (1);',
    'ALTER TABLE public.t FORCE ROW LEVEL SECURITY;',
  ].join('\n')
  assert.deepEqual(scanMigration(sql, { forcedAtStart: new Set(), policied: none }), [])
  assert.ok(buildForcedTimeline({ baselineSql: '', migrationSqls: [sql] }).final.has('t'))
})

test('the real baseline forces a realistic number of tables', () => {
  assert.ok(forcedAtEnd.size > 300, `forced-table count looks wrong: ${forcedAtEnd.size}`)
})
