import {
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
  type QueryResult,
  type TransactionSettings,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { PREPARATION_LANE_REGISTRY_HASH } from '../../prepared-work/PreparationLaneRegistry'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
} from './EmailSemanticSourceAdmissionTrigger'
import type { CanonicalEmailSemanticSource } from './EmailSemanticSourceRegistrationService'
import { KyselyEmailMessageSemanticSourceRepository } from './KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailSemanticSourceRegistrationRepository } from './KyselyEmailSemanticSourceRegistrationRepository'

const retrieval = vi.hoisted(() => ({ ensureNext: vi.fn().mockResolvedValue(null) }))
vi.mock('../../prepared-work/PreparedRetrievalPipelineService', () => ({
  PreparedRetrievalPipelineService: class { ensureNext = retrieval.ensureNext },
}))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OBJECT_REF_ID = '22222222-2222-4222-8222-222222222222'
const OBJECT_ID = '33333333-3333-4333-8333-333333333333'
const ACCOUNT_ID = '44444444-4444-4444-8444-444444444444'
const THREAD_ID = '55555555-5555-4555-8555-555555555555'
const CONTAINER_ID = '66666666-6666-4666-8666-666666666666'
const JOB_ID = '77777777-7777-4777-8777-777777777777'
const PARENT_MESSAGE_ID = '88888888-8888-4888-8888-888888888888'
const WORKER_ID = 'email-worker:test'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const OBSERVED_AT = new Date('2026-08-08T12:00:00.000Z')
const LEASE_UNTIL = new Date('2026-08-08T12:05:00.000Z')
const JOB_UPDATED_AT = new Date('2026-08-08T11:59:00.000Z')

interface RecordedQuery {
  readonly sql: string
  readonly parameters: readonly unknown[]
}

class ScriptedConnection implements DatabaseConnection {
  readonly queries: RecordedQuery[] = []

  constructor(
    private readonly respond: (query: CompiledQuery) => readonly Record<string, unknown>[]
  ) {}

  async executeQuery<R>(query: CompiledQuery): Promise<QueryResult<R>> {
    this.queries.push({ sql: query.sql, parameters: query.parameters })
    return { rows: [...this.respond(query)] as R[] }
  }

  async *streamQuery<R>(): AsyncIterableIterator<QueryResult<R>> {
    yield { rows: [] }
  }
}

class ScriptedDriver implements Driver {
  readonly connection: ScriptedConnection
  beginCount = 0
  commitCount = 0
  rollbackCount = 0

  constructor(respond: (query: CompiledQuery) => readonly Record<string, unknown>[]) {
    this.connection = new ScriptedConnection(respond)
  }

  async init(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return this.connection
  }

  async beginTransaction(
    _connection: DatabaseConnection,
    _settings: TransactionSettings
  ): Promise<void> {
    this.beginCount += 1
  }

  async commitTransaction(): Promise<void> {
    this.commitCount += 1
  }

  async rollbackTransaction(): Promise<void> {
    this.rollbackCount += 1
  }

  async releaseConnection(): Promise<void> {}

  async destroy(): Promise<void> {}
}

const databases: Kysely<Database>[] = []

afterEach(async () => {
  vi.restoreAllMocks()
  vi.clearAllMocks()
  await Promise.all(databases.splice(0).map((db) => db.destroy()))
})

