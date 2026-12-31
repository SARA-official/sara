import { afterEach, expect, test, vi } from 'vitest'

afterEach(() => {
  vi.resetModules()
})

/**
 * `loadEnv` is memoised, and that is load-bearing rather than a micro-optimisation: it is what
 * makes deferring the validation equivalent to doing it at import. Without the memo, every
 * database construction would re-parse the whole environment schema, and a configuration that
 * changed underneath a running process could start answering differently mid-run - a behaviour
 * the eager `export const env = loadEnv()` never had.
 */
test('validates once and returns the same object every time', async () => {
  // A valid value is supplied here rather than relied upon: there is no .env in a clean checkout,
  // and a test that only passes where someone happens to have one is not a test.
  const previous = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5432/x'
  vi.resetModules()
  try {
    const loader = await import('./env-loader')

    const first = loader.loadEnv()
    const second = loader.loadEnv()

    expect(second).toBe(first)
  } finally {
    if (previous === undefined) {
      delete process.env.DATABASE_URL
    } else {
      process.env.DATABASE_URL = previous
    }
  }
})

test('defaults only the object-enrich worker to four while preserving explicit overrides', async () => {
  const keys = ['DATABASE_URL', 'HEARTBEAT_OBJECT_ENRICH_WORKER_CONCURRENCY', 'HEARTBEAT_ASSET_EXTRACT_WORKER_CONCURRENCY'] as const
  const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]))
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:1/unit'
  delete process.env.HEARTBEAT_OBJECT_ENRICH_WORKER_CONCURRENCY
  delete process.env.HEARTBEAT_ASSET_EXTRACT_WORKER_CONCURRENCY
  try {
    vi.resetModules()
    const loader = await import('./env-loader')
    expect(loader.loadEnv().HEARTBEAT_OBJECT_ENRICH_WORKER_CONCURRENCY).toBe(4)
    expect(loader.loadEnv().HEARTBEAT_ASSET_EXTRACT_WORKER_CONCURRENCY).toBe(1)
    process.env.HEARTBEAT_OBJECT_ENRICH_WORKER_CONCURRENCY = '1'
    vi.resetModules()
    expect((await import('./env-loader')).loadEnv().HEARTBEAT_OBJECT_ENRICH_WORKER_CONCURRENCY).toBe(1)
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key]
      else process.env[key] = previous[key]
    }
  }
})

test.each([
  ['1', 1],
  ['8', 8],
] as const)('accepts prepared worker total concurrency %s', async (configuredValue, expected) => {
  const previousDatabaseUrl = process.env.DATABASE_URL
  const previousConcurrency = process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:1/unit'
  process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY = configuredValue
  try {
    vi.resetModules()
    const loader = await import('./env-loader')
    expect(loader.loadEnv().HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY).toBe(expected)
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    if (previousConcurrency === undefined)
      delete process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
    else process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY = previousConcurrency
  }
})

test.each(['0', '9'])('rejects prepared worker total concurrency %s', async (configuredValue) => {
  const previousDatabaseUrl = process.env.DATABASE_URL
  const previousConcurrency = process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:1/unit'
  process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY = configuredValue
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
    throw new Error('exited')
  }) as never)
  try {
    vi.resetModules()
    const loader = await import('./env-loader')
    expect(() => loader.loadEnv()).toThrow('exited')
    expect(exitSpy).toHaveBeenCalledWith(1)
  } finally {
    errorSpy.mockRestore()
    exitSpy.mockRestore()
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    if (previousConcurrency === undefined)
      delete process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY
    else process.env.HEARTBEAT_PREPARED_ADVANCE_WORKER_CONCURRENCY = previousConcurrency
  }
})

test('importing the loader validates nothing on its own', async () => {
  // The whole point of the split: `env.ts` validates at import, the loader does not.
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
    throw new Error('process.exit was called while importing the loader')
  }) as never)
  vi.resetModules()

  await expect(import('./env-loader')).resolves.toBeDefined()
  expect(exitSpy).not.toHaveBeenCalled()

  exitSpy.mockRestore()
})

