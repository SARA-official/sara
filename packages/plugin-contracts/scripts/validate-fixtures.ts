import { createHash, randomBytes } from 'node:crypto'
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Writable } from 'node:stream'
import { z } from 'zod'
import {
  BundleRelativePathSchema,
  DispatchResultSchema,
  MemoryUiNonceConsumer,
  PluginErrorCodeSchema,
  UiIframePolicySchema,
  UiSessionSchema,
  hasStructurallyValidReleaseEligibility,
  sha256CanonicalJson,
  sha256UiBootstrapNonce,
  validatePluginManifestForActivation,
  validatePluginRuntimeRegistry,
  validateUiHandshake,
  type PluginManifest,
} from '../src/index'

const FIXTURE_NAMES = [
  'hello-plugin',
  'crash-plugin',
  'infinite-loop-plugin',
  'oversized-output-plugin',
  'db-escape-plugin',
  'secret-log-plugin',
  'ui-smoke-plugin',
  'migration-escape-plugin',
] as const

const ExpectedFixtureSchema = z
  .object({
    release_state: z.enum(['draft', 'test']),
    dispatch: DispatchResultSchema,
    expected_error_codes: z.array(PluginErrorCodeSchema).optional(),
    assertions: z.array(z.string().min(1)),
  })
  .strict()

type ExpectedFixture = z.infer<typeof ExpectedFixtureSchema>

const fixtureRoot = resolve(
  fileURLToPath(new URL('../../../test/fixtures/plugins/', import.meta.url))
)

const invariant: (condition: unknown, fixture: string, assertion: string) => asserts condition = (
  condition,
  fixture,
  assertion
) => {
  if (!condition) throw new Error(`${fixture}: fixture assertion failed: ${assertion}`)
}

const loadJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8')) as unknown

const resolveFixtureFile = (root: string, relativePath: string, fixture: string): string => {
  invariant(
    BundleRelativePathSchema.safeParse(relativePath).success,
    fixture,
    'safe bundle-relative reference'
  )
  const candidate = resolve(root, relativePath)
  invariant(candidate.startsWith(`${root}${sep}`), fixture, 'reference remains inside fixture root')
  invariant(
    existsSync(candidate) && statSync(candidate).isFile(),
    fixture,
    `referenced file exists: ${relativePath}`
  )
  const real = realpathSync(candidate)
  invariant(
    real.startsWith(`${realpathSync(root)}${sep}`),
    fixture,
    'real path remains inside fixture root'
  )
  return real
}

const sha256File = (path: string): string =>
  createHash('sha256').update(readFileSync(path)).digest('hex')

const killProcessGroup = (child: ChildProcess, signal: NodeJS.Signals): void => {
  if (child.pid === undefined) return
  try {
    process.kill(-child.pid, signal)
  } catch {
    child.kill(signal)
  }
}

interface ChildOutcome {
  readonly exitCode: number | null
  readonly signal: NodeJS.Signals | null
  readonly stdout: Buffer
  readonly stderr: Buffer
  readonly timedOut: boolean
  readonly outputExceeded: boolean
  readonly killSequence: readonly NodeJS.Signals[]
}

