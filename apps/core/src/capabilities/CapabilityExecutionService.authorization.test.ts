import { mkdir, mkdtemp, rm, writeFile } from 'fs/promises'
import { tmpdir } from 'os'
import { dirname, join } from 'path'
import type { Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../config/database'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

// The ref parser is replaced by the "repaired" 6-segment form it will eventually get. Every gate
// below must hold on its own with that parser in place, not because the parser returns null.
vi.mock('./utils', async (importOriginal) => {
  const original = await importOriginal<typeof import('./utils')>()
  return {
    ...original,
    pathFromArtifactRef: vi.fn((ref: string) => {
      const prefix = 'local-artifact://tenant/'
      if (!ref.startsWith(prefix)) return null
      const parts = ref.slice(prefix.length).split('/')
      if (parts.length !== 6) return null
      const [tenantId, literal, capabilityId, versionPart, attemptPart, entrypoint] = parts
      if (literal !== 'capabilities') return null
      return original.artifactLocalPath({
        tenantId,
        capabilityId,
        version: Number(versionPart.replace(/^v/, '')),
        attemptNumber: Number(attemptPart.replace(/^attempt-/, '')),
        entrypoint,
      })
    }),
  }
})

import { CapabilityArtifactService } from './CapabilityArtifactService'
import { CapabilityDataSourceService } from './CapabilityDataSourceService'
import { CapabilityExecutionService } from './CapabilityExecutionService'
import {
  artifactLocalPath,
  artifactRef,
  canonicalArtifactRefMatches,
  pathFromArtifactRef,
} from './utils'

const TENANT = '20000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '20000000-0000-4000-8000-000000000002'
const CAPABILITY = '20000000-0000-4000-8000-000000000003'
const OTHER_CAPABILITY = '20000000-0000-4000-8000-000000000004'
const VERSION_ID = '20000000-0000-4000-8000-000000000005'
const ATTEMPT_ID = '20000000-0000-4000-8000-000000000006'
const ARTIFACT_ID = '20000000-0000-4000-8000-000000000007'
const CALLER = '20000000-0000-4000-8000-000000000008'
const OTHER_USER = '20000000-0000-4000-8000-000000000009'

const OWN_SOURCE = '# own tenant artifact'
const FOREIGN_SOURCE = '# another tenant artifact'

type Row = Record<string, unknown>
type Where = [string, string, unknown]
interface QueryRecord {
  table: string
  wheres: Where[]
}

/** Minimal Kysely stand-in: equality `where` filters in-memory rows; raw predicates are ignored. */
function fakeDb(tables: Record<string, Row[]>, log: QueryRecord[]): Kysely<Database> {
  return {
    selectFrom(table: string) {
      const wheres: Where[] = []
      let counting = false
      const rows = () =>
        (tables[table] ?? []).filter((row) =>
          wheres.every(([column, op, value]) =>
            op === '=' ? row[column] === value : op === 'is' ? row[column] == null : true
          )
        )
      const builder = {
        select(arg: unknown) {
          if (typeof arg === 'function') counting = true
          return builder
        },
        selectAll: () => builder,
        where(...args: unknown[]) {
          if (typeof args[0] === 'string') wheres.push(args as Where)
          return builder
        },
        orderBy: () => builder,
        limit: () => builder,
        offset: () => builder,
        async executeTakeFirst() {
          log.push({ table, wheres: [...wheres] })
          return counting ? { count: String(rows().length) } : rows()[0]
        },
        async execute() {
          log.push({ table, wheres: [...wheres] })
          return rows()
        },
      }
      return builder
    },
  } as unknown as Kysely<Database>
}

function seedTables(input: {
  contentRef: string
  attemptId?: string | null
  requiredDataSources?: string[]
  emails?: Row[]
}): Record<string, Row[]> {
  return {
    capabilities: [
      { id: CAPABILITY, tenant_id: TENANT, status: 'active', current_version_id: VERSION_ID },
    ],
    capability_versions: [
      {
        id: VERSION_ID,
        tenant_id: TENANT,
        capability_id: CAPABILITY,
        version: 1,
        status: 'private_active',
        side_effect_level: 'read_only',
        autonomy_level: 'analyze_only',
        runtime_type: 'python_sandbox',
        required_data_sources: input.requiredDataSources ?? ['contact'],
        execution_policy: {},
        sandbox_policy: {},
      },
    ],
    capability_attempts: [
      {
        id: ATTEMPT_ID,
        tenant_id: TENANT,
        capability_id: CAPABILITY,
        capability_version_id: VERSION_ID,
        attempt_number: 1,
      },
    ],
    capability_artifacts: [
      {
        id: ARTIFACT_ID,
        tenant_id: TENANT,
        capability_id: CAPABILITY,
        capability_version_id: VERSION_ID,
        attempt_id: input.attemptId === undefined ? ATTEMPT_ID : input.attemptId,
        entrypoint: 'main.py',
        content_ref: input.contentRef,
        runtime: 'python_sandbox',
        created_at: new Date('2026-09-25T00:00:00.000Z'),
      },
    ],
    email_message: input.emails ?? [],
  }
}

const ownRefParts = {
  tenantId: TENANT,
  capabilityId: CAPABILITY,
  version: 1,
  attemptNumber: 1,
  entrypoint: 'main.py',
}
const OWN_REF = artifactRef(ownRefParts)
const FOREIGN_TENANT_REF = artifactRef({ ...ownRefParts, tenantId: OTHER_TENANT })

function buildService(tables: Record<string, Row[]>, log: QueryRecord[] = []) {
  const db = fakeDb(tables, log)
  const reader = new CapabilityArtifactService()
  const readArtifactContent = vi.spyOn(reader, 'readArtifactContent')
  const sandboxService = {
    analyzePython: vi.fn(() => ({ passed: true, issues: [], risk_flags: [], metadata: {} })),
    runPython: vi.fn(async () => ({
      success: true,
      output_json: { status: 'ok', data: {}, confidence: 0.9 },
      logs_ref: null,
      duration_ms: 3,
      error: null,
      resource_usage: {},
    })),
  }
  const usageService = { recordUsage: vi.fn(async () => ({ id: 'usage-1' }) as never) }
  const dataSourceService = new CapabilityDataSourceService({ db })
  const hydrate = vi.spyOn(dataSourceService, 'hydrateInputForVersion')
  const service = new CapabilityExecutionService({
    db,
    artifactService: reader,
    sandboxService,
    usageService,
    dataSourceService,
  })
  return { service, readArtifactContent, sandboxService, usageService, hydrate, log }
}

let artifactDir: string
const previousArtifactDir = process.env.CAPABILITY_ARTIFACT_DIR

beforeAll(async () => {
  artifactDir = await mkdtemp(join(tmpdir(), 'capability-exec-gate-'))
  process.env.CAPABILITY_ARTIFACT_DIR = artifactDir
  for (const [parts, source] of [
    [ownRefParts, OWN_SOURCE],
    [{ ...ownRefParts, tenantId: OTHER_TENANT }, FOREIGN_SOURCE],
    [{ ...ownRefParts, capabilityId: OTHER_CAPABILITY }, FOREIGN_SOURCE],
    [{ ...ownRefParts, version: 2 }, FOREIGN_SOURCE],
  ] as const) {
    const path = artifactLocalPath(parts)
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, source, 'utf8')
  }
})