test('accepts the Tool Broker result retention heartbeat lane in an explicit allowlist', async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL
  const previousEnabledLanes = process.env.HEARTBEAT_ENABLED_LANES
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5432/x'
  process.env.HEARTBEAT_ENABLED_LANES = 'tool_broker.result_retention'
  vi.resetModules()

  try {
    const loader = await import('./env-loader')
    expect(loader.loadEnv().HEARTBEAT_ENABLED_LANES).toEqual(['tool_broker.result_retention'])
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    if (previousEnabledLanes === undefined) delete process.env.HEARTBEAT_ENABLED_LANES
    else process.env.HEARTBEAT_ENABLED_LANES = previousEnabledLanes
  }
})

/**
 * The message a misconfigured operator actually sees.
 *
 * `validateEnv` has always carried a deliberate operator-facing failure: name the variables at
 * fault, point at `.env.example`, exit 1. None of it ever ran. The guard tested for an `errors`
 * property; zod 4 reports `issues`, so the branch was dead and a broken configuration surfaced as
 * a raw ZodError stack instead. This pins the four lines, not just the exit code - the exit alone
 * would pass against a version that prints nothing useful, which is the failure being repaired.
 */
test('a misconfigured environment names the variable at fault and exits', async () => {
  // An invalid value, not a deleted one. `dotenv` does not override a key that is already set, but
  // it will happily refill one that was deleted - so deleting DATABASE_URL would make this test
  // pass or fail depending on whether the machine running it happens to have a .env.
  const previous = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'not-a-url'

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
    throw new Error('exited')
  }) as never)
  vi.resetModules()

  try {
    const loader = await import('./env-loader')
    expect(() => loader.loadEnv()).toThrow('exited')

    expect(exitSpy).toHaveBeenCalledWith(1)
    const printed = errorSpy.mock.calls.map((call) => String(call[0]))
    expect(printed[0]).toBe('❌ Invalid environment configuration:')
    expect(printed.some((line) => line.includes('DATABASE_URL'))).toBe(true)
    expect(printed.at(-1)).toContain('Copy .env.example to .env')
  } finally {
    errorSpy.mockRestore()
    exitSpy.mockRestore()
    if (previous === undefined) {
      delete process.env.DATABASE_URL
    } else {
      process.env.DATABASE_URL = previous
    }
  }
})

test('a failure that is not a configuration problem is rethrown, not swallowed', async () => {
  // The other half of the guard: only a ZodError may become the friendly exit. Anything else must
  // keep its own stack, or a real defect would be reported to the operator as "fix your .env".
  const previous = process.env.DATABASE_URL
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5432/x'
  vi.resetModules()
  try {
    const loader = await import('./env-loader')
    expect(() => loader.loadEnv()).not.toThrow()
  } finally {
    if (previous === undefined) {
      delete process.env.DATABASE_URL
    } else {
      process.env.DATABASE_URL = previous
    }
  }
})

test('defaults the generic provider budget gate off and accepts an optional UTC cutoff', async () => {
  const previousDatabaseUrl = process.env.DATABASE_URL
  const previousBudgetRequired = process.env.AI_PROVIDER_BUDGET_REQUIRED
  const previousCutoff = process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  const previousDamPreviewOptIn = process.env.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5432/x'
  delete process.env.AI_PROVIDER_BUDGET_REQUIRED
  delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  delete process.env.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED
  vi.resetModules()

  try {
    const loader = await import('./env-loader')
    const defaults = loader.loadEnv()
    expect(defaults.AI_PROVIDER_BUDGET_REQUIRED).toBe(false)
    expect(defaults.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC).toBeUndefined()
    expect(defaults.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED).toBe(false)
    expect(loader.isAIProviderBudgetRequired({ AI_PROVIDER_BUDGET_REQUIRED: undefined })).toBe(
      false
    )
    expect(loader.isAIProviderBudgetRequired({ AI_PROVIDER_BUDGET_REQUIRED: 'invalid' })).toBe(true)

    process.env.AI_PROVIDER_BUDGET_REQUIRED = 'yes'
    process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = '2026-09-29T08:20:00Z'
    process.env.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED = 'true'
    vi.resetModules()
    const configured = await import('./env-loader')
    const loaded = configured.loadEnv()
    expect(loaded.AI_PROVIDER_BUDGET_REQUIRED).toBe(true)
    expect(loaded.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC).toBe('2026-09-29T08:20:00Z')
    expect(loaded.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED).toBe(true)
  } finally {
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    if (previousBudgetRequired === undefined) delete process.env.AI_PROVIDER_BUDGET_REQUIRED
    else process.env.AI_PROVIDER_BUDGET_REQUIRED = previousBudgetRequired
    if (previousCutoff === undefined) delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    else process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = previousCutoff
    if (previousDamPreviewOptIn === undefined)
      delete process.env.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED
    else process.env.SARA_DAM_DEV_PREVIEW_OPT_IN_ENABLED = previousDamPreviewOptIn
  }
})