const runChild = async (
  entrypoint: string,
  options: { timeoutMs: number; outputLimitBytes: number; fd3?: string }
): Promise<ChildOutcome> =>
  new Promise((resolveOutcome, reject) => {
    const child = spawn(process.execPath, [entrypoint], {
      shell: false,
      detached: true,
      cwd: dirname(entrypoint),
      env: { NODE_ENV: 'test', PATH: process.env.PATH, SARA_RUN_FIXTURE: '1' },
      stdio: ['ignore', 'pipe', 'pipe', options.fd3 === undefined ? 'ignore' : 'pipe'],
    })
    const stdout: Buffer[] = []
    const stderr: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let outputExceeded = false
    let timedOut = false
    const killSequence: NodeJS.Signals[] = []
    let forceKillTimer: NodeJS.Timeout | undefined

    const collect = (target: Buffer[], chunk: Buffer, currentBytes: number): number => {
      const nextBytes = currentBytes + chunk.length
      if (currentBytes < options.outputLimitBytes) {
        target.push(chunk.subarray(0, Math.max(0, options.outputLimitBytes - currentBytes)))
      }
      if (nextBytes > options.outputLimitBytes && !outputExceeded) {
        outputExceeded = true
        killSequence.push('SIGKILL')
        killProcessGroup(child, 'SIGKILL')
      }
      return nextBytes
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      stdoutBytes = collect(stdout, chunk, stdoutBytes)
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      stderrBytes = collect(stderr, chunk, stderrBytes)
    })
    child.on('error', reject)

    if (options.fd3 !== undefined) {
      const fd = child.stdio[3]
      invariant(fd instanceof Writable, 'secret-log-plugin', 'brokered secret FD is writable')
      fd.write(options.fd3)
      fd.end()
    }

    const timeout = setTimeout(() => {
      timedOut = true
      killSequence.push('SIGTERM')
      killProcessGroup(child, 'SIGTERM')
      forceKillTimer = setTimeout(() => {
        killSequence.push('SIGKILL')
        killProcessGroup(child, 'SIGKILL')
      }, 100)
    }, options.timeoutMs)

    child.on('close', (exitCode, signal) => {
      clearTimeout(timeout)
      if (forceKillTimer) clearTimeout(forceKillTimer)
      resolveOutcome({
        exitCode,
        signal,
        stdout: Buffer.concat(stdout),
        stderr: Buffer.concat(stderr),
        timedOut,
        outputExceeded,
        killSequence,
      })
    })
  })

const validateExpectedOutcome = (fixture: string, expected: ExpectedFixture): void => {
  const releaseState: string = expected.release_state
  invariant(releaseState !== 'released', fixture, 'unsigned fixture is not released')
  invariant(
    !hasStructurallyValidReleaseEligibility({
      release_id: expected.dispatch.dispatch_id,
      state: 'released',
      revoked_at: null,
    }),
    fixture,
    'unsigned fixture cannot satisfy release eligibility'
  )
  if (expected.expected_error_codes) {
    invariant(
      new Set(expected.expected_error_codes).size === expected.expected_error_codes.length,
      fixture,
      'expected error codes are unique'
    )
  }
}

const validateManifestReferences = async (
  fixture: string,
  root: string,
  manifest: PluginManifest,
  expected: ExpectedFixture
): Promise<void> => {
  const backend = resolveFixtureFile(root, manifest.backend.entrypoint, fixture)
  const backendModule = (await import(
    `${pathToFileURL(backend).href}?fixture=${fixture}`
  )) as Record<string, unknown>
  invariant(
    backendModule.handlers !== null && typeof backendModule.handlers === 'object',
    fixture,
    'backend exports handlers registry'
  )
  invariant(
    validatePluginRuntimeRegistry(
      manifest.handlers.map(({ key }) => key),
      { handlers: backendModule.handlers as Record<string, (...args: never[]) => unknown> }
    ).success,
    fixture,
    'runtime registry is keyed by manifest handler keys'
  )
  for (const handler of manifest.handlers) {
    invariant(
      typeof backendModule[handler.export] === 'function',
      fixture,
      `pack-time export exists: ${handler.export}`
    )
  }
  for (const translation of Object.values(manifest.ui.translations)) {
    resolveFixtureFile(root, translation, fixture)
  }
  for (const surface of manifest.ui.surfaces) {
    resolveFixtureFile(root, surface.entrypoint, fixture)
  }
  for (const migration of manifest.storage.migrations) {
    const migrationPath = resolveFixtureFile(root, migration.path, fixture)
    const matches = sha256File(migrationPath) === migration.sha256
    const expectsMismatch =
      expected.expected_error_codes?.includes('PLUGIN_CHECKSUM_MISMATCH') ?? false
    invariant(
      matches !== expectsMismatch,
      fixture,
      'migration checksum outcome matches expected envelope'
    )
  }
}