afterAll(async () => {
  if (previousArtifactDir === undefined) delete process.env.CAPABILITY_ARTIFACT_DIR
  else process.env.CAPABILITY_ARTIFACT_DIR = previousArtifactDir
  await rm(artifactDir, { recursive: true, force: true })
})

beforeEach(() => {
  vi.clearAllMocks()
})

describe('capability execution with the ref parser repaired', () => {
  it('positive control: the repaired parser really reads files, including foreign ones', async () => {
    const reader = new CapabilityArtifactService()
    expect(pathFromArtifactRef(OWN_REF)).not.toBeNull()
    await expect(reader.readArtifactContent(OWN_REF)).resolves.toBe(OWN_SOURCE)
    // The parser alone would hand another tenant's source to whoever holds the ref.
    await expect(reader.readArtifactContent(FOREIGN_TENANT_REF)).resolves.toBe(FOREIGN_SOURCE)
  })

  it('executes the artifact whose ref is exactly the one its own row produces', async () => {
    const { service, readArtifactContent, sandboxService } = buildService(
      seedTables({ contentRef: OWN_REF })
    )

    await service.executePrivateReadonly({
      tenantId: TENANT,
      userId: CALLER,
      capabilityId: CAPABILITY,
      inputPayload: { raw_request: 'x', items: [{ id: 'i1' }] },
    })

    expect(readArtifactContent).toHaveBeenCalledWith(OWN_REF)
    expect(sandboxService.runPython).toHaveBeenCalledWith(
      expect.objectContaining({ content: OWN_SOURCE })
    )
  })

  it.each([
    ['another tenant', FOREIGN_TENANT_REF],
    ['another capability', artifactRef({ ...ownRefParts, capabilityId: OTHER_CAPABILITY })],
    ['another version', artifactRef({ ...ownRefParts, version: 2 })],
    ['a v01 alias of its own version', OWN_REF.replace('/v1/', '/v01/')],
    ['an attempt-01 alias of its own attempt', OWN_REF.replace('/attempt-1/', '/attempt-01/')],
    ['another attempt', artifactRef({ ...ownRefParts, attemptNumber: 2 })],
    ['a traversal entrypoint', OWN_REF.replace('/main.py', '/..')],
  ])('refuses a row whose ref points at %s before reading or hydrating', async (_label, ref) => {
    const { service, readArtifactContent, sandboxService, usageService, hydrate } = buildService(
      seedTables({ contentRef: ref })
    )

    await expect(
      service.executePrivateReadonly({
        tenantId: TENANT,
        userId: CALLER,
        capabilityId: CAPABILITY,
        inputPayload: { raw_request: 'x' },
      })
    ).rejects.toMatchObject({ code: 'ARTIFACT_REF_MISMATCH', statusCode: 409 })
    expect(readArtifactContent).not.toHaveBeenCalled()
    expect(hydrate).not.toHaveBeenCalled()
    expect(sandboxService.runPython).not.toHaveBeenCalled()
    expect(usageService.recordUsage).not.toHaveBeenCalled()
  })

  it('refuses an artifact row that has no attempt to bind its ref to', async () => {
    const { service, readArtifactContent } = buildService(
      seedTables({ contentRef: OWN_REF, attemptId: null })
    )

    await expect(
      service.executePrivateReadonly({
        tenantId: TENANT,
        userId: CALLER,
        capabilityId: CAPABILITY,
        inputPayload: {},
      })
    ).rejects.toMatchObject({ code: 'ARTIFACT_REF_MISMATCH' })
    expect(readArtifactContent).not.toHaveBeenCalled()
  })

  it('refuses a call without a caller before touching any row', async () => {
    const log: QueryRecord[] = []
    const { service } = buildService(seedTables({ contentRef: OWN_REF }), log)

    await expect(
      service.executePrivateReadonly({
        tenantId: TENANT,
        userId: '',
        capabilityId: CAPABILITY,
        inputPayload: {},
      })
    ).rejects.toMatchObject({ code: 'EXECUTION_CALLER_REQUIRED', statusCode: 401 })
    expect(log).toHaveLength(0)
  })
})

