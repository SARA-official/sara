import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import type { Kysely } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import {
  DatabaseService,
  SCHEMA_V1_BASELINE_MANIFEST_CONTRACT,
  loadSchemaV1ReleaseContract,
  readSchemaV1Status,
  resolveCoreDatabaseReadiness,
  type SchemaV1ReleaseContract,
  type SchemaV1StatusRow,
} from './DatabaseService'

const validStatus = {
  schema_epoch: 'schema-v1',
  baseline_package_sha256: 'a'.repeat(64),
  flyway_history_sha256: 'b'.repeat(64),
} satisfies SchemaV1StatusRow
const validReleaseContract: Readonly<SchemaV1ReleaseContract> = Object.freeze({
  baseline_package_sha256: validStatus.baseline_package_sha256,
  flyway_history_sha256: validStatus.flyway_history_sha256,
  flyway_history_row_count: 1,
})
const temporaryRoots: string[] = []
const demoSourceEnvironmentKeys = [
  'BUILD_COMMIT',
  'NODE_ENV',
  'SARA_BUILD_METADATA_PATH',
  'SARA_CORE_API_ONLY',
  'SARA_PROCESS_NAME',
  'SARA_RUNTIME_ENVIRONMENT',
  'SARA_SCHEMA_V1_CONTRACT_MODE',
  'SARA_SCHEMA_V1_SOURCE_ROOT',
  'SARA_WORKER_PROCESS_ENABLED',
  'SARA_WORKTREE_KEY',
] as const
const originalDemoSourceEnvironment = Object.fromEntries(
  demoSourceEnvironmentKeys.map((key) => [key, process.env[key]])
)

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`
  if (value !== null && typeof value === 'object') {
    const record = value as Record<string, unknown>
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`
  }
  const encoded = JSON.stringify(value)
  if (encoded === undefined) throw new Error('Invalid JSON value')
  return encoded
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

async function releaseFixture(): Promise<{
  buildMetadataPath: string
  expectedContract: SchemaV1ReleaseContract
  expectedHistoryPath: string
}> {
  const root = await mkdtemp(join(tmpdir(), 'sara-core-schema-v1-release-'))
  temporaryRoots.push(root)
  const buildMetadataPath = join(root, 'apps/core/dist/runtime-build-metadata.json')
  const baselineManifestPath = join(root, 'database/schema-v1/manifest.json')
  const expectedHistoryPath = join(root, 'scripts/db-v1/expected-history.generated.json')
  const payloads = SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.payloadPaths

  await Promise.all([
    mkdir(dirname(buildMetadataPath), { recursive: true }),
    mkdir(dirname(baselineManifestPath), { recursive: true }),
    mkdir(dirname(expectedHistoryPath), { recursive: true }),
  ])
  await writeFile(
    buildMetadataPath,
    JSON.stringify({
      schema: 'sara.runtime-build-metadata.v1',
      service_version: '1.0.0',
      build_commit: 'c'.repeat(40),
      build_time: '2026-09-12T00:00:00.000Z',
      build_dirty: false,
      capability_registry_digest: 'd'.repeat(64),
    })
  )

  const files = []
  for (const [index, path] of payloads.entries()) {
    const contents = `-- immutable baseline payload ${index + 1}\n`
    await writeFile(join(root, path), contents)
    files.push({ path, sha256: sha256(contents) })
  }
  const unsignedBaselineManifest = {
    schema: SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.schema,
    generated_by: SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.generatedBy,
    postgres_image: {
      reference: 'postgres:test',
      digest: `sha256:${'e'.repeat(64)}`,
    },
    flyway: {
      version: '13.6.0',
      artifact: 'flyway:test',
      digest: `sha256:${'f'.repeat(64)}`,
    },
    files,
  }
  const baselinePackageSha256 = sha256(canonicalJson(unsignedBaselineManifest))
  await writeFile(
    baselineManifestPath,
    JSON.stringify({ ...unsignedBaselineManifest, sha256: baselinePackageSha256 })
  )

  const unsignedExpectedHistory = {
    flyway_history_sha256: 'b'.repeat(64),
    generated_by: 'scripts/db-v1/generate-expected-history.mjs',
    migration_set_sha256: 'a'.repeat(64),
    row_count: 1,
    schema: 'sara.flyway-derived-history.v1',
  }
  await writeFile(
    expectedHistoryPath,
    JSON.stringify({
      ...unsignedExpectedHistory,
      sha256: sha256(canonicalJson(unsignedExpectedHistory)),
    })
  )
  await writeFile(
    join(root, 'scripts/db-v1/expected-history.mjs'),
    "throw new Error('release JavaScript must never execute')\n"
  )

  return {
    buildMetadataPath,
    expectedContract: {
      baseline_package_sha256: baselinePackageSha256,
      flyway_history_sha256: unsignedExpectedHistory.flyway_history_sha256,
      flyway_history_row_count: unsignedExpectedHistory.row_count,
    },
    expectedHistoryPath,
  }
}