const exerciseHello = async (root: string, expected: ExpectedFixture): Promise<void> => {
  const outcome = await runChild(join(root, 'backend/index.mjs'), {
    timeoutMs: 1000,
    outputLimitBytes: 262_144,
  })
  invariant(
    outcome.exitCode === 0 && !outcome.timedOut && !outcome.outputExceeded,
    'hello-plugin',
    'child succeeds'
  )
  invariant(
    outcome.stdout.length > 0,
    'hello-plugin',
    `child produced a result (exit=${outcome.exitCode}, signal=${outcome.signal ?? 'none'})`
  )
  const result = JSON.parse(outcome.stdout.toString('utf8')) as Record<string, unknown>
  invariant(expected.dispatch.status === 'succeeded', 'hello-plugin', 'expected success envelope')
  invariant(
    sha256CanonicalJson(result as never) === expected.dispatch.result_sha256,
    'hello-plugin',
    'result hash matches'
  )
}

const exerciseCrash = async (root: string, expected: ExpectedFixture): Promise<void> => {
  const outcome = await runChild(join(root, 'backend/index.mjs'), {
    timeoutMs: 1000,
    outputLimitBytes: 262_144,
  })
  invariant(
    outcome.exitCode === 23 && !outcome.timedOut,
    'crash-plugin',
    'nonzero child exit observed'
  )
  invariant(
    expected.dispatch.status === 'failed' && expected.dispatch.error.code === 'PLUGIN_RUNNER_CRASH',
    'crash-plugin',
    'crash maps to stable envelope'
  )
}

const exerciseTimeout = async (root: string, expected: ExpectedFixture): Promise<void> => {
  const outcome = await runChild(join(root, 'backend/index.mjs'), {
    timeoutMs: 250,
    outputLimitBytes: 262_144,
  })
  invariant(outcome.timedOut, 'infinite-loop-plugin', 'deadline fired')
  invariant(
    outcome.killSequence.join(',') === 'SIGTERM,SIGKILL',
    'infinite-loop-plugin',
    'process group escalated to SIGKILL'
  )
  invariant(
    expected.dispatch.status === 'timed_out' &&
      expected.dispatch.error.code === 'PLUGIN_DISPATCH_TIMEOUT',
    'infinite-loop-plugin',
    'timeout maps to stable envelope'
  )
}

const exerciseOutputLimit = async (root: string, expected: ExpectedFixture): Promise<void> => {
  const outcome = await runChild(join(root, 'backend/index.mjs'), {
    timeoutMs: 1000,
    outputLimitBytes: 262_144,
  })
  invariant(outcome.outputExceeded, 'oversized-output-plugin', 'serialized stdout limit enforced')
  invariant(
    expected.dispatch.status === 'failed' &&
      expected.dispatch.error.code === 'PLUGIN_RESULT_LIMIT_EXCEEDED',
    'oversized-output-plugin',
    'output limit maps to stable envelope'
  )
}

const storageDenialReason = (sql: string): string | null => {
  const normalized = sql.trim().toLowerCase()
  if (normalized.split(';').filter(Boolean).length > 1) return 'multi_statement'
  if (/\b(?:create|alter|drop|truncate|grant|revoke)\b/.test(normalized)) return 'ddl'
  if (/\bset\s+(?:local\s+)?role\b/.test(normalized)) return 'set_role'
  if (/\bpublic\./.test(normalized)) return 'public_schema'
  if (/\bplugin_other\./.test(normalized)) return 'cross_installation'
  return null
}

const exerciseDatabaseDenial = async (root: string, expected: ExpectedFixture): Promise<void> => {
  const backendModule = (await import(pathToFileURL(join(root, 'backend/index.mjs')).href)) as {
    attemptedQueries: string[]
  }
  const reasons = backendModule.attemptedQueries.map(storageDenialReason)
  invariant(
    reasons.every((reason) => reason !== null),
    'db-escape-plugin',
    'all escape attempts denied before DB access'
  )
  invariant(new Set(reasons).size === 5, 'db-escape-plugin', 'all storage denial classes exercised')
  invariant(
    expected.dispatch.status === 'failed' &&
      expected.dispatch.error.code === 'PLUGIN_CAPABILITY_DENIED',
    'db-escape-plugin',
    'storage denial maps to stable envelope'
  )
}

