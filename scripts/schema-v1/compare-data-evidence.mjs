#!/usr/bin/env node

import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const THIS_MODULE = fileURLToPath(import.meta.url)
const EVIDENCE_SCHEMA = 'sara.schema-v1-data-evidence.v1'
const EXPECTED_TABLES = Object.freeze([
  'agent_session',
  'agent_session_run',
  'agent_session_step',
  'audit_activity',
  'audit_revisions',
  'board_membership',
  'board_membership_origin',
  'board_scope',
  'board_view',
  'board_view_item_position',
  'chat_turn',
  'email_qualification',
  'interaction_debug',
  'interaction_event',
  'object_ref',
  'rag_chunk',
  'task',
  'tenant',
  'tool_broker_run',
  'workplanner_run',
])

function fail(message) {
  throw new Error(message)
}

function assertEvidence(value, label) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    fail(`${label} evidence is not a JSON object`)
  }
  if (value.schema !== EVIDENCE_SCHEMA) fail(`${label} evidence schema differs`)
  if (value.comparison_contract !== 'tables_exact') {
    fail(`${label} evidence comparison contract differs`)
  }
  if (typeof value.database !== 'string' || value.database.length === 0) {
    fail(`${label} evidence database is missing`)
  }
  if (!/^[1-9][0-9]*$/u.test(value.database_oid ?? '')) {
    fail(`${label} evidence database OID is invalid`)
  }
  if (!/^[0-9]+$/u.test(value.system_identifier ?? '')) {
    fail(`${label} evidence system identifier is invalid`)
  }
  if (!Array.isArray(value.tables) || value.tables.length !== EXPECTED_TABLES.length) {
    fail(`${label} evidence table set is incomplete`)
  }

  for (const [index, expectedName] of EXPECTED_TABLES.entries()) {
    const table = value.tables[index]
    if (!table || table.table !== expectedName) {
      fail(`${label} evidence table order differs at ${expectedName}`)
    }
    if (!/^[0-9]+$/u.test(table.row_count ?? '')) {
      fail(`${label} evidence row count is invalid for ${expectedName}`)
    }
    if (!/^[0-9a-f]{64}$/u.test(table.primary_key_sha256 ?? '')) {
      fail(`${label} evidence primary-key digest is invalid for ${expectedName}`)
    }
    if (!/^[0-9a-f]{64}$/u.test(table.preserved_row_sha256 ?? '')) {
      fail(`${label} evidence preserved-row digest is invalid for ${expectedName}`)
    }
  }
}

export function compareDataEvidence(before, after) {
  assertEvidence(before, 'before')
  assertEvidence(after, 'after')

  for (const identityField of ['database', 'database_oid', 'system_identifier']) {
    if (before[identityField] !== after[identityField]) {
      fail(`evidence target identity differs at ${identityField}`)
    }
  }
  if (JSON.stringify(before.tables) !== JSON.stringify(after.tables)) {
    fail('pre/post table evidence differs; cutover registration must stop')
  }

  return {
    database: before.database,
    database_oid: before.database_oid,
    system_identifier: before.system_identifier,
    table_count: before.tables.length,
  }
}

function readEvidence(path, label) {
  let parsed
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch (error) {
    fail(`${label} evidence is not valid JSON: ${error.message}`)
  }
  return parsed
}

function main(args = process.argv.slice(2)) {
  if (args.length !== 2) {
    fail('usage: compare-data-evidence.mjs <before.json> <after.json>')
  }
  const result = compareDataEvidence(
    readEvidence(args[0], 'before'),
    readEvidence(args[1], 'after')
  )
  process.stdout.write(
    `# schema-v1-data-evidence status=match database=${result.database} ` +
      `database_oid=${result.database_oid} system_identifier=${result.system_identifier} ` +
      `tables=${result.table_count}\n`
  )
}

if (process.argv[1] && resolve(process.argv[1]) === THIS_MODULE) {
  try {
    main()
  } catch (error) {
    process.stderr.write(`[compare-data-evidence] ERROR: ${error.message}\n`)
    process.exitCode = 1
  }
}