afterEach(async () => {
  for (const key of demoSourceEnvironmentKeys) {
    const original = originalDemoSourceEnvironment[key]
    if (original === undefined) delete process.env[key]
    else process.env[key] = original
  }
  await Promise.all(
    temporaryRoots.splice(0).map((root) => rm(root, { force: true, recursive: true }))
  )
})

async function governedDemoSourceFixture() {
  const fixture = await releaseFixture()
  const root = resolve(dirname(fixture.buildMetadataPath), '..', '..', '..')
  await mkdir(join(root, 'apps/web'), { recursive: true })
  await writeFile(join(root, 'apps/web/next-env.d.ts'), '// generated by Next.js\n')
  execFileSync('git', ['init', '--quiet'], { cwd: root })
  execFileSync('git', ['config', 'user.email', 'demo-contract-test@example.invalid'], { cwd: root })
  execFileSync('git', ['config', 'user.name', 'Demo Contract Test'], { cwd: root })
  execFileSync('git', ['add', '.'], { cwd: root })
  execFileSync('git', ['commit', '--quiet', '-m', 'test: create governed Demo source fixture'], {
    cwd: root,
  })
  const buildCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim()

  return { ...fixture, root, buildCommit }
}

async function commitDemoSourceChange(
  fixture: Awaited<ReturnType<typeof governedDemoSourceFixture>>,
  path: string,
  contents: string
): Promise<string> {
  const absolutePath = join(fixture.root, ...path.split('/'))
  await mkdir(dirname(absolutePath), { recursive: true })
  await writeFile(absolutePath, contents)
  execFileSync('git', ['add', '--', path], { cwd: fixture.root })
  execFileSync('git', ['commit', '--quiet', '-m', `test: change ${path}`], { cwd: fixture.root })
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: fixture.root,
    encoding: 'utf8',
  }).trim()
}

function useGovernedDemoSource(root: string, buildCommit: string, processName = 'sara-core-demo') {
  delete process.env.SARA_BUILD_METADATA_PATH
  process.env.BUILD_COMMIT = buildCommit
  process.env.NODE_ENV = 'development'
  process.env.SARA_CORE_API_ONLY = 'true'
  process.env.SARA_PROCESS_NAME = processName
  process.env.SARA_RUNTIME_ENVIRONMENT = 'demo'
  process.env.SARA_SCHEMA_V1_CONTRACT_MODE = 'governed-demo-source'
  process.env.SARA_SCHEMA_V1_SOURCE_ROOT = root
  process.env.SARA_WORKER_PROCESS_ENABLED = 'false'
  process.env.SARA_WORKTREE_KEY = 'demo'
}

function databaseFixture(error?: Error) {
  const execute = error ? vi.fn().mockRejectedValue(error) : vi.fn().mockResolvedValue([])
  const limit = vi.fn(() => ({ execute }))
  const selectFrom = vi.fn(() => ({ limit }))

  return {
    database: { selectFrom } as unknown as Kysely<Database>,
    execute,
    limit,
    selectFrom,
  }
}

/**
 * Minimal Kysely executor stub for the two raw statements the marker reader
 * issues. It records the compiled SQL so a test can prove which statements ran
 * and in which order, and rejects once the canned answers are exhausted.
 */
function rawSqlFixture(answers: Array<{ rows: readonly unknown[] }>) {
  const compiled: string[] = []
  const executeQuery = vi.fn(async () => {
    const answer = answers[compiled.length - 1]
    if (!answer) throw new Error('unexpected statement')
    return answer
  })
  const executor = {
    transformQuery: (node: unknown) => node,
    compileQuery: (node: { sqlFragments?: readonly string[] }) => {
      const text = (node.sqlFragments ?? []).join(' ? ')
      compiled.push(text)
      return { sql: text, parameters: [], query: node }
    },
    executeQuery,
    withPlugins: () => executor,
  }

  return {
    compiled,
    database: { getExecutor: () => executor } as unknown as Kysely<Database>,
    executeQuery,
  }
}

