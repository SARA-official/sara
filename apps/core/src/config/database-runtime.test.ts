import { afterEach, expect, test, vi } from 'vitest'
import { CompiledQuery } from 'kysely'
import { EventEmitter } from 'node:events'

const originalDatabaseUrl = process.env.DATABASE_URL
const originalUnitTests = process.env.SARA_UNIT_TESTS
const originalIntegrationTests = process.env.SARA_INTEGRATION_TESTS

function restoreEnvironmentVariable(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}

afterEach(() => {
  restoreEnvironmentVariable('DATABASE_URL', originalDatabaseUrl)
  restoreEnvironmentVariable('SARA_UNIT_TESTS', originalUnitTests)
  restoreEnvironmentVariable('SARA_INTEGRATION_TESTS', originalIntegrationTests)
  vi.resetModules()
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
})

async function queryLogger(processName: string, runtimeEnvironment = 'demo', production = false) {
  vi.stubEnv('SARA_PROCESS_NAME', processName)
  vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', runtimeEnvironment)
  vi.stubEnv('WORKER_DATABASE_QUERY_LOG_ENABLED', undefined)
  vi.resetModules()
  const runtime = await import('./database-runtime')
  return { ...runtime, logger: runtime.createDatabaseQueryLogger(production) }
}

const queryEvent = {
  level: 'query' as const,
  query: CompiledQuery.raw('select\n  $1', ['parameter-must-not-be-logged']),
  queryDurationMillis: 1.234,
}

test.each(['sara-core-worker-demo', 'sara-core-worker-demo-chat', 'sara-core-demo', 'sara-core-demo-candidate'])(
  '%s defaults to no SQL log and sees the effective setting without rebuilding its pool', async (name) => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
    const { logger } = await queryLogger(name)
    logger(queryEvent)
    expect(log).not.toHaveBeenCalled()
    process.env.WORKER_DATABASE_QUERY_LOG_ENABLED = 'true'
    logger(queryEvent)
    expect(log.mock.calls).toEqual([
      ['kysely:query: select\n  $1'], ['kysely:query: duration: 1.2ms'],
    ])
    process.env.WORKER_DATABASE_QUERY_LOG_ENABLED = 'false'
    logger(queryEvent)
    expect(log).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(log.mock.calls)).not.toContain('parameter-must-not-be-logged')
  }
)

test('retains development defaults and applies the same override to Core and workers', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const dev = await queryLogger('sara-core-worker-dev', 'dev')
  dev.logger(queryEvent)
  expect(log).toHaveBeenCalledTimes(2)
  const api = await queryLogger('sara-core-dev-preview', 'dev')
  api.logger(queryEvent)
  expect(log).toHaveBeenCalledTimes(4)
  process.env.WORKER_DATABASE_QUERY_LOG_ENABLED = 'false'
  api.logger(queryEvent)
  expect(log).toHaveBeenCalledTimes(4)
})

test('leaves unmanaged CLI logging unchanged', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const { logger } = await queryLogger('sara-diagnostic-cli')
  process.env.WORKER_DATABASE_QUERY_LOG_ENABLED = 'false'
  logger(queryEvent)
  expect(log).toHaveBeenCalledTimes(2)
})

test('CLI suppression and production stay quiet even when the worker setting is enabled', async () => {
  const log = vi.spyOn(console, 'log').mockImplementation(() => undefined)
  const quiet = await queryLogger('sara-core-worker-demo')
  process.env.WORKER_DATABASE_QUERY_LOG_ENABLED = 'true'
  quiet.suppressDatabaseQueryLog()
  quiet.logger(queryEvent)
  expect(quiet.isDatabaseQueryLogSuppressed()).toBe(true)
  const production = await queryLogger('sara-core-worker-dev', 'production', true)
  process.env.WORKER_DATABASE_QUERY_LOG_ENABLED = 'true'
  production.logger(queryEvent)
  expect(log).not.toHaveBeenCalled()
})

test.each(['sara-core-worker-demo', 'sara-core-demo', 'sara-core-demo-candidate'])('disabled %s query logging preserves Error stacks and non-Error diagnostics', async (name) => {
  const error = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const { logger } = await queryLogger(name)
  const cause = new Error('database unavailable')
  logger({ ...queryEvent, level: 'error', error: cause })
  logger({ ...queryEvent, level: 'error', error: 'database unavailable' })
  expect(error.mock.calls).toEqual([
    [`kysely:error: ${cause.stack}`],
    ['kysely:error: '+JSON.stringify({ error: 'database unavailable', query: queryEvent.query.sql,
      queryDurationMillis: queryEvent.queryDurationMillis })],
  ])
})