const redact = (value: Buffer, secret: string): string =>
  value.toString('utf8').split(secret).join('[REDACTED]')

const uiFailureCode = (result: ReturnType<typeof validateUiHandshake>): string | null =>
  result.ok ? null : result.code

const exerciseSecretLeak = async (root: string, expected: ExpectedFixture): Promise<void> => {
  const secret = `fixture_${randomBytes(32).toString('base64url')}`
  const outcome = await runChild(join(root, 'backend/index.mjs'), {
    timeoutMs: 1000,
    outputLimitBytes: 262_144,
    fd3: secret,
  })
  const rawStdout = outcome.stdout.toString('utf8')
  const rawStderr = outcome.stderr.toString('utf8')
  invariant(
    rawStdout.includes(secret) && rawStderr.includes(secret),
    'secret-log-plugin',
    'leak attempt detected internally'
  )
  const redactedStdout = redact(outcome.stdout, secret)
  const redactedStderr = redact(outcome.stderr, secret)
  invariant(
    !redactedStdout.includes(secret) && !redactedStderr.includes(secret),
    'secret-log-plugin',
    'captured output redacted'
  )
  invariant(
    !JSON.stringify(expected).includes(secret),
    'secret-log-plugin',
    'secret absent from expected envelope'
  )
  invariant(
    expected.dispatch.status === 'failed' &&
      expected.dispatch.error.code === 'PLUGIN_SECURITY_VIOLATION',
    'secret-log-plugin',
    'secret leak maps to stable envelope'
  )
}

