'use strict'

const { writeFileSync } = require('node:fs')
const { resolve, sep } = require('node:path')
const { Client } = require('pg')

const markerPath = resolve(process.argv[2] || '')
const proofId = process.argv[3] || ''
// The lifecycle's host-global state root, not a path derived from the current
// working directory: the marker this probe writes belongs to the one shared
// test database, and a cwd-relative root accepted a different directory in
// every git worktree.
const allowedRoot = `${resolve('/srv/sara/.sara-test-postgres/state')}${sep}`

if (!markerPath.startsWith(allowedRoot) || !/^[0-9a-f]{16}$/.test(proofId)) {
  process.stderr.write('password_reconciliation_probe=invalid_arguments\n')
  process.exit(2)
}

const databaseUrl = process.env.TEST_DATABASE_URL
if (!databaseUrl) {
  process.stderr.write('password_reconciliation_probe=missing_test_database_url\n')
  process.exit(2)
}

const parsedUrl = new URL(databaseUrl)
if (
  parsedUrl.hostname !== '127.0.0.1' ||
  parsedUrl.port !== '25432' ||
  parsedUrl.username !== 'supabase_admin' ||
  !parsedUrl.pathname.startsWith('/sara_test_run_')
) {
  process.stderr.write('password_reconciliation_probe=unsafe_database_url\n')
  process.exit(2)
}

async function main() {
  const client = new Client({ connectionString: databaseUrl })
  await client.connect()
  const result = await client.query(`
    SELECT
      current_database() AS database_name,
      current_user AS database_user,
      identity
    FROM public.sara_test_server_identity
    WHERE singleton IS TRUE
  `)

  if (
    result.rows.length !== 1 ||
    result.rows[0].database_user !== 'supabase_admin' ||
    result.rows[0].identity !== 'sara-local-postgres-test-v1' ||
    !result.rows[0].database_name.startsWith('sara_test_run_')
  ) {
    throw new Error('password reconciliation probe returned an invalid database contract')
  }

  writeFileSync(
    markerPath,
    `${JSON.stringify({
      state: 'tcp_password_connected',
      proof_id: proofId,
      identity: result.rows[0].identity,
    })}\n`,
    { mode: 0o600 }
  )

  await new Promise((resolveDelay) => setTimeout(resolveDelay, 3000))
  await client.end()
  process.stdout.write(
    `${JSON.stringify({
      status: 'passed',
      connection: 'tcp_password',
      identity: result.rows[0].identity,
    })}\n`
  )
}

main().catch((error) => {
  process.stderr.write(`password_reconciliation_probe=${error?.code || 'failed'}\n`)
  process.exit(1)
})