test('database schema and runtime import without DATABASE_URL in pure unit tests', async () => {
  delete process.env.DATABASE_URL
  process.env.SARA_UNIT_TESTS = '1'
  delete process.env.SARA_INTEGRATION_TESTS
  vi.resetModules()

  const databaseModule = await import('./database')

  expect(databaseModule.getDatabase).toBeTypeOf('function')

  const database = databaseModule.createDatabase()
  await expect(database.destroy()).resolves.toBeUndefined()
})

/**
 * The deferral itself, proved without depending on the filesystem.
 *
 * The test above passes even against an eager loader, because `dotenv` layers a workspace `.env`
 * and refills DATABASE_URL after the test deletes it - so "it imported without the variable" is
 * not evidence that nothing was validated. These tests remove that dependency: the loader is
 * mocked, so what is asserted is whether the module CALLS it, not whether a value happened to be
 * available.
 *
 * What is being protected: `validateEnv` ends the process with `process.exit(1)` on an invalid
 * environment. That is right for a server booting on a broken configuration and wrong for a unit
 * test that imports a schema type. The import must therefore validate nothing at all.
 */
test('importing the runtime module validates nothing', async () => {
  const loadEnv = vi.fn(() => {
    throw new Error('validation must not run at import time')
  })
  vi.doMock('./env-loader', () => ({ loadEnv }))
  vi.resetModules()

  await expect(import('./database-runtime')).resolves.toBeDefined()
  expect(loadEnv).not.toHaveBeenCalled()

  vi.doUnmock('./env-loader')
})

test('an environment that would fail validation still imports without ending the process', async () => {
  // The literal claim: a broken environment must not take the process down at import time. The
  // loader is made to exit exactly as `validateEnv` would, and the import must still complete.
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
    throw new Error('process.exit was called during import')
  }) as never)
  vi.doMock('./env-loader', () => ({
    loadEnv: () => process.exit(1),
  }))
  vi.resetModules()

  await expect(import('./database-runtime')).resolves.toBeDefined()
  expect(exitSpy).not.toHaveBeenCalled()

  vi.doUnmock('./env-loader')
  exitSpy.mockRestore()
})

test('the deferred validation runs when a database is actually constructed', async () => {
  // The other half: deferring must not mean skipping.
  //
  // SARA_INTEGRATION_TESTS is set on purpose. `createDatabase` short-circuits the environment
  // entirely under a pure unit run (SARA_UNIT_TESTS without SARA_INTEGRATION_TESTS) and builds a
  // deliberately unusable connection string instead - so asserting the call without lifting that
  // bypass would assert the bypass, not the deferral.
  process.env.SARA_UNIT_TESTS = '1'
  process.env.SARA_INTEGRATION_TESTS = '1'
  const loadEnv = vi.fn(() => ({
    DATABASE_URL: 'postgresql://u:p@127.0.0.1:5432/x',
    NODE_ENV: 'test',
  }))
  vi.doMock('./env-loader', () => ({ loadEnv }))
  vi.resetModules()

  const runtime = await import('./database-runtime')
  expect(loadEnv, 'the import alone must not validate').not.toHaveBeenCalled()

  const database = runtime.createDatabase()
  expect(loadEnv, 'constructing a database must validate').toHaveBeenCalledTimes(1)
  await expect(database.destroy()).resolves.toBeUndefined()

  vi.doUnmock('./env-loader')
})

// No real pool/client is opened: prove pg's overload behavior survives the observer.
test('pool timing preserves promise identity, client identity and rejection', async () => {
  const { installPoolAcquisitionTimings } = await import('./database-runtime')
  const { timeStepAwait, withStepTimings } = await import('../ai-employees/canonical/runtime/stepTimings')
  const client = { release: vi.fn() }
  const cause = new Error('checkout failed')
  let resolve!: (value: typeof client) => void
  const pending = new Promise<typeof client>(done => { resolve = done })
  const original = function (this: unknown) { expect(this).toBe(pool); return pending }
  const pool = { connect: original, on: vi.fn() }
  installPoolAcquisitionTimings(pool as any)
  const values: Record<string, number> = {}
  await withStepTimings(values, () => timeStepAwait('query_ms', async () => {
    expect(pool.connect()).toBe(pending)
    resolve(client)
    expect(await pending).toBe(client)
  }))
  expect(values.query_pool_acquire_calls).toBe(1)
  expect(client.release).not.toHaveBeenCalled()
  const rejected = Promise.reject(cause)
  const failing = { connect: () => rejected, on: vi.fn() }
  installPoolAcquisitionTimings(failing as any)
  await withStepTimings(values, () => timeStepAwait('query_ms', async () => {
    expect(failing.connect()).toBe(rejected)
    await expect(rejected).rejects.toBe(cause)
  }))
  expect(values.query_pool_acquire_calls).toBe(2)
})