describe('KyselyEmailSemanticSourceRegistrationRepository transport', () => {
  it.each(['email_message', 'email_attachment'] as const)(
    'executes the exact %s claim restore branch and commits after scripted success',
    async (sourceFamily) => {
      const driver = scriptedDriver({
        sourceFamily,
        preparedJobs: [runningClaim()],
        restoreRows: [{ id: JOB_ID }],
      })
      const repository = repositoryWith(driver)

      await expect(repository.upsertExact(messageSource({ sourceFamily }))).resolves.toMatchObject({
        sourceHash: HASH_B,
        sourceVersion: 2,
        sourceChanged: true,
        objectType: sourceFamily,
      })

      expect(queryKinds(driver)).toEqual([
        'advisory-lock',
        ...(sourceFamily === 'email_message' ? ['native-mail-lock'] : []),
        'object-ref-lock',
        'prepared-job-lock',
        'object-ref-update',
        'prepared-job-restore',
      ])
      assertAdvisoryLock(driver, sourceFamily)
      assertObjectRefLock(driver, sourceFamily)
      assertExactClaimSelection(driver, sourceFamily)
      assertExactRestore(driver)
      expect(driver.beginCount).toBe(1)
      expect(driver.commitCount).toBe(1)
      expect(driver.rollbackCount).toBe(0)
      if (sourceFamily === 'email_message') {
        expect(retrieval.ensureNext).toHaveBeenCalledWith({
          tenantId: TENANT_ID, objectRefId: OBJECT_REF_ID,
          expectedSourceHash: HASH_B, reactivateCancelled: true,
        })
      } else {
        expect(retrieval.ensureNext).not.toHaveBeenCalled()
      }
    }
  )

  it('rolls back with a content-safe diagnostic when an unexpired captured claim is invisible', async () => {
    const driver = scriptedDriver({
      preparedJobs: [runningClaim()],
      restoreRows: [],
      leaseExpired: false,
    })
    const repository = repositoryWith(driver)

    await expect(repository.upsertExact(messageSource())).rejects.toThrow(
      'EMAIL_SOURCE_STALE_SETTLEMENT_CLAIM_LOST'
    )
    expect(queryKinds(driver)).toEqual([
      'advisory-lock',
      'native-mail-lock',
      'object-ref-lock',
      'prepared-job-lock',
      'object-ref-update',
      'prepared-job-restore',
      'lease-expiry-fallback',
    ])
    assertAdvisoryLock(driver, 'email_message')
    assertObjectRefLock(driver, 'email_message')
    assertExactClaimSelection(driver, 'email_message')
    assertExactRestore(driver)
    assertLeaseExpiryFallback(driver, LEASE_UNTIL)
    expect(driver.beginCount).toBe(1)
    expect(driver.commitCount).toBe(0)
    expect(driver.rollbackCount).toBe(1)
  })

  it.each([
    { label: 'no_ai_usage', source: { noAiUsage: true, deletedAt: null } },
    { label: 'deletion', source: { noAiUsage: false, deletedAt: OBSERVED_AT } },
  ])(
    'commits mixed source-hash and $label invalidation without restoring a claim',
    async ({ source }) => {
      const driver = scriptedDriver({ preparedJobs: [], updatedObjectRef: source })
      const repository = repositoryWith(driver)

      await expect(repository.upsertExact(messageSource(source))).resolves.toMatchObject({
        sourceHash: HASH_B,
        sourceVersion: 2,
        sourceChanged: true,
        noAiUsage: source.noAiUsage,
        deletedAt: source.deletedAt,
      })
      expect(
        driver.connection.queries.filter(
          (query) =>
            query.sql.includes('from "prepared_job" as "job"') ||
            query.sql.startsWith('update "prepared_job"')
        )
      ).toEqual([])
      expect(queryKinds(driver)).toEqual(['advisory-lock', 'native-mail-lock', 'object-ref-lock', 'object-ref-update'])
      assertAdvisoryLock(driver, 'email_message')
      assertObjectRefLock(driver, 'email_message')
      expect(driver.beginCount).toBe(1)
      expect(driver.commitCount).toBe(1)
      expect(driver.rollbackCount).toBe(0)
      expect(retrieval.ensureNext).not.toHaveBeenCalled()
    }
  )

  it('commits the source update after the scripted lease-expiry fallback', async () => {
    const driver = scriptedDriver({
      preparedJobs: [runningClaim({ lease_until: new Date(0) })],
      restoreRows: [],
      leaseExpired: true,
    })
    const repository = repositoryWith(driver)

    await expect(repository.upsertExact(messageSource())).resolves.toMatchObject({
      sourceHash: HASH_B,
      sourceVersion: 2,
      sourceChanged: true,
    })
    expect(queryKinds(driver)).toEqual([
      'advisory-lock',
      'native-mail-lock',
      'object-ref-lock',
      'prepared-job-lock',
      'object-ref-update',
      'prepared-job-restore',
      'lease-expiry-fallback',
    ])
    assertAdvisoryLock(driver, 'email_message')
    assertObjectRefLock(driver, 'email_message')
    assertExactClaimSelection(driver, 'email_message')
    assertExactRestore(driver, new Date(0))
    assertLeaseExpiryFallback(driver, new Date(0))
    expect(driver.beginCount).toBe(1)
    expect(driver.commitCount).toBe(1)
    expect(driver.rollbackCount).toBe(0)
  })

  it('repairs a conflicting mail identity despite a newer enrichment timestamp', async () => {
    const driver = scriptedDriver({ preparedJobs: [], previousUpdatedAt: LEASE_UNTIL })
    await expect(repositoryWith(driver).upsertExact(messageSource())).resolves.toMatchObject({
      sourceHash: HASH_B, sourceVersion: 2, sourceChanged: true,
    })
    const queries = driver.connection.queries
    const nativeLock = queries.findIndex(q => q.sql.includes('from "email_message"'))
    const refLock = queries.findIndex(q => q.sql.includes('from "object_ref"'))
    expect(nativeLock).toBeLessThan(refLock)
    expect(queries[nativeLock]?.sql).toContain('"tenant_id" = $1')
    expect(queries[nativeLock]?.parameters).toEqual([TENANT_ID, OBJECT_ID])
    expect(driver.commitCount).toBe(1)
  })

  it.each(['timestamp', 'hash'] as const)('rejects a stale native %s observation without writing', async (drift) => {
    const driver = scriptedDriver({ preparedJobs: [],
      nativeUpdatedAt: drift === 'timestamp' ? LEASE_UNTIL : OBSERVED_AT,
    })
    if (drift === 'hash') {
      vi.mocked(KyselyEmailMessageSemanticSourceRepository.prototype.readCurrentIdentity)
        .mockResolvedValue({ sourceHash: HASH_A, legacyBodySourceHash: HASH_A, noAiUsage: false, deleted: false })
    }
    await expect(repositoryWith(driver).upsertExact(messageSource())).rejects.toThrow('EMAIL_SOURCE_STALE_OBSERVATION')
    expect(driver.connection.queries.some(q => q.sql.startsWith('update '))).toBe(false)
    expect(driver.commitCount).toBe(0)
    expect(driver.rollbackCount).toBe(1)
    expect(retrieval.ensureNext).not.toHaveBeenCalled()
  })

  it('resumes native retrieval after an interrupted enqueue on an idempotent registration', async () => {
    const driver = scriptedDriver({ preparedJobs: [], previousSourceHash: HASH_B })
    const repository = repositoryWith(driver)
    retrieval.ensureNext.mockRejectedValueOnce(new Error('ENQUEUE_INTERRUPTED'))
    await expect(repository.upsertExact(messageSource())).rejects.toThrow('ENQUEUE_INTERRUPTED')
    expect(driver.commitCount).toBe(1)
    await expect(repository.upsertExact(messageSource())).resolves.toMatchObject({ sourceChanged: false })
    expect(driver.commitCount).toBe(2)
    expect(retrieval.ensureNext).toHaveBeenCalledTimes(2)
  })
})

