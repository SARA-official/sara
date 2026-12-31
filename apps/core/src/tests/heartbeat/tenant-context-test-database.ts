const SAFE_TEST_DATABASE_NAME = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu
const LOOPBACK_DATABASE_HOSTS = new Set(['127.0.0.1', 'localhost', '::1'])
const LIVE_DATABASE_PORT = '54322'
const ISOLATED_TEST_DATABASE_IDENTITY = 'sara-local-postgres-test-v1'
const SAFE_DRAFT_DATABASE_NAME = /(?:^|[_-])(test|tests|ci|rehearsal|scratch)(?:$|[_-])/iu

export interface TenantContextTestDatabaseEnvironment {
  readonly integrationTests?: string
  readonly databaseIdentity?: string
  readonly testDatabaseUrl?: string
  readonly adminDatabaseUrl?: string
  readonly runtimeDatabaseUrl?: string
}

/** Fail-closed URL boundary for tests that execute inert P06/P07/P08 migration drafts. */
export function requireDraftMigrationTestDatabaseUrl(
  environment: NodeJS.ProcessEnv = process.env
): string {
  if (environment.SARA_INTEGRATION_TESTS !== '1') {
    throw new Error('Migration draft tests require the explicit integration-test runner.')
  }
  if (environment.SARA_TEST_DATABASE_IDENTITY !== ISOLATED_TEST_DATABASE_IDENTITY) {
    throw new Error('Migration draft tests require the canonical isolated test-server identity.')
  }
  const adminUrl = environment.SARA_TEST_ADMIN_DATABASE_URL
  const testUrl = environment.TEST_DATABASE_URL
  if (!adminUrl || !testUrl || adminUrl !== testUrl) {
    throw new Error('Migration draft tests require one exact canonical isolated database URL.')
  }
  let parsed: URL
  try {
    parsed = new URL(adminUrl)
  } catch {
    throw new Error('Migration draft tests require a valid PostgreSQL URL.')
  }
  const databaseName = decodeURIComponent(parsed.pathname.replace(/^\//u, ''))
  if (
    !['postgres:', 'postgresql:'].includes(parsed.protocol) ||
    !LOOPBACK_DATABASE_HOSTS.has(parsed.hostname) ||
    (parsed.port || '5432') === LIVE_DATABASE_PORT ||
    !SAFE_DRAFT_DATABASE_NAME.test(databaseName) ||
    environment.SARA_TEST_DATABASE_NAME !== databaseName
  ) {
    throw new Error('Migration draft tests refuse non-isolated or live PostgreSQL targets.')
  }
  return adminUrl
}

/** Pure fail-closed guard for tests that deliberately exercise Core's tenant-context DB bridge. */
export function assertTenantContextTestDatabaseEnvironment(
  environment: TenantContextTestDatabaseEnvironment
): void {
  if (environment.integrationTests !== '1') {
    throw new Error(
      'Tenant-context DB tests require the explicit integration-test runner; use pnpm --filter @sara/core test:integration.'
    )
  }
  if (environment.databaseIdentity !== ISOLATED_TEST_DATABASE_IDENTITY) {
    throw new Error('Tenant-context DB tests require the isolated test-server identity.')
  }
  const { testDatabaseUrl, adminDatabaseUrl, runtimeDatabaseUrl } = environment
  if (!testDatabaseUrl || !adminDatabaseUrl || !runtimeDatabaseUrl) {
    throw new Error('Tenant-context DB tests require the guarded isolated database URL.')
  }
  let urls: URL[]
  try {
    urls = [testDatabaseUrl, adminDatabaseUrl, runtimeDatabaseUrl].map((value) => new URL(value))
  } catch {
    throw new Error('Tenant-context DB tests require valid PostgreSQL URLs.')
  }
  if (
    urls.some(
      (url) =>
        !['postgres:', 'postgresql:'].includes(url.protocol) ||
        !LOOPBACK_DATABASE_HOSTS.has(url.hostname) ||
        (url.port || '5432') === LIVE_DATABASE_PORT
    )
  ) {
    throw new Error('Tenant-context DB tests refuse remote or live PostgreSQL targets.')
  }
  const databaseNames = urls.map((url) => decodeURIComponent(url.pathname.replace(/^\//u, '')))
  if (databaseNames.some((name) => !name || !SAFE_TEST_DATABASE_NAME.test(name))) {
    throw new Error('Tenant-context DB tests require an isolated test database name.')
  }
  // The canonical integration runner may restrict only the runtime connection to sara_app.
  // Preserve every other URL component, including credentials and query parameters.
  const [testUrl, adminUrl, runtimeUrl] = urls
  if (
    !testUrl!.searchParams.has('options') &&
    !adminUrl!.searchParams.has('options') &&
    runtimeUrl!.searchParams.getAll('options').length === 1 &&
    runtimeUrl!.searchParams.get('options') === '-c role=sara_app'
  ) {
    runtimeUrl!.searchParams.delete('options')
  }
  const canonicalUrls = urls.map((url) => url.toString())
  if (canonicalUrls.some((url) => url !== canonicalUrls[0])) {
    throw new Error('Tenant-context DB tests require one exact guarded database URL.')
  }
}
