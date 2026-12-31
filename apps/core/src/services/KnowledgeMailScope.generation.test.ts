import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { KnowledgeGenerationService } from './KnowledgeGenerationService'
import { KnowledgeJobService } from './KnowledgeJobService'
import { KnowledgeRecordService } from './KnowledgeRecordService'

/**
 * Issue 1294, generation side: mail is owned by its mailbox's user and `ai_knowledge_record` is
 * tenant-wide, so generation must not produce a record from a mail message, a thread, or a mail
 * attachment's extracted text. When asked to, it flips the entity's current record to
 * not-current (reversible: `is_current=false`, `invalidated_at` set, row kept) and returns null.
 * Workspace assets keep generating (negative pole).
 */

const { fakeDatabase } = vi.hoisted(() => ({ fakeDatabase: { current: null as unknown } }))

vi.mock('../config/database', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getDatabase: () => fakeDatabase.current,
}))
vi.mock('./KnowledgeEmbeddingService', () => ({
  getKnowledgeEmbeddingService: () => ({ generateAndStoreForRecord: vi.fn() }),
}))

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const ASSET_ID = '30000000-0000-4000-8000-000000000003'

class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  constructor(private readonly respond: (query: CompiledQuery) => unknown[] = () => []) {}

  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(compiledQuery)
        const rows = this.respond(compiledQuery) as R[]
        return { rows, numAffectedRows: BigInt(rows.length) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streamQuery is not used by knowledge generation')
      },
    }
  }
}