test('pool timing preserves callback receiver, error, client, release and return value', async () => {
  const { installPoolAcquisitionTimings } = await import('./database-runtime')
  const { timeStepAwait, withStepTimings } = await import('../ai-employees/canonical/runtime/stepTimings')
  const receiver = {}, client = {}, release = vi.fn(), cause = new Error('checkout failed')
  let complete!: (...args: any[]) => void
  const pool = { connect: vi.fn(function (this: unknown, callback: (...args: any[]) => void) {
    expect(this).toBe(pool)
    complete = callback
    return undefined
  }), on: vi.fn() }
  installPoolAcquisitionTimings(pool as any)
  const values: Record<string, number> = {}
  await withStepTimings(values, () => timeStepAwait('query_ms', async () => {
    for (const error of [null, cause]) {
      const callback = vi.fn(function (this: unknown, ...args: any[]) {
        expect(this).toBe(receiver)
        expect(args).toEqual([error, client, release])
        expect(values.query_pool_acquire_calls).toBe(error ? 2 : 1)
      })
      expect(pool.connect(callback)).toBeUndefined()
      complete.call(receiver, error, client, release)
      expect(callback).toHaveBeenCalledOnce()
    }
  }))
  expect(release).not.toHaveBeenCalled()
})

test('pool samples queued checkout gauges and identifies physical new versus reused clients', async () => {
  const { installPoolAcquisitionTimings } = await import('./database-runtime')
  const { timeStepAwait, withStepTimings } = await import('../ai-employees/canonical/runtime/stepTimings')
  const warmClient = { release: vi.fn() }, newClient = { release: vi.fn() }
  let checkout!: () => Promise<typeof warmClient>
  const pool = Object.assign(new EventEmitter(), {
    totalCount: 0, idleCount: 0, waitingCount: 0,
    // tinyspy wraps Promise results; use the same plain-function contract as real pg.
    connect: () => checkout(),
  })
  installPoolAcquisitionTimings(pool as any)
  // A connection first used outside a turn is still a reused client on its next checkout.
  checkout = () => {
    pool.totalCount = 1
    pool.emit('connect', warmClient)
    return Promise.resolve(warmClient)
  }
  await pool.connect()

  let complete!: (client: typeof warmClient) => void
  const queued = new Promise<typeof warmClient>(resolve => { complete = resolve })
  checkout = () => { pool.waitingCount = 1; return queued }
  const values: Record<string, number> = {}
  await withStepTimings(values, () => timeStepAwait('discovery_ms', async () => {
    expect(pool.connect()).toBe(queued)
    pool.waitingCount = 0
    complete(warmClient)
    expect(await queued).toBe(warmClient)
    checkout = () => {
      pool.totalCount = 2
      pool.emit('connect', newClient)
      return Promise.resolve(newClient)
    }
    expect(await pool.connect()).toBe(newClient)
  }))
  expect(values).toMatchObject({
    discovery_pool_acquire_calls: 2, discovery_pool_total_max: 2,
    discovery_pool_idle_min: 0, discovery_pool_waiting_max: 1,
    discovery_pool_acquire_new_calls: 1, discovery_pool_acquire_reused_calls: 1,
    discovery_pool_acquire_failed_calls: 0,
  })
  expect(warmClient.release).not.toHaveBeenCalled()
  expect(newClient.release).not.toHaveBeenCalled()
})

test('callback errors and synchronous checkout failures are not counted as reused clients', async () => {
  const { installPoolAcquisitionTimings } = await import('./database-runtime')
  const { timeStepAwait, withStepTimings } = await import('../ai-employees/canonical/runtime/stepTimings')
  const cause = new Error('checkout failed'), client = {}, receiver = {}, release = vi.fn()
  let complete!: (...args: any[]) => void
  const pool = Object.assign(new EventEmitter(), {
    totalCount: 1, idleCount: 0, waitingCount: 0,
    connect: vi.fn((callback: (...args: any[]) => void) => { complete = callback }),
  })
  const connect = pool.connect
  installPoolAcquisitionTimings(pool as any)
  const values: Record<string, number> = {}
  await withStepTimings(values, () => timeStepAwait('query_ms', async () => {
    const callback = vi.fn(function (this: unknown, ...args: any[]) {
      expect(this).toBe(receiver)
      expect(args).toEqual([null, client, release])
    })
    pool.connect(callback)
    pool.emit('connect', client)
    complete.call(receiver, null, client, release)
    expect(callback).toHaveBeenCalledOnce()
    const rejected = vi.fn((error: unknown) => { expect(error).toBe(cause) })
    pool.connect(rejected)
    complete(cause)
    expect(rejected).toHaveBeenCalledOnce()
    connect.mockImplementationOnce(() => { throw cause })
    expect(() => pool.connect(vi.fn())).toThrow(cause)
  }))
  expect(values).toMatchObject({ query_pool_acquire_calls: 3, query_pool_acquire_new_calls: 1,
    query_pool_acquire_reused_calls: 0, query_pool_acquire_failed_calls: 2 })
  expect(release).not.toHaveBeenCalled()
})