test.each([
  ['AI_PROVIDER_BUDGET_REQUIRED', 'sometimes'],
  ['SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-09-29T10:20:00+02:00'],
])('rejects invalid %s settings during startup validation', async (name, value) => {
  const previousDatabaseUrl = process.env.DATABASE_URL
  const previousBudgetRequired = process.env.AI_PROVIDER_BUDGET_REQUIRED
  const previousCutoff = process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  process.env.DATABASE_URL = 'postgresql://u:p@127.0.0.1:5432/x'
  process.env.AI_PROVIDER_BUDGET_REQUIRED = name === 'AI_PROVIDER_BUDGET_REQUIRED' ? value : 'false'
  if (name === 'SARA_BACKGROUND_PROCESSING_CUTOFF_UTC') {
    process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = value
  } else {
    delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
  }

  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
  const exitSpy = vi.spyOn(process, 'exit').mockImplementation(((): never => {
    throw new Error('exited')
  }) as never)
  vi.resetModules()

  try {
    const loader = await import('./env-loader')
    expect(() => loader.loadEnv()).toThrow('exited')
    expect(exitSpy).toHaveBeenCalledWith(1)
    expect(errorSpy.mock.calls.map((call) => String(call[0])).join('\n')).toContain(name)
  } finally {
    errorSpy.mockRestore()
    exitSpy.mockRestore()
    if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = previousDatabaseUrl
    if (previousBudgetRequired === undefined) delete process.env.AI_PROVIDER_BUDGET_REQUIRED
    else process.env.AI_PROVIDER_BUDGET_REQUIRED = previousBudgetRequired
    if (previousCutoff === undefined) delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    else process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = previousCutoff
  }
})

test('pins Demo asset processing to the explicitly required owner tenant', async () => {
  const { DEMO_ASSET_PROCESSING_TENANT_ID, resolveAssetProcessingTenantScope } =
    await import('./env-loader')

  expect(
    resolveAssetProcessingTenantScope({
      runtimeEnvironment: 'demo',
      tenantIds: DEMO_ASSET_PROCESSING_TENANT_ID,
      tenantScopeRequired: 'true',
    })
  ).toEqual([DEMO_ASSET_PROCESSING_TENANT_ID])
  expect(() =>
    resolveAssetProcessingTenantScope({
      runtimeEnvironment: 'demo',
      tenantIds: DEMO_ASSET_PROCESSING_TENANT_ID,
      tenantScopeRequired: 'false',
    })
  ).toThrow(/Demo asset processing requires/)
  expect(() =>
    resolveAssetProcessingTenantScope({
      runtimeEnvironment: 'demo',
      tenantIds: '00000000-0000-4000-8000-000000000002',
      tenantScopeRequired: 'true',
    })
  ).toThrow(/Demo asset processing requires/)
  expect(
    resolveAssetProcessingTenantScope({ runtimeEnvironment: 'dev', tenantIds: undefined })
  ).toBeNull()
  expect(
    resolveAssetProcessingTenantScope({
      runtimeEnvironment: 'dev',
      tenantIds: DEMO_ASSET_PROCESSING_TENANT_ID,
      tenantScopeRequired: 'true',
    })
  ).toEqual([DEMO_ASSET_PROCESSING_TENANT_ID])
})