describe('DatabaseService health readiness', () => {
  it('reports healthy only with database-derived Schema V1 and Flyway evidence', async () => {
    const fixture = databaseFixture()
    const readStatus = vi.fn().mockResolvedValue([validStatus])
    const prefixMatcher = vi.fn()
    const service = new DatabaseService(
      fixture.database,
      readStatus,
      validReleaseContract,
      prefixMatcher
    )

    await expect(service.healthCheck()).resolves.toEqual({
      status: 'healthy',
      latency: expect.any(Number),
      schema_v1: 'verified',
      ...validStatus,
      release_flyway_history_sha256: validReleaseContract.flyway_history_sha256,
      release_flyway_history_row_count: validReleaseContract.flyway_history_row_count,
      flyway_history_compatibility: 'exact',
    })
    expect(fixture.selectFrom).toHaveBeenCalledWith('tenant')
    expect(fixture.limit).toHaveBeenCalledWith(1)
    expect(readStatus).toHaveBeenCalledOnce()
    expect(readStatus).toHaveBeenCalledWith(fixture.database)
    expect(prefixMatcher).not.toHaveBeenCalled()
  })

  it('keeps an old release ready after an exact append-only migration', async () => {
    const fixture = databaseFixture()
    const appendedStatus = { ...validStatus, flyway_history_sha256: 'c'.repeat(64) }
    const prefixMatcher = vi.fn().mockResolvedValue(true)
    const service = new DatabaseService(
      fixture.database,
      vi.fn().mockResolvedValue([appendedStatus]),
      validReleaseContract,
      prefixMatcher
    )

    await expect(service.healthCheck()).resolves.toEqual({
      status: 'healthy',
      latency: expect.any(Number),
      schema_v1: 'verified',
      ...appendedStatus,
      release_flyway_history_sha256: validReleaseContract.flyway_history_sha256,
      release_flyway_history_row_count: validReleaseContract.flyway_history_row_count,
      flyway_history_compatibility: 'forward-compatible',
    })
    expect(prefixMatcher).toHaveBeenCalledOnce()
    expect(prefixMatcher).toHaveBeenCalledWith(
      fixture.database,
      validReleaseContract.flyway_history_row_count,
      validReleaseContract.flyway_history_sha256
    )
  })

  it('rejects a changed history head when its release prefix cannot be proven exactly', async () => {
    const fixture = databaseFixture()
    const prefixMatcher = vi.fn().mockResolvedValue(false)
    const service = new DatabaseService(
      fixture.database,
      vi.fn().mockResolvedValue([{ ...validStatus, flyway_history_sha256: 'c'.repeat(64) }]),
      validReleaseContract,
      prefixMatcher
    )

    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'unhealthy',
      schema_epoch: null,
      baseline_package_sha256: null,
      flyway_history_sha256: null,
    })
    expect(prefixMatcher).toHaveBeenCalledOnce()
  })

  it('fails closed when the database cannot prove an otherwise possible history prefix', async () => {
    const fixture = databaseFixture()
    const service = new DatabaseService(
      fixture.database,
      vi.fn().mockResolvedValue([{ ...validStatus, flyway_history_sha256: 'c'.repeat(64) }]),
      validReleaseContract,
      vi.fn().mockRejectedValue(new Error('private history detail'))
    )

    const health = await service.healthCheck()
    expect(health).toEqual({
      status: 'unhealthy',
      latency: expect.any(Number),
      schema_epoch: null,
      baseline_package_sha256: null,
      flyway_history_sha256: null,
      release_flyway_history_sha256: null,
      release_flyway_history_row_count: null,
      flyway_history_compatibility: null,
      error: 'Database readiness could not be proven',
    })
    expect(JSON.stringify(health)).not.toContain('private history detail')
  })

  it.each([
    { name: 'no status row', rows: [] },
    { name: 'multiple status rows', rows: [validStatus, validStatus] },
    {
      name: 'a wrong epoch',
      rows: [{ ...validStatus, schema_epoch: 'schema-v2' }],
    },
    {
      name: 'a malformed baseline hash',
      rows: [{ ...validStatus, baseline_package_sha256: 'A'.repeat(64) }],
    },
    {
      name: 'a malformed Flyway history hash',
      rows: [{ ...validStatus, flyway_history_sha256: 'not-a-sha256' }],
    },
    {
      name: 'a different well-formed baseline hash',
      rows: [{ ...validStatus, baseline_package_sha256: 'c'.repeat(64) }],
    },
    {
      name: 'a different well-formed Flyway history hash',
      rows: [{ ...validStatus, flyway_history_sha256: 'd'.repeat(64) }],
    },
  ])('fails closed when the status function returns $name', async ({ rows }) => {
    const fixture = databaseFixture()
    const service = new DatabaseService(
      fixture.database,
      vi.fn().mockResolvedValue(rows),
      validReleaseContract
    )

    await expect(service.healthCheck()).resolves.toEqual({
      status: 'unhealthy',
      latency: expect.any(Number),
      schema_epoch: null,
      baseline_package_sha256: null,
      flyway_history_sha256: null,
      release_flyway_history_sha256: null,
      release_flyway_history_row_count: null,
      flyway_history_compatibility: null,
      error: 'Database readiness could not be proven',
    })
  })

  it('fails closed when the immutable release contract cannot be loaded', async () => {
    const fixture = databaseFixture()
    const service = new DatabaseService(
      fixture.database,
      vi.fn().mockResolvedValue([validStatus]),
      null
    )

    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'unhealthy',
      schema_epoch: null,
      baseline_package_sha256: null,
      flyway_history_sha256: null,
      release_flyway_history_sha256: null,
      release_flyway_history_row_count: null,
      flyway_history_compatibility: null,
    })
  })

  it('detects runtime drift after an initially matching readiness check', async () => {
    const fixture = databaseFixture()
    const readStatus = vi
      .fn()
      .mockResolvedValueOnce([validStatus])
      .mockResolvedValueOnce([{ ...validStatus, flyway_history_sha256: 'e'.repeat(64) }])
    const service = new DatabaseService(
      fixture.database,
      readStatus,
      validReleaseContract,
      vi.fn().mockResolvedValue(false)
    )

    await expect(service.healthCheck()).resolves.toMatchObject({ status: 'healthy' })
    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'unhealthy',
      schema_epoch: null,
      baseline_package_sha256: null,
      flyway_history_sha256: null,
      release_flyway_history_sha256: null,
      release_flyway_history_row_count: null,
      flyway_history_compatibility: null,
    })
  })

  it.each([
    {
      name: 'the connectivity probe fails',
      databaseError: new Error('postgres://user:' + 'secret@example.invalid/database'),
      statusError: undefined,
    },
    {
      name: 'the status function is absent or denied',
      databaseError: undefined,
      statusError: new Error('permission denied for private migration relation secret_table'),
    },
  ])('fails closed without leaking details when $name', async ({ databaseError, statusError }) => {
    const fixture = databaseFixture(databaseError)
    const readStatus = statusError
      ? vi.fn().mockRejectedValue(statusError)
      : vi.fn().mockResolvedValue([validStatus])
    const service = new DatabaseService(fixture.database, readStatus, validReleaseContract)

    const health = await service.healthCheck()

    expect(health).toEqual({
      status: 'unhealthy',
      latency: expect.any(Number),
      schema_epoch: null,
      baseline_package_sha256: null,
      flyway_history_sha256: null,
      release_flyway_history_sha256: null,
      release_flyway_history_row_count: null,
      flyway_history_compatibility: null,
      error: 'Database readiness could not be proven',
    })
    expect(JSON.stringify(health)).not.toContain('secret')
    if (databaseError) expect(readStatus).not.toHaveBeenCalled()
  })

  it('discloses an absent Schema V1 marker as pending instead of health or failure', async () => {
    const fixture = databaseFixture()
    const prefixMatcher = vi.fn()
    const service = new DatabaseService(
      fixture.database,
      vi.fn().mockResolvedValue(null),
      validReleaseContract,
      prefixMatcher
    )

    const health = await service.healthCheck()

    expect(health).toEqual({
      status: 'degraded',
      latency: expect.any(Number),
      schema_v1: 'pending',
      schema_epoch: null,
      baseline_package_sha256: null,
      flyway_history_sha256: null,
      release_flyway_history_sha256: validReleaseContract.flyway_history_sha256,
      release_flyway_history_row_count: validReleaseContract.flyway_history_row_count,
      flyway_history_compatibility: null,
    })
    // The payload has to carry the disclosure and nothing that reads as health:
    // no epoch, no database-derived digest, and not the word itself anywhere.
    expect(health.schema_v1).toBe('pending')
    expect(health.status).not.toBe('healthy')
    expect(JSON.stringify(health)).not.toContain('healthy')
    expect(health.error).toBeUndefined()
    expect(prefixMatcher).not.toHaveBeenCalled()
  })

  it('separates an absent marker from a marker that is present and wrong', async () => {
    const fixture = databaseFixture()
    const service = (rows: unknown) =>
      new DatabaseService(fixture.database, vi.fn().mockResolvedValue(rows), validReleaseContract)

    await expect(service(null).healthCheck()).resolves.toMatchObject({
      status: 'degraded',
      schema_v1: 'pending',
    })
    // Present but empty, and present but contradicting the release, are both
    // evidence about an existing marker and stay hard failures.
    for (const present of [[], [{ ...validStatus, schema_epoch: 'schema-v0' }]]) {
      const health = await service(present).healthCheck()
      expect(health).toMatchObject({
        status: 'unhealthy',
        schema_epoch: null,
        error: 'Database readiness could not be proven',
      })
      expect(health.schema_v1).toBeUndefined()
    }
  })

  it('returns to strict validation on the first check after the marker appears', async () => {
    const fixture = databaseFixture()
    const readStatus = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce([{ ...validStatus, baseline_package_sha256: 'c'.repeat(64) }])
      .mockResolvedValueOnce([validStatus])
    const service = new DatabaseService(fixture.database, readStatus, validReleaseContract, vi.fn())

    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'degraded',
      schema_v1: 'pending',
    })
    // Tolerance is not carried over: the very next check with a real marker is
    // strict again, and a marker that contradicts the release fails closed.
    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'unhealthy',
      error: 'Database readiness could not be proven',
    })
    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'healthy',
      schema_v1: 'verified',
    })
    expect(readStatus).toHaveBeenCalledTimes(3)
  })

  it('maps database readiness to the top-level health and HTTP contract', () => {
    expect(resolveCoreDatabaseReadiness({ status: 'healthy' })).toEqual({
      status: 'ok',
      httpStatus: 200,
    })
    // Degraded serves traffic, so dev-preview and Demo come back, but it never
    // reports the readiness word the healthy path uses.
    expect(resolveCoreDatabaseReadiness({ status: 'degraded' })).toEqual({
      status: 'degraded',
      httpStatus: 200,
    })
    expect(resolveCoreDatabaseReadiness({ status: 'unhealthy' })).toEqual({
      status: 'unhealthy',
      httpStatus: 503,
    })
  })
})

