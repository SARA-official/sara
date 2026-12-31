import pg from 'pg'

const SAFE_DATABASE_NAME = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const LIVE_POSTGRES_PORT = '54322'

export interface SafeIntegrationDatabase {
  databaseName: string
  url: string
}

export function assertSafeIntegrationDatabase(
  environment: NodeJS.ProcessEnv
): SafeIntegrationDatabase {
  if (environment.SARA_INTEGRATION_TESTS !== '1') {
    throw new Error(
      'Integration tests are disabled by default. Use the integration-test runner with an isolated database.'
    )
  }

  const rawUrl = environment.TEST_DATABASE_URL ?? environment.SARA_TEST_ADMIN_DATABASE_URL
  if (!rawUrl) {
    throw new Error('TEST_DATABASE_URL is required for integration tests.')
  }

  let parsed: URL
  try {
    parsed = new URL(rawUrl)
  } catch {
    throw new Error('TEST_DATABASE_URL must be a valid PostgreSQL URL.')
  }
  if (!['postgres:', 'postgresql:'].includes(parsed.protocol)) {
    throw new Error('TEST_DATABASE_URL must use the postgres or postgresql protocol.')
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new Error('TEST_DATABASE_URL must use a loopback PostgreSQL host.')
  }
  if ((parsed.port || '5432') === LIVE_POSTGRES_PORT) {
    throw new Error(`Refusing live PostgreSQL port ${LIVE_POSTGRES_PORT}.`)
  }

  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  if (!databaseName) throw new Error('TEST_DATABASE_URL must select a database.')
  if (
    !SAFE_DATABASE_NAME.test(databaseName) &&
    environment.SARA_ALLOW_UNSAFE_TEST_DATABASE !== '1'
  ) {
    throw new Error(
      `Refusing integration database "${databaseName}". Use an isolated database name containing test, ci, rehearsal, or scratch.`
    )
  }
  for (const runtimeKey of ['DATABASE_URL', 'ADMIN_DATABASE_URL', 'SARA_MIGRATION_DATABASE_URL']) {
    const runtimeUrl = environment[runtimeKey]
    if (runtimeUrl && runtimeUrl === rawUrl) {
      throw new Error(`TEST_DATABASE_URL must not equal runtime ${runtimeKey}.`)
    }
  }

  return { databaseName, url: rawUrl }
}

export async function verifyIntegrationDatabaseIdentity(
  database: SafeIntegrationDatabase,
  environment: NodeJS.ProcessEnv
): Promise<void> {
  const expectedIdentity = environment.SARA_TEST_DATABASE_IDENTITY?.trim()
  if (!expectedIdentity) {
    throw new Error('SARA_TEST_DATABASE_IDENTITY is required for integration tests.')
  }
  const client = new pg.Client({
    connectionString: database.url,
    connectionTimeoutMillis: 5_000,
    // `query_timeout` belongs to the client configuration, not to `QueryConfig`. pg applies
    // `config.query_timeout || connectionParameters.query_timeout` to every query this client
    // issues, so the 5 s read timeout is unchanged for the single identity query below.
    query_timeout: 5_000,
    application_name: 'sara-isolated-integration-identity-check',
  })
  try {
    await client.connect()
    const result = await client.query<{
      database_name: string
      identity: string
    }>(`
      SELECT
        current_database() AS database_name,
        identity
      FROM public.sara_test_server_identity
      WHERE singleton IS TRUE
    `)
    if (
      result.rowCount !== 1 ||
      result.rows[0]?.database_name !== database.databaseName ||
      result.rows[0]?.identity !== expectedIdentity
    ) {
      throw new Error('Integration database identity does not match the isolated test server.')
    }
  } catch (error) {
    throw new Error(
      `Unable to verify isolated integration database identity: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  } finally {
    await client.end().catch(() => undefined)
  }
}