function fakeDb(respond?: (query: CompiledQuery) => unknown[]) {
  const driver = new RecordingDriver(respond)
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

const isMailDerivedCheck = (query: CompiledQuery) => query.sql.includes('as mail_derived')

function assetRow() {
  return {
    id: ASSET_ID,
    tenant_id: TENANT_ID,
    title: 'Quarterly plan',
    original_filename: 'plan.pdf',
    description: null,
    mime: 'application/pdf',
    status: 'ready',
    current_version: 1,
    no_ai_usage: false,
    deleted_at: null,
  }
}

function generationService(db: Kysely<Database>) {
  return new KnowledgeGenerationService(db, {
    resolveRuntimeSettings: async () => null,
  } as never)
}

beforeEach(() => {
  fakeDatabase.current = null
})

describe('refreshEntity refuses mail and flips the stale record', () => {
  it.each([
    'email_message',
    'email_thread',
    'communication_cohort',
    'communication_workstream',
  ] as const)(
    'returns null for %s, reads no mail, and invalidates the current record reversibly',
    async (entityType) => {
      const { db, driver } = fakeDb()
      const result = await generationService(db).refreshEntity({
        tenantId: TENANT_ID,
        entityType,
        entityId: 'mail-1',
        userId: 'user-1',
      })

      expect(result).toBeNull()
      // No read of the mail tables: the only statement is the invalidation flip.
      expect(driver.executed).toHaveLength(1)
      const [flip] = driver.executed
      expect(flip.sql).toMatch(
        /^update "ai_knowledge_record" set "is_current" = \$1, "invalidated_at" = \$2/
      )
      expect(flip.sql).not.toMatch(/delete/i)
      expect(flip.parameters).toEqual(
        expect.arrayContaining([false, TENANT_ID, entityType, 'mail-1'])
      )
    }
  )

  it('returns null for a mail-derived asset and invalidates its asset_digest', async () => {
    const { db, driver } = fakeDb((query) =>
      isMailDerivedCheck(query) ? [{ mail_derived: true }] : []
    )
    const result = await generationService(db).refreshEntity({
      tenantId: TENANT_ID,
      entityType: 'asset',
      entityId: ASSET_ID,
    })

    expect(result).toBeNull()
    expect(driver.executed.map((query) => query.sql)).not.toContainEqual(
      expect.stringContaining('asset_text')
    )
    const flip = driver.executed.find((query) =>
      query.sql.startsWith('update "ai_knowledge_record"')
    )
    expect(flip?.parameters).toEqual(expect.arrayContaining([TENANT_ID, 'asset', ASSET_ID]))
    const check = driver.executed.find(isMailDerivedCheck)
    expect(check?.sql).toContain('from email_attachment ea')
    expect(check?.sql).toContain('from asset_sources s')
    expect(check?.parameters).toEqual(expect.arrayContaining([ASSET_ID, TENANT_ID]))
  })
})

describe('collectAssetContext', () => {
  type Collector = {
    collectAssetContext(tenantId: string, assetId: string): Promise<{ recordType: string } | null>
  }

  it('still builds an asset_digest for a workspace asset', async () => {
    const { db } = fakeDb((query) => {
      if (isMailDerivedCheck(query)) return [{ mail_derived: false }]
      if (query.sql.includes('from "assets"')) return [assetRow()]
      if (query.sql.includes('from "asset_versions"')) return [{ id: 'version-1' }]
      if (query.sql.includes('from "asset_text"')) return [{ text_plain: 'Plan body' }]
      return []
    })
    const context = await (generationService(db) as unknown as Collector).collectAssetContext(
      TENANT_ID,
      ASSET_ID
    )
    expect(context?.recordType).toBe('asset_digest')
  })

  it('returns null for a mail attachment before reading its extracted text', async () => {
    const { db, driver } = fakeDb((query) => {
      if (isMailDerivedCheck(query)) return [{ mail_derived: true }]
      if (query.sql.includes('from "assets"')) return [assetRow()]
      return [{ id: 'version-1', text_plain: 'Confidential mail attachment text' }]
    })
    const context = await (generationService(db) as unknown as Collector).collectAssetContext(
      TENANT_ID,
      ASSET_ID
    )
    expect(context).toBeNull()
    expect(driver.executed.some((query) => query.sql.includes('asset_text'))).toBe(false)
  })
})

describe('invalidateByPrimaryEntity is a reversible flip', () => {
  it('only sets is_current=false and invalidated_at on current rows; nothing is deleted', async () => {
    const { db, driver } = fakeDb()
    await new KnowledgeRecordService(db).invalidateByPrimaryEntity(TENANT_ID, 'asset', ASSET_ID)
    const [flip] = driver.executed
    expect(flip.sql).toBe(
      'update "ai_knowledge_record" set "is_current" = $1, "invalidated_at" = $2, "updated_at" = $3 where "tenant_id" = $4 and "primary_entity_type" = $5 and "primary_entity_id" = $6 and "is_current" = $7'
    )
  })
})

describe('knowledge backfill', () => {
  type Backfill = {
    collectBackfillTargets(
      tenantId: string,
      scope: string
    ): Promise<Array<{ entityType: string; entityId: string }>>
  }

  it.each(['all', 'legacy_ai_summaries', 'semantic_memory_seed'])(
    'scope %s neither reads nor targets mail messages, threads, cohorts, or workstreams',
    async (scope) => {
      const { db, driver } = fakeDb((query) => [{ id: `row-${driver.executed.indexOf(query)}` }])
      fakeDatabase.current = db
      const targets = await (
        new KnowledgeJobService() as unknown as Backfill
      ).collectBackfillTargets(TENANT_ID, scope)

      expect(targets.length).toBeGreaterThan(0)
      expect(targets.map((target) => target.entityType)).not.toContain('email_message')
      expect(targets.map((target) => target.entityType)).not.toContain('email_thread')
      expect(targets.map((target) => target.entityType)).not.toContain('communication_cohort')
      expect(targets.map((target) => target.entityType)).not.toContain('communication_workstream')
      for (const query of driver.executed) {
        expect(query.sql).not.toContain('"email_message"')
        expect(query.sql).not.toContain('"email_thread"')
        expect(query.sql).not.toContain('"communication_cohort"')
        expect(query.sql).not.toContain('"communication_workstream"')
      }
    }
  )

  it('keeps workspace assets in the semantic seed (they are re-checked at generation)', async () => {
    const { db } = fakeDb(() => [{ id: 'row' }])
    fakeDatabase.current = db
    const targets = await (new KnowledgeJobService() as unknown as Backfill).collectBackfillTargets(
      TENANT_ID,
      'semantic_memory_seed'
    )
    expect(targets.map((target) => target.entityType)).toContain('asset')
  })
})