describe('Schema V1 marker reading', () => {
  it('reports absence from the catalog without querying the marker itself', async () => {
    const fixture = rawSqlFixture([{ rows: [{ present: false }] }])

    await expect(readSchemaV1Status(fixture.database)).resolves.toBeNull()
    expect(fixture.compiled).toHaveLength(1)
    expect(fixture.compiled[0]).toContain('to_regprocedure')
    expect(fixture.compiled.join('\n')).not.toContain('FROM public.sara_schema_v1_status()')
  })

  it('reads the marker rows only once the catalog proves the marker exists', async () => {
    const fixture = rawSqlFixture([{ rows: [{ present: true }] }, { rows: [validStatus] }])

    await expect(readSchemaV1Status(fixture.database)).resolves.toEqual([validStatus])
    expect(fixture.compiled).toHaveLength(2)
    expect(fixture.compiled[1]).toContain('FROM public.sara_schema_v1_status()')
  })

  it.each([
    { name: 'the catalog query fails', answers: [] },
    { name: 'the catalog answers no rows', answers: [{ rows: [] }] },
    { name: 'the catalog answers a non-boolean', answers: [{ rows: [{ present: 'yes' }] }] },
  ])('fails closed rather than claiming absence when $name', async ({ answers }) => {
    const fixture = rawSqlFixture(answers)

    await expect(readSchemaV1Status(fixture.database)).rejects.toThrow()
  })
})