test.each(['sara-core-demo', 'sara-core-worker-demo', 'sara-core-worker-demo-chat'])(
  'pool startup stamps governed %s even over an old URL application_name', async (processName) => {
    const options: any[] = []
    vi.stubEnv('SARA_PROCESS_NAME', processName)
    vi.stubEnv('SARA_INTEGRATION_TESTS', '1')
    vi.doMock('./env-loader', () => ({ loadEnv: () => ({
      DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/unit?application_name=stale&sslmode=require',
      NODE_ENV: 'test',
    }) }))
    vi.doMock('pg', () => ({ Pool: class {
      constructor(config: unknown) { options.push(config) }
      on() { return this }
      connect() { throw new Error('unit must never connect') }
      end() { return Promise.resolve() }
    } }))
    try {
      vi.resetModules()
      const { createDatabase } = await import('./database-runtime')
      const database = createDatabase()
      const url = new URL(options[0].connectionString)
      expect(url.searchParams.get('application_name')).toBe(processName)
      expect(url.host).toBe('127.0.0.1:1')
      expect(url.pathname).toBe('/unit')
      expect(options[0].ssl).toEqual({ rejectUnauthorized: true })
      await database.destroy()
    } finally {
      vi.doUnmock('pg')
      vi.doUnmock('./env-loader')
    }
  }
)


test.each(['config-listener', 'encryption', undefined])(
  'governed URL stamps role %s and replaces stale names without changing connection settings', async (role) => {
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-worker-demo')
    vi.resetModules()
    const { withGovernedApplicationName } = await import('./database-runtime')
    for (const previous of ['', '&application_name=stale&application_name=older']) {
      const url = new URL(withGovernedApplicationName(
        `postgresql://fixture:fixture@127.0.0.1:1/unit?sslmode=require${previous}`, role))
      expect(url.searchParams.getAll('application_name')).toEqual([
        role ? `sara-core-worker-demo:${role}` : 'sara-core-worker-demo',
      ])
      expect(url.searchParams.get('sslmode')).toBe('require')
      expect(url.host).toBe('127.0.0.1:1')
      expect(url.pathname).toBe('/unit')
      expect(url.username).toBe('fixture')
      expect(url.password).toBe('fixture')
    }
  }
)

test('governed URL uses the unmanaged fallback when no process name was captured', async () => {
  vi.doMock('./runtimeEnvironment', async (importOriginal) => ({
    ...await importOriginal<typeof import('./runtimeEnvironment')>(),
    getCapturedRootManagedRuntimeIdentity: () => ({}),
  }))
  try {
    vi.resetModules()
    const { withGovernedApplicationName } = await import('./database-runtime')
    const url = new URL(withGovernedApplicationName('postgresql://localhost/unit', 'encryption'))
    expect(url.searchParams.get('application_name')).toBe('sara-core-unmanaged:encryption')
  } finally {
    vi.doUnmock('./runtimeEnvironment')
  }
})

test('databaseSslOptions verifies the certificate only for sslmode=require', async () => {
  const { writeFileSync, mkdtempSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { databaseSslOptions } = await import('./database-runtime')
  const caPath = join(mkdtempSync(join(tmpdir(), 'sara-ssl-')), 'ca.pem')
  writeFileSync(caPath, 'fixture-ca')
  expect(databaseSslOptions('postgresql://u:p@127.0.0.1:5432/db')).toBeUndefined()
  expect(databaseSslOptions('postgresql://u:p@host/db?sslmode=disable')).toBeUndefined()
  expect(databaseSslOptions('postgresql://u:p@host/db?sslmode=require')).toEqual({ rejectUnauthorized: true })
  expect(databaseSslOptions(`postgresql://u:p@host/db?sslmode=require&sslrootcert=${encodeURIComponent(caPath)}`))
    .toEqual({ rejectUnauthorized: true, ca: 'fixture-ca' })
})
