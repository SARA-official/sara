// Prints what `migrate` wants to have confirmed (database identity and the authorization text), read from this
// installation's own database, as NAME=value lines. Called by scripts/foss/host.sh only.
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import pg from 'pg'
import {
  expectedMigrateAuthorization, loadBaselineManifest, loadExpectedFlywayHistory, parseTargetConfiguration,
  resolveRepositoryReleaseCommit, targetIdentitySql,
} from '../db-v1/lib.mjs'

const client = new pg.Client({ connectionString: process.env.SARA_DB_V1_DATABASE_URL })
await client.connect()
let identity, address
try {
  identity = (await client.query(targetIdentitySql)).rows[0]
  address = (await client.query('SELECT host(inet_client_addr()) AS client')).rows[0].client
} finally {
  await client.end()
}
const values = {
  SARA_DB_V1_TARGET_CLASS: 'shared',
  SARA_DB_V1_EXPECT_DATABASE: identity.database_name,
  SARA_DB_V1_EXPECT_SERVER_PORT: identity.server_port,
  SARA_DB_V1_EXPECT_SERVER_ADDRESS: identity.server_address,
  SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER: identity.system_identifier,
  SARA_DB_V1_EXPECT_DATABASE_OID: identity.database_oid,
}
if (process.argv[2] === 'migrate') {
  const rootPath = fileURLToPath(new URL('../..', import.meta.url))
  const target = parseTargetConfiguration({ ...process.env, ...values })
  values.SARA_DB_V1_MUTATION_AUTHORIZATION = expectedMigrateAuthorization({
    expectedHistory: loadExpectedFlywayHistory(rootPath), manifest: loadBaselineManifest(rootPath),
    releaseCommitSha: resolveRepositoryReleaseCommit({ rootPath }), target,
  })
  values.CLIENT_ADDRESS = address
}
process.stdout.write(Object.entries(values).map(([name, value]) => `${name}=${value}\n`).join(''))