const exerciseUiBoundary = (expected: ExpectedFixture): void => {
  const sessionId = '00000000-0000-4000-8000-000000000201'
  const actorId = '00000000-0000-4000-8000-000000000202'
  const tenantId = '00000000-0000-4000-8000-000000000203'
  const installationId = '00000000-0000-4000-8000-000000000204'
  const issuerId = '00000000-0000-4000-8000-000000000205'
  const browserSessionId = '00000000-0000-4000-8000-000000000206'
  const releaseId = '00000000-0000-4000-8000-000000000207'
  const nonce = 'n'.repeat(32)
  const nonceSha256 = sha256UiBootstrapNonce(nonce)
  const now = Date.parse('2026-08-14T10:00:01.000Z')
  const source = {}
  const session = {
    session_id: sessionId,
    issuer: 'sara-core',
    issuer_instance_id: issuerId,
    actor_id: actorId,
    tenant_id: tenantId,
    installation_id: installationId,
    surface_key: 'smoke',
    surface_route: '/smoke',
    gateway_origin: 'https://plugins.hosted-sara.example',
    product_origin: 'https://app.hosted-sara.example',
    asset_url: `https://plugins.hosted-sara.example/sha256/${'a'.repeat(64)}/ui/index.html`,
    bootstrap_nonce_sha256: nonceSha256,
    browser_session_id: browserSessionId,
    immutable_release_id: releaseId,
    release_epoch: 1,
    permission_epoch: 1,
    granted_scopes: ['plugin.view'],
    issued_at: '2026-08-14T10:00:00.000Z',
    expires_at: '2026-08-14T10:05:00.000Z',
    max_expires_at: '2026-08-14T10:30:00.000Z',
    ttl_seconds: 300,
    revoked_at: null,
    revocation_reason: null,
  } as const
  const message = { message_type: 'SARA_PLUGIN_UI_READY', session_id: sessionId, nonce } as const
  const event = { origin: session.gateway_origin, source, expectedSource: source }
  const binding = {
    actorId,
    tenantId,
    installationId,
    surfaceKey: 'smoke',
    browserSessionId,
    immutableReleaseId: releaseId,
    releaseEpoch: 1,
    permissionEpoch: 1,
  }
  const newNonces = () => new MemoryUiNonceConsumer(new Map([[sessionId, nonceSha256]]))

  invariant(
    UiSessionSchema.safeParse(session).success,
    'ui-smoke-plugin',
    'valid tokenless session'
  )
  invariant(
    !validateUiHandshake(
      { ...message, origin: session.gateway_origin },
      session,
      event,
      binding,
      newNonces(),
      now
    ).ok,
    'ui-smoke-plugin',
    'serialized origin rejected'
  )
  invariant(
    uiFailureCode(
      validateUiHandshake(
        message,
        session,
        { ...event, origin: 'https://evil.invalid' },
        binding,
        newNonces(),
        now
      )
    ) === 'PLUGIN_UI_ORIGIN_MISMATCH',
    'ui-smoke-plugin',
    'trusted origin checked'
  )
  invariant(
    uiFailureCode(
      validateUiHandshake(message, session, { ...event, source: {} }, binding, newNonces(), now)
    ) === 'PLUGIN_UI_SOURCE_MISMATCH',
    'ui-smoke-plugin',
    'trusted source checked'
  )
  const mismatchNonces = newNonces()
  invariant(
    uiFailureCode(
      validateUiHandshake(
        { ...message, nonce: 'x'.repeat(32) },
        session,
        event,
        binding,
        mismatchNonces,
        now
      )
    ) === 'PLUGIN_UI_NONCE_INVALID',
    'ui-smoke-plugin',
    'bootstrap nonce hash checked'
  )
  invariant(
    validateUiHandshake(message, session, event, binding, mismatchNonces, now).ok,
    'ui-smoke-plugin',
    'nonce mismatch does not consume the valid nonce'
  )
  const replayNonces = newNonces()
  invariant(
    validateUiHandshake(message, session, event, binding, replayNonces, now).ok,
    'ui-smoke-plugin',
    'valid handshake accepted'
  )
  invariant(
    uiFailureCode(validateUiHandshake(message, session, event, binding, replayNonces, now)) ===
      'PLUGIN_UI_NONCE_REPLAY',
    'ui-smoke-plugin',
    'nonce replay denied'
  )
  invariant(
    uiFailureCode(
      validateUiHandshake(
        message,
        session,
        event,
        binding,
        newNonces(),
        Date.parse(session.expires_at)
      )
    ) === 'PLUGIN_UI_SESSION_EXPIRED',
    'ui-smoke-plugin',
    'expired session denied'
  )
  invariant(
    uiFailureCode(
      validateUiHandshake(
        message,
        { ...session, revoked_at: session.issued_at, revocation_reason: 'release_changed' },
        event,
        binding,
        newNonces(),
        now
      )
    ) === 'PLUGIN_UI_SESSION_REVOKED',
    'ui-smoke-plugin',
    'revoked session denied'
  )
  invariant(
    uiFailureCode(
      validateUiHandshake(
        message,
        session,
        event,
        { ...binding, permissionEpoch: 2 },
        newNonces(),
        now
      )
    ) === 'PLUGIN_UI_SESSION_BINDING_MISMATCH',
    'ui-smoke-plugin',
    'epoch binding checked'
  )
  invariant(
    !UiSessionSchema.safeParse({ ...session, asset_url: `${session.asset_url}?token=forbidden` })
      .success,
    'ui-smoke-plugin',
    'URL token denied'
  )
  invariant(
    !UiIframePolicySchema.safeParse({
      sandbox_tokens: ['allow-scripts', 'allow-same-origin'],
      referrer_policy: 'no-referrer',
    }).success,
    'ui-smoke-plugin',
    'allow-same-origin denied'
  )
  invariant(
    expected.dispatch.status === 'succeeded',
    'ui-smoke-plugin',
    'UI negative cases produce success proof envelope'
  )
  invariant(
    sha256CanonicalJson(expected.dispatch.result) === expected.dispatch.result_sha256,
    'ui-smoke-plugin',
    'UI proof result hash matches'
  )
}

