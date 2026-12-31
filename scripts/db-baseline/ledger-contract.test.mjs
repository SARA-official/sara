import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { assertArtifactPolicy, findTopLevelDataStatements, sha256 } from './lib.mjs'

const descriptorPath = 'database/baseline/components/40-migration-ledger.component.json'
const sqlPath = 'database/baseline/sql/40-migration-ledger.sql'
const descriptor = JSON.parse(readFileSync(descriptorPath, 'utf8'))
const sqlBytes = readFileSync(sqlPath)
const sql = sqlBytes.toString('utf8')

test('migration-ledger descriptor matches the frozen component contract and exact SQL bytes', () => {
  assert.deepEqual(
    {
      schema: descriptor.schema,
      id: descriptor.id,
      kind: descriptor.kind,
      order: descriptor.order,
      data_policy: descriptor.data_policy,
      requires: descriptor.requires,
      files: descriptor.files,
    },
    {
      schema: 'sara.db-baseline.component.v1',
      id: 'migration-ledger',
      kind: 'migration-ledger',
      order: 40,
      data_policy: 'ddl-only',
      requires: ['reference-seeds'],
      files: [sqlPath],
    }
  )
  const digest = sha256(sqlBytes)
  assert.ok(descriptor.provenance.includes(`ledger-sql-sha256:${digest}`))
  assert.doesNotThrow(() => assertArtifactPolicy({ descriptor, rootPath: process.cwd() }))
  assert.deepEqual(findTopLevelDataStatements(sql, sqlPath), [])
})

test('ledger tables record the frozen baseline and forward-migration fields', () => {
  assert.match(sql, /CREATE TABLE public\.sara_database_baseline/)
  assert.match(sql, /manifest_schema TEXT NOT NULL/)
  assert.match(sql, /manifest_version INTEGER NOT NULL/)
  assert.match(sql, /manifest_sha256 TEXT NOT NULL UNIQUE/)
  assert.match(sql, /schema_source_revision TEXT NOT NULL/)
  assert.match(sql, /schema_source_sha256 TEXT NOT NULL/)
  assert.match(sql, /installation_identity TEXT NOT NULL/)
  assert.match(sql, /installed_at TIMESTAMPTZ NOT NULL/)

  assert.match(sql, /CREATE TABLE public\.sara_schema_migration/)
  assert.match(sql, /migration_id TEXT PRIMARY KEY/)
  assert.match(sql, /sql_sha256 TEXT NOT NULL/)
  assert.match(sql, /baseline_manifest_sha256 TEXT NOT NULL REFERENCES/)
  assert.match(sql, /transaction_policy TEXT NOT NULL/)
  assert.match(sql, /applied_at TIMESTAMPTZ NOT NULL/)
})

test('ledger ownership, privileges, and forced RLS exclude runtime mutation', () => {
  for (const table of ['sara_database_baseline', 'sara_schema_migration']) {
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${table} OWNER TO sara_migration_admin;`))
    assert.match(
      sql,
      new RegExp(
        `REVOKE ALL ON TABLE public\\.${table}\\s+FROM PUBLIC, anon, authenticated, sara_app;`
      )
    )
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${table} ENABLE ROW LEVEL SECURITY;`))
    assert.match(sql, new RegExp(`ALTER TABLE public\\.${table} FORCE ROW LEVEL SECURITY;`))
  }
  assert.doesNotMatch(sql, /GRANT .*\b(?:UPDATE|DELETE|TRUNCATE)\b.* TO sara_app/i)
  assert.match(sql, /TO sara_migration_admin\s+USING \(TRUE\)\s+WITH CHECK \(TRUE\);/)
})