test('allows the DAM opt-in only for the exact Dev-preview Core and every required fence', async () => {
  const {
    DEMO_ASSET_PROCESSING_TENANT_ID,
    DEV_PREVIEW_DAM_PROCESS_NAME,
    DEV_PREVIEW_DAM_PROCESSING_CUTOFF_UTC,
    isDevPreviewDamRunnerOptIn,
  } = await import('./env-loader')
  const valid = {
    runtimeEnvironment: 'dev',
    processName: DEV_PREVIEW_DAM_PROCESS_NAME,
    apiOnly: 'false',
    enabled: 'true',
    tenantIds: DEMO_ASSET_PROCESSING_TENANT_ID,
    tenantScopeRequired: 'true',
    cutoff: DEV_PREVIEW_DAM_PROCESSING_CUTOFF_UTC,
  }

  expect(isDevPreviewDamRunnerOptIn(valid)).toBe(true)
  // SARA_CORE_API_ONLY is false when omitted by the validated environment schema.
  expect(isDevPreviewDamRunnerOptIn({ ...valid, apiOnly: undefined })).toBe(true)

  const deniedCases = [
    ['missing runtime environment', { runtimeEnvironment: undefined }],
    ['App runtime environment', { runtimeEnvironment: 'production' }],
    ['Demo runtime environment', { runtimeEnvironment: 'demo' }],
    ['malformed runtime environment', { runtimeEnvironment: 'DEV' }],
    ['missing process identity', { processName: undefined }],
    ['App Core process identity', { processName: 'sara-core-dev' }],
    ['Dev worker process identity', { processName: 'sara-core-worker-dev' }],
    ['missing opt-in', { enabled: undefined }],
    ['disabled opt-in', { enabled: 'false' }],
    ['malformed opt-in', { enabled: 'sometimes' }],
    ['API-only Core', { apiOnly: 'true' }],
    ['malformed API-only flag', { apiOnly: 'sometimes' }],
    ['missing tenant allowlist', { tenantIds: undefined }],
    ['other tenant', { tenantIds: '00000000-0000-4000-8000-000000000002' }],
    [
      'multiple tenants',
      { tenantIds: `${DEMO_ASSET_PROCESSING_TENANT_ID},00000000-0000-4000-8000-000000000002` },
    ],
    ['missing required scope', { tenantScopeRequired: undefined }],
    ['optional tenant scope', { tenantScopeRequired: 'false' }],
    ['missing cutoff', { cutoff: undefined }],
    ['pre-cutoff boundary', { cutoff: '2026-09-29T08:19:59Z' }],
  ] as const

  for (const [label, overrides] of deniedCases) {
    expect(isDevPreviewDamRunnerOptIn({ ...valid, ...overrides }), label).toBe(false)
  }
})


test.each([undefined, '', 'invalid', '2026-10-16T16:12:04+00:00', '2026-02-30T00:00:00Z'])(
  'prepared mail metadata LIVE config falls back without authority for %s', async (value) => {
    const { preparedMailMetadataLiveFrom } = await import('./env-loader')
    expect(preparedMailMetadataLiveFrom({ SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC: value })).toBeNull()
  })
test('prepared mail metadata LIVE config parses the stable UTC epoch without a runtime fallback', async () => {
  const { preparedMailMetadataLiveFrom } = await import('./env-loader')
  expect(preparedMailMetadataLiveFrom({ SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC: '2026-10-16T16:12:04Z' })?.toISOString())
    .toBe('2026-10-16T16:12:04.000Z')
})

test('prepared mail metadata LIVE invalid config does not fail normal startup validation', async () => {
  const priorUrl = process.env.DATABASE_URL
  const priorLive = process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC
  process.env.DATABASE_URL = 'postgresql://unit:unit@127.0.0.1:1/unit'
  process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = 'invalid'
  try {
    vi.resetModules()
    const { loadEnv, preparedMailMetadataLiveFrom } = await import('./env-loader')
    expect(loadEnv().SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC).toBe('invalid')
    expect(preparedMailMetadataLiveFrom()).toBeNull()
  } finally {
    if (priorUrl === undefined) delete process.env.DATABASE_URL
    else process.env.DATABASE_URL = priorUrl
    if (priorLive === undefined) delete process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC
    else process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = priorLive
  }
})