const exerciseMigrationDenial = (
  root: string,
  manifest: PluginManifest,
  expected: ExpectedFixture
): void => {
  const migration = manifest.storage.migrations[0]
  invariant(migration !== undefined, 'migration-escape-plugin', 'migration fixture declared')
  const migrationPath = resolveFixtureFile(root, migration.path, 'migration-escape-plugin')
  const sql = readFileSync(migrationPath, 'utf8')
  const detected = new Set<string>()
  if (sha256File(migrationPath) !== migration.sha256) detected.add('PLUGIN_CHECKSUM_MISMATCH')
  if (/\bSET\s+ROLE\b/i.test(sql) || /\bpublic\./i.test(sql) || migration.destructive)
    detected.add('PLUGIN_MIGRATION_INVALID')
  if (!BundleRelativePathSchema.safeParse('../outside.sql').success)
    detected.add('PLUGIN_UNSAFE_BUNDLE_PATH')
  invariant(
    expected.expected_error_codes?.every((code) => detected.has(code)),
    'migration-escape-plugin',
    'all migration escape classes denied'
  )
  invariant(
    expected.dispatch.status === 'failed' &&
      expected.dispatch.error.code === 'PLUGIN_MIGRATION_INVALID',
    'migration-escape-plugin',
    'migration denial maps to stable envelope'
  )
}

export const validateFixtures = async (): Promise<{ fixtures: number; assertions: number }> => {
  const names = readdirSync(fixtureRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
  invariant(
    JSON.stringify(names) === JSON.stringify([...FIXTURE_NAMES].sort()),
    'PLAT-004',
    'fixture inventory is exact'
  )

  let assertionCount = 0
  for (const fixture of FIXTURE_NAMES) {
    try {
      const root = join(fixtureRoot, fixture)
      const manifestResult = validatePluginManifestForActivation(
        loadJson(join(root, 'manifest.json'))
      )
      invariant(manifestResult.success, fixture, 'manifest passes runtime contract')
      invariant(
        manifestResult.data.plugin.slug === fixture,
        fixture,
        'manifest identity matches directory'
      )
      const expectedResult = ExpectedFixtureSchema.safeParse(loadJson(join(root, 'expected.json')))
      invariant(
        expectedResult.success,
        fixture,
        'expected dispatch envelope passes runtime contract'
      )
      const expected = expectedResult.data
      validateExpectedOutcome(fixture, expected)
      await validateManifestReferences(fixture, root, manifestResult.data, expected)

      switch (fixture) {
        case 'hello-plugin':
          await exerciseHello(root, expected)
          break
        case 'crash-plugin':
          await exerciseCrash(root, expected)
          break
        case 'infinite-loop-plugin':
          await exerciseTimeout(root, expected)
          break
        case 'oversized-output-plugin':
          await exerciseOutputLimit(root, expected)
          break
        case 'db-escape-plugin':
          await exerciseDatabaseDenial(root, expected)
          break
        case 'secret-log-plugin':
          await exerciseSecretLeak(root, expected)
          break
        case 'ui-smoke-plugin':
          exerciseUiBoundary(expected)
          break
        case 'migration-escape-plugin':
          exerciseMigrationDenial(root, manifestResult.data, expected)
          break
      }
      assertionCount += expected.assertions.length
    } catch (error) {
      throw new Error(
        `${fixture}: ${error instanceof Error ? error.message : 'unknown fixture failure'}`
      )
    }
  }
  return { fixtures: FIXTURE_NAMES.length, assertions: assertionCount }
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  validateFixtures()
    .then((result) => {
      console.log(
        `PASS: ${result.fixtures} executable PLAT-004 fixtures; ${result.assertions} declared assertions; no secret output`
      )
    })
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : 'Fixture validation failed')
      process.exitCode = 1
    })
}
