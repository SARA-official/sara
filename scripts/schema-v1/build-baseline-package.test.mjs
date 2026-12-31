import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'

import { assertSafeBaselineSchema, normalizeSchemaDump } from './build-baseline-package.mjs'

test('normalization removes only restriction tokens and adds the governed transaction', () => {
  const raw = `-- PostgreSQL database dump

\\restrict abc123
-- Dumped from database version 17.6
-- Dumped by pg_dump version 17.6
CREATE EXTENSION IF NOT EXISTS pageinspect WITH SCHEMA public;
-- PostgreSQL database dump complete
\\unrestrict abc123
`
  const normalized = normalizeSchemaDump(raw)
  assert.match(normalized, /\\set ON_ERROR_STOP on\n\nBEGIN;/u)
  assert.match(normalized, /CREATE EXTENSION IF NOT EXISTS pageinspect/u)
  assert.doesNotMatch(normalized, /\\restrict|\\unrestrict/u)
  assert.match(normalized, /COMMIT;\n$/u)
})

test('pageinspect grant validation is exact and does not cross SQL statements', () => {
  const applicationGrant = `GRANT EXECUTE ON FUNCTION public.sara_email_sparse_candidate_page_lookup(uuid) TO service_role;
GRANT EXECUTE ON FUNCTION public.page_checksum(bytea, integer) TO supabase_admin;`
  assert.equal(assertSafeBaselineSchema(applicationGrant), applicationGrant)
  assert.throws(
    () =>
      assertSafeBaselineSchema(
        'GRANT EXECUTE ON FUNCTION public.page_checksum(bytea, integer) TO service_role;'
      ),
    /pageinspect runtime grants/u
  )
})

test('credential validation permits auth policy literals but rejects verifier material', () => {
  const policyLiteral = "auth_method = 'scram-sha-256'"
  assert.equal(assertSafeBaselineSchema(policyLiteral), policyLiteral)
  assert.throws(
    () => assertSafeBaselineSchema("COMMENT ON ROLE example IS 'SCRAM-SHA-256$4096:salt$stored:server';"),
    /credentials/u
  )
})

test('committed baseline package and generated provenance are current', async () => {
  const { spawnSync } = await import('node:child_process')
  const result = spawnSync(process.execPath, ['scripts/schema-v1/build-baseline-package.mjs', '--check'], {
    cwd: process.cwd(),
    encoding: 'utf8',
  })
  assert.equal(result.status, 0, result.stderr)
  const schema = readFileSync('database/schema-v1/schema.sql', 'utf8')
  assert.doesNotMatch(schema, /sara_v1_epoch|SCRAM-SHA-256/u)
  assert.doesNotMatch(
    schema,
    /^GRANT [^\n]* ON FUNCTION public\.(?:brin_|bt_|fsm_|gist_|hash_|heap_|page_|tuple_data_split)[^;\n]* TO service_role;$/mu
  )
})