describe('Schema V1 release contract loading', () => {
  it('matches the committed generated baseline manifest and payload digests', async () => {
    const repositoryRoot = resolve(__dirname, '../../../..')
    const manifest = JSON.parse(
      await readFile(join(repositoryRoot, 'database/schema-v1/manifest.json'), 'utf8')
    ) as {
      schema: string
      generated_by: string
      files: Array<{ path: string; sha256: string }>
      sha256: string
    }

    expect(Object.keys(manifest).sort()).toEqual(
      [...SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.keys].sort()
    )
    expect(manifest.schema).toBe(SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.schema)
    expect(manifest.generated_by).toBe(SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.generatedBy)
    const { sha256: claimedSha256, ...unsignedManifest } = manifest
    expect(sha256(canonicalJson(unsignedManifest))).toBe(claimedSha256)

    for (const [
      index,
      payloadPath,
    ] of SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.payloadPaths.entries()) {
      const contents = await readFile(join(repositoryRoot, payloadPath), 'utf8')
      expect(manifest.files[index]).toEqual({ path: payloadPath, sha256: sha256(contents) })
    }
  })

  it('loads only the exact immutable release baseline and generated history data', async () => {
    const fixture = await releaseFixture()

    expect(loadSchemaV1ReleaseContract(fixture.buildMetadataPath)).toEqual(fixture.expectedContract)
  })

  it.each(['sara-core-demo', 'sara-core-demo-candidate'])(
    'loads the digest-verified contract for governed Demo Core identity %s',
    async (processName) => {
      const fixture = await governedDemoSourceFixture()
      useGovernedDemoSource(fixture.root, fixture.buildCommit, processName)

      const contract = loadSchemaV1ReleaseContract()
      expect(contract).toEqual(fixture.expectedContract)
      const database = databaseFixture()
      const service = new DatabaseService(
        database.database,
        vi.fn().mockResolvedValue([
          {
            schema_epoch: 'schema-v1',
            baseline_package_sha256: fixture.expectedContract.baseline_package_sha256,
            flyway_history_sha256: fixture.expectedContract.flyway_history_sha256,
          },
        ]),
        contract
      )
      await expect(service.healthCheck()).resolves.toMatchObject({
        status: 'healthy',
        schema_v1: 'verified',
        flyway_history_compatibility: 'exact',
      })
    }
  )

  it('accepts the exact incident diff, all Web content, and documentation text paths', async () => {
    const fixture = await governedDemoSourceFixture()
    const changes = [
      [
        'apps/web/src/app/pages/[pageRef]/_components/PageSection.tsx',
        'export const PageSection = "Demo"\n',
      ],
      [
        'apps/web/src/features/artifacts/__tests__/chart-viewer.test.tsx',
        'export const chartViewerTest = true\n',
      ],
      ['docs/plans/pages-presentation/ppw-l06-journey-script.md', '# Pages presentation journey\n'],
      ['apps/web/package.json', '{"name":"@sara/web"}\n'],
      ['apps/web/scripts/build.mjs', 'export const build = true\n'],
      ['apps/web/src/runtime/unknown.yaml', 'runtime: demo\n'],
      ['apps/web/public/worker.mjs', 'self.onmessage = () => {}\n'],
      ['docs/README.md', '# Documentation\n'],
      ['docs/help/getting-started.mdx', '# Help\n'],
      ['docs/sara-setup/nested/local.md', '# Nested setup guide\n'],
      ['docs/notes.txt', 'Plain text documentation\n'],
    ] as const
    for (const [path, contents] of changes) {
      await commitDemoSourceChange(fixture, path, contents)
    }

    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toEqual(fixture.expectedContract)
  })

  it('accepts Core test changes until the fast-forward also contains runtime code', async () => {
    const fixture = await governedDemoSourceFixture()
    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    await commitDemoSourceChange(fixture, 'apps/core/src/x.test.ts', 'export {}\n')
    expect(loadSchemaV1ReleaseContract()).toEqual(fixture.expectedContract)

    await commitDemoSourceChange(fixture, 'apps/core/src/x.spec.ts', 'export {}\n')
    await commitDemoSourceChange(fixture, 'apps/core/__tests__/data.json', '{}\n')
    await commitDemoSourceChange(fixture, 'apps/core/src/__tests__/x.ts', 'export {}\n')
    expect(loadSchemaV1ReleaseContract()).toEqual(fixture.expectedContract)

    await commitDemoSourceChange(fixture, 'apps/core/src/x.ts', 'export {}\n')
    expect(loadSchemaV1ReleaseContract()).toBeNull()
  })

  it('accepts a clean fast-forward containing only a top-level setup guide', async () => {
    const fixture = await governedDemoSourceFixture()
    await commitDemoSourceChange(fixture, 'docs/sara-setup/ci-cd.md', '# Delivery instructions\n')

    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toEqual(fixture.expectedContract)
  })

  it('rejects a fast-forward that deletes a known Web path', async () => {
    const fixture = await governedDemoSourceFixture()
    const path = 'apps/web/next-env.d.ts'
    await rm(join(fixture.root, path))
    execFileSync('git', ['add', '--update', '--', path], { cwd: fixture.root })
    execFileSync('git', ['commit', '--quiet', '-m', 'test: delete a Web source path'], {
      cwd: fixture.root,
    })
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixture.root,
      encoding: 'utf8',
    }).trim()

    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    expect(head).not.toBe(fixture.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()
  })

  it('rejects a fast-forward that renames a known Web path', async () => {
    const fixture = await governedDemoSourceFixture()
    execFileSync('git', ['mv', 'apps/web/next-env.d.ts', 'apps/web/renamed-next-env.d.ts'], {
      cwd: fixture.root,
    })
    execFileSync('git', ['commit', '--quiet', '-m', 'test: rename a Web source path'], {
      cwd: fixture.root,
    })
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixture.root,
      encoding: 'utf8',
    }).trim()

    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    expect(head).not.toBe(fixture.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()
  })

  it('accepts a different HEAD whose tree is identical to the build commit', async () => {
    const fixture = await governedDemoSourceFixture()
    execFileSync('git', ['commit', '--allow-empty', '--quiet', '-m', 'test: empty source commit'], {
      cwd: fixture.root,
    })
    const head = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: fixture.root,
      encoding: 'utf8',
    }).trim()

    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    expect(head).not.toBe(fixture.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toEqual(fixture.expectedContract)
  })

  it.each([
    'apps/core/src/services/DatabaseService.ts',
    'apps/core/package.json',
    'database/schema-v1/schema.sql',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-workspace.yaml',
    'scripts/demo-runtime/lib.mjs',
    'packages/shared/src/index.ts',
    '.github/workflows/deploy.yml',
    'unknown/surface.txt',
    'docs/plans/source.yaml',
    'docs/plans/diagrams/flow.svg',
    'docs/rules/runtime-data-release.json',
    'docs/sara-setup/runtime-config.yaml',
    'docs/sara-setup/logo.svg',
  ])(
    'rejects a fast-forward containing Core-relevant or non-text documentation path %s',
    async (path) => {
      const fixture = await governedDemoSourceFixture()
      const head = await commitDemoSourceChange(fixture, path, 'changed\n')

      useGovernedDemoSource(fixture.root, fixture.buildCommit)
      expect(head).not.toBe(fixture.buildCommit)
      expect(loadSchemaV1ReleaseContract()).toBeNull()
    }
  )

  it('rejects a non-fast-forward even when its complete diff contains only Core-irrelevant paths', async () => {
    const fixture = await governedDemoSourceFixture()
    const runningBuildHead = await commitDemoSourceChange(
      fixture,
      'apps/web/src/app/demo-health.css',
      '.demo-health { color: blue; }\n'
    )
    execFileSync(
      'git',
      ['checkout', '--quiet', '-b', 'unrelated-web-branch', fixture.buildCommit],
      {
        cwd: fixture.root,
      }
    )
    await commitDemoSourceChange(
      fixture,
      'apps/web/src/app/demo-health.css',
      '.demo-health { color: purple; }\n'
    )

    useGovernedDemoSource(fixture.root, runningBuildHead)
    expect(loadSchemaV1ReleaseContract()).toBeNull()
  })

  it('ignores only generated Next env dirt while rejecting other tracked source edits', async () => {
    const generated = await governedDemoSourceFixture()
    await writeFile(join(generated.root, 'apps/web/next-env.d.ts'), '// regenerated by Next.js\n')
    useGovernedDemoSource(generated.root, generated.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toEqual(generated.expectedContract)

    const edited = await governedDemoSourceFixture()
    await writeFile(edited.buildMetadataPath, '{}\n')
    useGovernedDemoSource(edited.root, edited.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()
  })

  it('rejects source mode for every incomplete or non-Demo runtime identity', async () => {
    const fixture = await governedDemoSourceFixture()
    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    const requiredIdentity = {
      BUILD_COMMIT: fixture.buildCommit,
      NODE_ENV: 'development',
      SARA_CORE_API_ONLY: 'true',
      SARA_PROCESS_NAME: 'sara-core-demo',
      SARA_RUNTIME_ENVIRONMENT: 'demo',
      SARA_SCHEMA_V1_CONTRACT_MODE: 'governed-demo-source',
      SARA_SCHEMA_V1_SOURCE_ROOT: fixture.root,
      SARA_WORKER_PROCESS_ENABLED: 'false',
      SARA_WORKTREE_KEY: 'demo',
    }

    for (const key of Object.keys(requiredIdentity)) {
      useGovernedDemoSource(fixture.root, fixture.buildCommit)
      delete process.env[key]
      expect(loadSchemaV1ReleaseContract()).toBeNull()
    }
    useGovernedDemoSource(fixture.root, fixture.buildCommit)
    process.env.SARA_BUILD_METADATA_PATH = fixture.buildMetadataPath
    expect(loadSchemaV1ReleaseContract()).toBeNull()
    for (const [key, value] of Object.entries({
      BUILD_COMMIT: 'f'.repeat(40),
      NODE_ENV: 'production',
      SARA_CORE_API_ONLY: 'false',
      SARA_PROCESS_NAME: 'sara-core-dev',
      SARA_RUNTIME_ENVIRONMENT: 'dev',
      SARA_SCHEMA_V1_CONTRACT_MODE: 'unknown-source-mode',
      SARA_WORKER_PROCESS_ENABLED: 'true',
      SARA_WORKTREE_KEY: 'other',
    })) {
      useGovernedDemoSource(fixture.root, fixture.buildCommit)
      process.env[key] = value
      expect(loadSchemaV1ReleaseContract()).toBeNull()
    }
  })

  it('rejects non-canonical, symlinked, dirty, writable, or digest-drifted Demo sources', async () => {
    const nonCanonical = await governedDemoSourceFixture()
    useGovernedDemoSource(`${nonCanonical.root}/.`, nonCanonical.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()

    const linked = await governedDemoSourceFixture()
    const linkRoot = `${linked.root}-link`
    temporaryRoots.push(linkRoot)
    await symlink(linked.root, linkRoot, 'dir')
    useGovernedDemoSource(linkRoot, linked.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()

    const dirty = await governedDemoSourceFixture()
    await writeFile(dirty.buildMetadataPath, '{}\n')
    useGovernedDemoSource(dirty.root, dirty.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()

    const writable = await governedDemoSourceFixture()
    await chmod(writable.expectedHistoryPath, 0o666)
    useGovernedDemoSource(writable.root, writable.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()

    const writableRoot = await governedDemoSourceFixture()
    await chmod(writableRoot.root, 0o770)
    useGovernedDemoSource(writableRoot.root, writableRoot.buildCommit)
    expect(loadSchemaV1ReleaseContract()).toBeNull()

    const drifted = await governedDemoSourceFixture()
    const payloadPath = join(drifted.root, SCHEMA_V1_BASELINE_MANIFEST_CONTRACT.payloadPaths[0])
    await writeFile(payloadPath, '-- committed but not represented by the baseline digest\n')
    execFileSync('git', ['add', '.'], { cwd: drifted.root })
    execFileSync('git', ['commit', '--quiet', '-m', 'test: drift baseline payload'], {
      cwd: drifted.root,
    })
    const driftedCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: drifted.root,
      encoding: 'utf8',
    }).trim()
    useGovernedDemoSource(drifted.root, driftedCommit)
    const contract = loadSchemaV1ReleaseContract()
    expect(contract).toBeNull()
    const database = databaseFixture()
    const service = new DatabaseService(
      database.database,
      vi.fn().mockResolvedValue([
        {
          schema_epoch: 'schema-v1',
          baseline_package_sha256: drifted.expectedContract.baseline_package_sha256,
          flyway_history_sha256: drifted.expectedContract.flyway_history_sha256,
        },
      ]),
      contract
    )
    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'unhealthy',
      schema_epoch: null,
      error: 'Database readiness could not be proven',
    })
  })

  it('keeps valid Schema V1 marker evidence unhealthy when Demo source authority is invalid', async () => {
    const fixture = await governedDemoSourceFixture()
    useGovernedDemoSource(fixture.root, 'f'.repeat(40))
    const database = databaseFixture()
    const service = new DatabaseService(
      database.database,
      vi.fn().mockResolvedValue([validStatus]),
      loadSchemaV1ReleaseContract()
    )

    await expect(service.healthCheck()).resolves.toMatchObject({
      status: 'unhealthy',
      schema_epoch: null,
      error: 'Database readiness could not be proven',
    })
  })

  it('fails closed when generated history data drifts or loses immutable permissions', async () => {
    const drifted = await releaseFixture()
    await writeFile(
      drifted.expectedHistoryPath,
      JSON.stringify({
        flyway_history_sha256: '9'.repeat(64),
        generated_by: 'scripts/db-v1/generate-expected-history.mjs',
        migration_set_sha256: 'a'.repeat(64),
        row_count: 1,
        schema: 'sara.flyway-derived-history.v1',
        sha256: '8'.repeat(64),
      })
    )
    expect(loadSchemaV1ReleaseContract(drifted.buildMetadataPath)).toBeNull()

    const writable = await releaseFixture()
    await chmod(writable.expectedHistoryPath, 0o666)
    expect(loadSchemaV1ReleaseContract(writable.buildMetadataPath)).toBeNull()
  })

  it('rejects missing or caller-shaped paths outside the fixed release layout', () => {
    expect(loadSchemaV1ReleaseContract()).toBeNull()
    expect(loadSchemaV1ReleaseContract('/tmp/caller-supplied-contract.json')).toBeNull()
  })
})