describe('capability execution email hydration', () => {
  function email(id: string, userId: string): Row {
    return {
      id,
      tenant_id: TENANT,
      user_id: userId,
      deleted_at: null,
      from_email_norm: `${id}@example.test`,
      from_addr: `${id}@example.test`,
      subject: `Newsletter ${id}`,
      received_at: new Date('2026-09-24T00:00:00.000Z'),
      raw_headers: {},
    }
  }

  it("hands the sandbox only the caller's own mailbox rows, never the tenant's", async () => {
    const log: QueryRecord[] = []
    const { service, sandboxService, hydrate } = buildService(
      seedTables({
        contentRef: OWN_REF,
        requiredDataSources: ['email_message'],
        emails: [email('mine-1', CALLER), email('theirs-1', OTHER_USER), email('mine-2', CALLER)],
      }),
      log
    )

    await service.executePrivateReadonly({
      tenantId: TENANT,
      userId: CALLER,
      capabilityId: CAPABILITY,
      inputPayload: { raw_request: 'newsletter' },
    })

    expect(hydrate).toHaveBeenCalledWith(expect.objectContaining({ userId: CALLER }))
    const emailQueries = log.filter((query) => query.table === 'email_message')
    expect(emailQueries.length).toBeGreaterThan(0)
    for (const query of emailQueries) {
      expect(query.wheres).toContainEqual(['tenant_id', '=', TENANT])
      expect(query.wheres).toContainEqual(['user_id', '=', CALLER])
    }
    const [[run]] = sandboxService.runPython.mock.calls as unknown as Array<
      [{ inputJson: { items: Array<{ id: string }>; real_data_source: Row } }]
    >
    expect(run.inputJson.items.map((item) => item.id).sort()).toEqual(['mine-1', 'mine-2'])
    expect(run.inputJson.real_data_source).toMatchObject({
      source_row_count: 2,
      owner_user_scoped: true,
    })
  })

  it('never reads email rows when the artifact ref is refused', async () => {
    const log: QueryRecord[] = []
    const { service } = buildService(
      seedTables({
        contentRef: FOREIGN_TENANT_REF,
        requiredDataSources: ['email_message'],
        emails: [email('mine-1', CALLER)],
      }),
      log
    )

    await expect(
      service.executePrivateReadonly({
        tenantId: TENANT,
        userId: CALLER,
        capabilityId: CAPABILITY,
        inputPayload: { raw_request: 'newsletter' },
      })
    ).rejects.toMatchObject({ code: 'ARTIFACT_REF_MISMATCH' })
    expect(log.some((query) => query.table === 'email_message')).toBe(false)
  })

  it('refuses to hydrate email for a version when no caller is given', async () => {
    const log: QueryRecord[] = []
    const dataSource = new CapabilityDataSourceService({ db: fakeDb({}, log) })

    await expect(
      dataSource.hydrateInputForVersion({
        tenantId: TENANT,
        userId: '',
        version: { required_data_sources: ['email_message'], execution_policy: {} },
        inputPayload: {},
      })
    ).rejects.toMatchObject({ code: 'EMAIL_SOURCE_OWNER_REQUIRED' })
    expect(log).toHaveLength(0)
  })

  it('scopes the build-time spec hydration to its owner as well', async () => {
    const log: QueryRecord[] = []
    const dataSource = new CapabilityDataSourceService({
      db: fakeDb({ email_message: [email('mine-1', CALLER), email('theirs-1', OTHER_USER)] }, log),
    })

    const result = await dataSource.hydrateInputForSpec({
      tenantId: TENANT,
      userId: CALLER,
      spec: { required_data_sources: ['email_message'], execution_policy: {} },
      inputPayload: { raw_request: 'newsletter' },
    })

    expect(log.length).toBeGreaterThan(0)
    for (const query of log) expect(query.wheres).toContainEqual(['user_id', '=', CALLER])
    expect((result.inputPayload.items as Array<{ id: string }>).map((item) => item.id)).toEqual([
      'mine-1',
    ])
    await expect(
      dataSource.hydrateInputForSpec({
        tenantId: TENANT,
        userId: null,
        spec: { required_data_sources: ['email_message'], execution_policy: {} },
        inputPayload: {},
      })
    ).rejects.toMatchObject({ code: 'EMAIL_SOURCE_OWNER_REQUIRED' })
  })
})

describe('canonicalArtifactRefMatches', () => {
  it('accepts only the exact ref the row values produce', () => {
    expect(canonicalArtifactRefMatches(OWN_REF, ownRefParts)).toBe(true)
    expect(canonicalArtifactRefMatches(FOREIGN_TENANT_REF, ownRefParts)).toBe(false)
    expect(canonicalArtifactRefMatches(OWN_REF.replace('/v1/', '/v01/'), ownRefParts)).toBe(false)
    expect(canonicalArtifactRefMatches(`${OWN_REF}/extra`, ownRefParts)).toBe(false)
  })

  it('rejects row values that could not have been written by artifactRef', () => {
    for (const bad of [
      { ...ownRefParts, tenantId: `${TENANT}/../${OTHER_TENANT}` },
      { ...ownRefParts, version: 0 },
      { ...ownRefParts, version: 1.5 },
      { ...ownRefParts, attemptNumber: -1 },
      { ...ownRefParts, entrypoint: '../main.py' },
      { ...ownRefParts, entrypoint: 'pkg/main.py' },
    ]) {
      expect(canonicalArtifactRefMatches(artifactRef(bad), bad)).toBe(false)
    }
  })
})