function queryKinds(driver: ScriptedDriver): string[] {
  return driver.connection.queries.map((query) => {
    if (query.sql.includes('pg_advisory_xact_lock')) return 'advisory-lock'
    if (query.sql.includes('from "email_message"') && query.sql.endsWith('for share')) return 'native-mail-lock'
    if (query.sql.includes('from "object_ref"') && query.sql.includes('for update')) {
      return 'object-ref-lock'
    }
    if (query.sql.includes('from "prepared_job" as "job"')) return 'prepared-job-lock'
    if (query.sql.startsWith('update "object_ref"')) return 'object-ref-update'
    if (query.sql.startsWith('update "prepared_job"')) return 'prepared-job-restore'
    if (query.sql.includes('AS expired')) return 'lease-expiry-fallback'
    return `unexpected:${query.sql}`
  })
}

function assertAdvisoryLock(
  driver: ScriptedDriver,
  sourceFamily: 'email_message' | 'email_attachment'
): void {
  const query = driver.connection.queries.find((candidate) =>
    candidate.sql.includes('pg_advisory_xact_lock')
  )
  expect(query?.parameters).toEqual([
    JSON.stringify(['email-semantic-object-ref-v1', TENANT_ID, sourceFamily, OBJECT_ID]),
  ])
}

function assertObjectRefLock(
  driver: ScriptedDriver,
  sourceFamily: 'email_message' | 'email_attachment'
): void {
  const query = driver.connection.queries.find(
    (candidate) =>
      candidate.sql.includes('from "object_ref"') && candidate.sql.includes('for update')
  )
  expect(query?.sql).toContain('"tenant_id" = $1')
  expect(query?.sql).toContain('"object_type" = $2')
  expect(query?.sql).toContain('"object_id" = $3')
  expect(query?.sql).toMatch(/for update$/u)
  expect(query?.parameters).toEqual([TENANT_ID, sourceFamily, OBJECT_ID])
}

