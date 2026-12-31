import assert from 'node:assert/strict'
import test from 'node:test'

import {
  SCHEMA_V1_STATE_SQL,
  readSchemaV1State,
  schemaV1AssertionSql,
  schemaV1PreAdoptionAssertionSql,
  validateSchemaV1State,
} from './schema-v1-evidence.mjs'

const baseline = 'a'.repeat(64)
const history = 'b'.repeat(64)

function clientFixture({ epochPresent = true, historyPresent = true, failedCount = 0 } = {}) {
  const calls = []
  const client = {
    async connect() {
      calls.push('connect')
    },
    async end() {
      calls.push('end')
    },
    async query(sql) {
      calls.push(sql)
      if (sql === SCHEMA_V1_STATE_SQL.presence) {
        return {
          rowCount: 1,
          rows: [{ epoch_present: epochPresent, history_present: historyPresent }],
        }
      }
      if (sql === SCHEMA_V1_STATE_SQL.epoch) {
        return {
          rowCount: 1,
          rows: [{ epoch: 'schema-v1', baseline_package_sha256: baseline }],
        }
      }
      return {
        rowCount: 1,
        rows: [
          {
            row_count: 1,
            baseline_count: 1,
            failed_count: failedCount,
            flyway_history_sha256: history,
          },
        ],
      }
    },
  }
  return { calls, client }
}

test('reads one valid epoch and one successful Flyway baseline', async () => {
  const fixture = clientFixture()
  const state = await readSchemaV1State({
    databaseUrl: 'postgresql://example.invalid/db',
    expectedBaselinePackageSha256: baseline,
    createClient: async () => fixture.client,
  })
  assert.deepEqual(state, {
    schema_epoch: 'schema-v1',
    baseline_package_sha256: baseline,
    flyway_history_sha256: history,
  })
  assert.equal(fixture.calls[0], 'connect')
  assert.equal(fixture.calls.at(-1), 'end')
})

test('fails closed for absent or unsuccessful Flyway history', async () => {
  await assert.rejects(
    readSchemaV1State({
      databaseUrl: 'postgresql://example.invalid/db',
      expectedBaselinePackageSha256: baseline,
      createClient: async () => clientFixture({ historyPresent: false }).client,
    }),
    /epoch and Flyway history must both exist/u
  )
  await assert.rejects(
    readSchemaV1State({
      databaseUrl: 'postgresql://example.invalid/db',
      expectedBaselinePackageSha256: baseline,
      createClient: async () => clientFixture({ failedCount: 1 }).client,
    }),
    /epoch or Flyway history is incomplete/u
  )
})

test('assertion SQL binds epoch, baseline digest, and Flyway digest', () => {
  const sql = schemaV1AssertionSql({
    baselinePackageSha256: baseline,
    flywayHistorySha256: history,
  })
  assert.match(sql, /public\.sara_v1_epoch/u)
  assert.match(sql, /sara_migrations\.flyway_schema_history/u)
  assert.match(sql, new RegExp(baseline, 'u'))
  assert.match(sql, new RegExp(history, 'u'))
  assert.match(sql, /count\(\*\) FILTER \(WHERE NOT success\)/u)
})

test('state validation refuses a different immutable baseline package', () => {
  assert.throws(
    () =>
      validateSchemaV1State(
        {
          schema_epoch: 'schema-v1',
          baseline_package_sha256: baseline,
          flyway_history_sha256: history,
        },
        'c'.repeat(64)
      ),
    /baseline package differs/u
  )
})

test('pre-adoption assertion is marker-free and rejects partial or completed cutover state', () => {
  const sql = schemaV1PreAdoptionAssertionSql()
  assert.match(sql, /public\.sara_v1_epoch/u)
  assert.match(sql, /public\.sara_v1_verification_candidate/u)
  assert.match(sql, /public\.board_membership/u)
  assert.doesNotMatch(sql, /flyway_schema_history/u)
})