function assertExactClaimSelection(
  driver: ScriptedDriver,
  sourceFamily: 'email_message' | 'email_attachment'
): void {
  const query = driver.connection.queries.find((candidate) =>
    candidate.sql.includes('from "prepared_job" as "job"')
  )
  expect(query).toBeDefined()
  expect(query?.sql).toContain(
    'select "job"."id", "job"."status", "job"."lease_owner", "job"."lease_until", "job"."lease_generation", "job"."error_json", "job"."updated_at"'
  )
  expect(query?.sql).toContain(
    'inner join "prepared_object_requirement" as "requirement" on "requirement"."tenant_id" = "job"."tenant_id" and "requirement"."id" = "job"."requirement_id" and "requirement"."object_ref_id" = "job"."object_ref_id"'
  )
  for (const predicate of [
    '"job"."tenant_id" =',
    '"job"."object_ref_id" =',
    '"job"."source_job_table" =',
    '"job"."source_job_id" =',
    '"job"."lane" =',
    '"job"."job_version" =',
    '"job"."lane_registry_hash" =',
    '"job"."status" in',
    '"job"."source_hash" =',
    '"job"."source_version" =',
    '"job"."processing_revision" =',
    '"job"."source_hash" = "requirement"."source_hash"',
    '"job"."source_version" = "requirement"."source_version"',
    '"job"."processing_revision" = "requirement"."processing_revision"',
    '"job"."admission_policy_revision" = "requirement"."admission_policy_revision"',
    '"job"."admission_policy_hash" = "requirement"."admission_policy_hash"',
    '"requirement"."requirement_key" =',
    '"requirement"."lane_id" =',
    '"requirement"."lane_variant" =',
    '"requirement"."registry_hash" =',
    '"requirement"."is_current" =',
  ]) {
    expect(query?.sql).toContain(predicate)
  }
  expect(query?.sql).toContain('order by "job"."id" asc')
  expect(query?.sql).toMatch(/for update$/u)
  expect(query?.parameters).toEqual([
    TENANT_ID,
    OBJECT_REF_ID,
    sourceFamily,
    OBJECT_ID,
    'prepared.atomic_unit',
    EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY[sourceFamily],
    PREPARATION_LANE_REGISTRY_HASH,
    'pending',
    'retry_scheduled',
    'running',
    HASH_A,
    1,
    EMAIL_ATOMIC_UNIT_PROCESSING_REVISION,
    'atomic_units',
    'prepared.atomic_unit',
    EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY[sourceFamily],
    PREPARATION_LANE_REGISTRY_HASH,
    true,
  ])
}

function assertExactRestore(driver: ScriptedDriver, leaseUntil: Date = LEASE_UNTIL): void {
  const restore = driver.connection.queries.find((query) =>
    query.sql.startsWith('update "prepared_job"')
  )
  expect(restore).toBeDefined()
  expect(restore?.sql).toContain(
    'set "status" = $1, "lease_owner" = $2, "lease_until" = $3, "error_json" = $4, "updated_at" = $5'
  )
  expect(restore?.sql).toContain('"tenant_id" = $6')
  expect(restore?.sql).toContain('"id" = $7')
  expect(restore?.sql).toContain('"status" = $8')
  expect(restore?.sql).toContain('"lease_generation" = $9')
  expect(restore?.sql).toContain("error_json ->> 'code' = 'SOURCE_HASH_CHANGED'")
  expect(restore?.sql).toContain('$10::timestamptz > clock_timestamp()')
  expect(restore?.parameters).toEqual([
    'running',
    WORKER_ID,
    leaseUntil,
    null,
    JOB_UPDATED_AT,
    TENANT_ID,
    JOB_ID,
    'cancelled',
    '7',
    leaseUntil,
  ])
}

function assertLeaseExpiryFallback(driver: ScriptedDriver, leaseUntil: Date): void {
  const fallback = driver.connection.queries.find((query) => query.sql.includes('AS expired'))
  expect(fallback?.sql).toMatch(
    /^\s*SELECT \$1::timestamptz <= clock_timestamp\(\) AS expired\s*$/u
  )
  expect(fallback?.parameters).toEqual([leaseUntil])
}

function repositoryWith(driver: ScriptedDriver) {
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (database) => new PostgresIntrospector(database),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  databases.push(db)
  return new KyselyEmailSemanticSourceRegistrationRepository(db, {
    laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH,
  })
}

function scriptedDriver(input: {
  readonly sourceFamily?: 'email_message' | 'email_attachment'
  readonly preparedJobs: readonly Record<string, unknown>[]
  readonly restoreRows?: readonly Record<string, unknown>[]
  readonly leaseExpired?: boolean
  readonly updatedObjectRef?: { readonly noAiUsage: boolean; readonly deletedAt: Date | null }
  readonly nativeUpdatedAt?: Date
  readonly previousUpdatedAt?: Date
  readonly previousSourceHash?: string
}): ScriptedDriver {
  // Supply the canonical read port while retaining the exact writer SQL assertions.
  vi.spyOn(KyselyEmailMessageSemanticSourceRepository.prototype, 'readCurrentIdentity').mockResolvedValue({
    sourceHash: HASH_B, legacyBodySourceHash: HASH_A,
    noAiUsage: input.updatedObjectRef?.noAiUsage ?? false,
    deleted: input.updatedObjectRef?.deletedAt != null,
  })
  return new ScriptedDriver((query) => {
    if (query.sql.includes('pg_advisory_xact_lock')) return []
    if (query.sql.includes('from "email_message"') && query.sql.endsWith('for share')) {
      return [{ updated_at: input.nativeUpdatedAt ?? OBSERVED_AT }]
    }
    if (query.sql.includes('from "object_ref"') && query.sql.includes('for update')) {
      return [{ ...objectRefRow({ objectType: input.sourceFamily, sourceHash: input.previousSourceHash }),
        ...(input.previousUpdatedAt ? { updated_at: input.previousUpdatedAt } : {}),
      }]
    }
    if (query.sql.includes('from "prepared_job" as "job"')) return input.preparedJobs
    if (query.sql.startsWith('update "object_ref"')) {
      return [
        objectRefRow({
          objectType: input.sourceFamily,
          sourceHash: HASH_B,
          noAiUsage: input.updatedObjectRef?.noAiUsage,
          deletedAt: input.updatedObjectRef?.deletedAt,
        }),
      ]
    }
    if (query.sql.startsWith('update "prepared_job"')) return input.restoreRows ?? []
    if (query.sql.includes('AS expired')) return [{ expired: input.leaseExpired ?? false }]
    throw new Error(`UNEXPECTED_SCRIPTED_QUERY:${query.sql}`)
  })
}

function objectRefRow(
  input: {
    readonly objectType?: 'email_message' | 'email_attachment'
    readonly sourceHash?: string
    readonly noAiUsage?: boolean
    readonly deletedAt?: Date | null
  } = {}
) {
  return {
    id: OBJECT_REF_ID,
    tenant_id: TENANT_ID,
    object_type: input.objectType ?? 'email_message',
    object_id: OBJECT_ID,
    source_hash: input.sourceHash ?? HASH_A,
    source_version: input.sourceHash ? 2 : 1,
    source_account_id: ACCOUNT_ID,
    no_ai_usage: input.noAiUsage ?? false,
    deleted_at: input.deletedAt ?? null,
    updated_at: new Date('2026-08-08T11:55:00.000Z'),
  }
}

function runningClaim(input: { readonly lease_until?: Date } = {}) {
  return {
    id: JOB_ID,
    status: 'running',
    lease_owner: WORKER_ID,
    lease_until: input.lease_until ?? LEASE_UNTIL,
    lease_generation: '7',
    error_json: null,
    updated_at: JOB_UPDATED_AT,
  }
}

function messageSource(
  input: {
    readonly sourceFamily?: 'email_message' | 'email_attachment'
    readonly noAiUsage?: boolean
    readonly deletedAt?: Date | null
  } = {}
): CanonicalEmailSemanticSource {
  const sourceFamily = input.sourceFamily ?? 'email_message'
  const common = {
    tenantId: TENANT_ID,
    sourceObjectId: OBJECT_ID,
    sourceKind: 'provider_synced' as const,
    sourceProvider: 'imap',
    sourceExternalId: 'provider-message-1',
    sourceAccountId: ACCOUNT_ID,
    workspaceId: null,
    ownerUserId: null,
    creatorUserId: null,
    visibilityScope: 'tenant',
    noAiUsage: input.noAiUsage ?? false,
    deletedAt: input.deletedAt ?? null,
    observedAt: OBSERVED_AT,
    sourceHash: HASH_B,
  } as const
  if (sourceFamily === 'email_attachment') {
    return {
      ...common,
      sourceFamily,
      sourceObjectType: sourceFamily,
      providerAttachmentId: 'provider-attachment-1',
      externalContainerIds: [CONTAINER_ID],
      parentMessageObjectId: PARENT_MESSAGE_ID,
    }
  }
  return {
    ...common,
    sourceFamily,
    sourceObjectType: sourceFamily,
    providerMessageId: 'provider-message-1',
    threadObjectId: THREAD_ID,
    externalContainerIds: [CONTAINER_ID],
    parentMessageObjectId: null,
  }
}
